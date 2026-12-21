import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactDeep } from "./redact.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LOGS_DIR = path.resolve(__dirname, "..", "logs");
const AUDIT_FILE = path.join(LOGS_DIR, "audit.jsonl");

export function logAudit(entry) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const record = redactDeep({
    ts: new Date().toISOString(),
    ...entry,
  });
  fs.appendFileSync(AUDIT_FILE, JSON.stringify(record) + "\n", "utf8");
  return record;
}

export function readAuditLog(limit = 50) {
  if (!fs.existsSync(AUDIT_FILE)) return [];
  const raw = fs.readFileSync(AUDIT_FILE, "utf8").trim();
  if (!raw) return [];
  const lines = raw.split("\n").filter(Boolean);
  const slice = lines.slice(-Math.max(1, Math.min(limit, 500)));
  return slice.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { raw: line, parseError: true };
    }
  });
}

export function getAuditFilePath() {
  return AUDIT_FILE;
}
