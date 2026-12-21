import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");

function candidateBrowserPaths() {
  const envPath = process.env.CHROME_PATH || process.env.BROWSER_PATH;
  const list = [];
  if (envPath) list.push(envPath);

  if (process.platform === "win32") {
    list.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, "Google\\Chrome\\Application\\chrome.exe")
        : "",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"
    );
  } else if (process.platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    );
  } else {
    list.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser"
    );
  }

  return list.filter(Boolean);
}

export function findSystemBrowserExe() {
  return candidateBrowserPaths().find((p) => fs.existsSync(p)) || null;
}

export async function isCdpAlive(cdpUrl, timeoutMs = 1500) {
  try {
    const res = await fetch(`${cdpUrl}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Cross-platform launcher for an isolated Chrome/Edge/Chromium plane (ops or dev).
 * Binds remote debugging strictly to 127.0.0.1.
 */
export async function launchBrowserPlane({
  plane = "ops",
  debugPort,
  profileDir,
  startupUrls = [],
  waitMs = 15000,
} = {}) {
  const cdpUrl = `http://127.0.0.1:${debugPort}`;
  const existing = await isCdpAlive(cdpUrl, 1200);
  if (existing) {
    return { started: false, alreadyRunning: true, plane, cdpUrl, browser: existing.Browser };
  }

  const exe = findSystemBrowserExe();
  if (!exe) {
    throw new Error(
      "Could not find Chrome, Edge, or Chromium. Set CHROME_PATH env var to your browser binary."
    );
  }

  const resolvedProfile = path.isAbsolute(profileDir)
    ? profileDir
    : path.join(PROJECT_ROOT, profileDir);
  const isFirstRun = !fs.existsSync(path.join(resolvedProfile, "Default"));
  fs.mkdirSync(resolvedProfile, { recursive: true });

  const args = [
    `--user-data-dir=${resolvedProfile}`,
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${debugPort}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];

  if (plane === "ops" && !isFirstRun) {
    args.push("--restore-last-session");
  }

  if (plane === "ops" && isFirstRun && startupUrls.length > 0) {
    args.push(...startupUrls);
  } else if (plane === "dev") {
    args.push("about:blank");
  }

  const child = spawn(exe, args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    const version = await isCdpAlive(cdpUrl, 1200);
    if (version) {
      return {
        started: true,
        alreadyRunning: false,
        plane,
        cdpUrl,
        profileDir: resolvedProfile,
        browser: version.Browser,
      };
    }
  }

  throw new Error(
    `Launched browser for plane "${plane}", but ${cdpUrl} did not respond within ${Math.round(
      waitMs / 1000
    )}s.`
  );
}

const CAPTCHA_RE =
  /(verify you are human|i'm not a robot|recaptcha|hcaptcha|cloudflare turnstile|security check|تحقق أنك لست روبوت|اختبار أمني)/i;
const TWO_FA_RE =
  /(two-factor|2-step verification|enter the (?:6-digit )?code|verification code|authenticator app|رمز التحقق|التحقق بخطوتين|المصادقة الثنائية)/i;
const CHECKPOINT_RE = /(\/checkpoint|\/challenge|\/two_step|accounts\.google\.com\/v3\/signin\/challenge)/i;

/**
 * Smart Human Handoff detector: signals when an agent MUST pause and let the human
 * complete verification (2FA, OTP, CAPTCHA, or account checkpoint). Never bypasses checks.
 */
export function detectHumanHandoff({ url = "", title = "", text = "" } = {}) {
  const sample = `${title}\n${text.slice(0, 1800)}`;

  if (CAPTCHA_RE.test(sample)) {
    return {
      required: true,
      kind: "captcha",
      message: "تم رصد تحقق بشري (CAPTCHA). أكمله يدوياً في المتصفح ثم أعد المحاولة.",
    };
  }
  if (CHECKPOINT_RE.test(url) || TWO_FA_RE.test(sample)) {
    return {
      required: true,
      kind: "two_factor_or_checkpoint",
      message: "تم رصد تحقق بخطوتين (2FA/Checkpoint). أكمله يدوياً في المتصفح ثم استأنف.",
    };
  }
  return { required: false, kind: null, message: null };
}
