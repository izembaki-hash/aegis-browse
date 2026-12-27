import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { redactText } from "./redact.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const TRANSCRIBE_SCRIPT = path.join(PROJECT_ROOT, "scripts", "transcribe-audio.py");
export const TMP_AUDIO_DIR = path.join(PROJECT_ROOT, "logs", "tmp");
const VOICE_CACHE_PATH = path.join(PROJECT_ROOT, "logs", "voice-cache.json");
const MAX_CACHE_ENTRIES = 500;

export function getVoiceEngineStatus() {
  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  return {
    recommendedForDarija: "gemini (gemini-3.5-flash-lite)",
    geminiKeyConfigured: hasGeminiKey,
    offlineFallback: "faster-whisper (CPU int8, medium)",
    activeAutoEngine: hasGeminiKey ? "gemini" : "whisper",
  };
}

function readVoiceCache() {
  if (!fs.existsSync(VOICE_CACHE_PATH)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(VOICE_CACHE_PATH, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function writeVoiceCache(cache) {
  fs.mkdirSync(path.dirname(VOICE_CACHE_PATH), { recursive: true });
  const keys = Object.keys(cache);
  if (keys.length > MAX_CACHE_ENTRIES) {
    keys
      .sort((a, b) => (cache[a].cachedAt || 0) - (cache[b].cachedAt || 0))
      .slice(0, keys.length - MAX_CACHE_ENTRIES)
      .forEach((k) => delete cache[k]);
  }
  fs.writeFileSync(VOICE_CACHE_PATH, JSON.stringify(cache, null, 2), "utf8");
}

export function hashBuffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 24);
}

export function getCachedTranscript(cacheKey) {
  if (!cacheKey) return null;
  const cache = readVoiceCache();
  return cache[cacheKey] || null;
}

export function setCachedTranscript(cacheKey, result) {
  if (!cacheKey || !result || !result.ok || !result.text) return;
  const cache = readVoiceCache();
  cache[cacheKey] = {
    ok: true,
    engine: result.engine,
    model: result.model,
    text: redactText(result.text),
    cachedAt: Date.now(),
  };
  writeVoiceCache(cache);
}

export async function transcribeAudioFile(
  audioPath,
  { engine = "auto", model = "", deleteAfter = true, cacheKey = null } = {}
) {
  if (cacheKey) {
    const hit = getCachedTranscript(cacheKey);
    if (hit) {
      if (deleteAfter && audioPath && fs.existsSync(audioPath)) {
        fs.rmSync(audioPath, { force: true });
      }
      return { ...hit, fromCache: true };
    }
  }

  const pythonBin = process.platform === "win32" ? "python" : "python3";
  const args = [TRANSCRIBE_SCRIPT, audioPath, "--engine", engine];
  if (model) {
    args.push("--model", model);
  }

  try {
    const { stdout } = await execFileAsync(pythonBin, args, {
      timeout: 180000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout.trim());
    if (parsed.text) {
      parsed.text = redactText(parsed.text);
    }
    if (cacheKey && parsed.ok) {
      setCachedTranscript(cacheKey, parsed);
    }
    return { ...parsed, fromCache: false };
  } catch (err) {
    const raw = (err.stdout || err.stderr || err.message || "").trim();
    try {
      return JSON.parse(raw);
    } catch {
      return { ok: false, engine, error: redactText(raw || "Transcription failed") };
    }
  } finally {
    if (deleteAfter && audioPath && fs.existsSync(audioPath)) {
      fs.rmSync(audioPath, { force: true });
    }
  }
}

/**
 * Transcribe multiple audio items in parallel with bounded concurrency (default 4).
 * Each item: { audioPath, cacheKey, meta, ... }
 */
export async function transcribeBatch(
  items = [],
  { engine = "auto", model = "", concurrency = 4, deleteAfter = true } = {}
) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      const item = items[idx];
      results[idx] = await transcribeAudioFile(item.audioPath, {
        engine,
        model,
        deleteAfter,
        cacheKey: item.cacheKey || null,
      });
    }
  });
  await Promise.all(workers);
  return results;
}
