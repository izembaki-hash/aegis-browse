import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { logAudit } from "./audit.mjs";
import { detectHumanHandoff, findSystemBrowserExe, isCdpAlive } from "./browser-env.mjs";
import { captureSemanticSnapshot } from "./perception.mjs";
import {
  classifyClickAction,
  enforcePolicy,
  evaluatePolicy,
  loadPolicies,
} from "./policy.mjs";
import { redactDeep, redactText } from "./redact.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");
export const SKILLS_DIR = path.join(PROJECT_ROOT, "skills");
const SCREENSHOTS_DIR = path.join(PROJECT_ROOT, "screenshots");

function sanitizeId(id) {
  const clean = String(id || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean) throw new Error("معرّف المهارة (skill id) غير صالح.");
  return clean;
}

function interpolate(str, vars = {}) {
  if (typeof str !== "string") return str;
  return str.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : ""
  );
}

function ensureSkillsDir() {
  fs.mkdirSync(SKILLS_DIR, { recursive: true });
}

export function listSkills() {
  ensureSkillsDir();
  const files = fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith(".json"));
  return files
    .map((file) => {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(SKILLS_DIR, file), "utf8"));
        return {
          id: data.id || path.basename(file, ".json"),
          name: data.name || data.id,
          description: data.description || "",
          plane: data.plane || "dev",
          stepsCount: Array.isArray(data.steps) ? data.steps.length : 0,
          variables: Array.isArray(data.variables) ? data.variables : [],
          file: path.join(SKILLS_DIR, file),
        };
      } catch {
        return { id: file, error: "invalid_json" };
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function getSkill(skillId) {
  const id = sanitizeId(skillId);
  const filePath = path.join(SKILLS_DIR, `${id}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`المهارة غير موجودة: "${id}".`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function saveSkill(skillDef) {
  ensureSkillsDir();
  if (!skillDef || typeof skillDef !== "object") {
    throw new Error("تعريف المهارة يجب أن يكون كائن JSON صالح.");
  }
  const id = sanitizeId(skillDef.id);
  if (!Array.isArray(skillDef.steps) || skillDef.steps.length === 0) {
    throw new Error("المهارة يجب أن تحتوي على خطوة واحدة على الأقل.");
  }

  // Strip any accidental secrets or cookies before persisting
  const sanitized = redactDeep({
    id,
    name: skillDef.name || id,
    description: skillDef.description || "",
    plane: skillDef.plane === "ops" ? "ops" : "dev",
    variables: Array.isArray(skillDef.variables) ? skillDef.variables : [],
    steps: skillDef.steps,
    updatedAt: new Date().toISOString(),
  });

  const filePath = path.join(SKILLS_DIR, `${id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(sanitized, null, 2), "utf8");
  logAudit({
    plane: sanitized.plane,
    host: "local",
    action: "skill_saved",
    target: id,
    decision: "allowed",
  });
  return { saved: true, id, path: filePath, stepsCount: sanitized.steps.length };
}

export function deleteSkill(skillId) {
  const id = sanitizeId(skillId);
  const filePath = path.join(SKILLS_DIR, `${id}.json`);
  if (!fs.existsSync(filePath)) {
    return { deleted: false, id, message: "المهارة غير موجودة." };
  }
  fs.unlinkSync(filePath);
  return { deleted: true, id };
}

/**
 * Resolve a locator using ordered multi-signal anchors so skills survive minor UI redesigns:
 * 1) primary CSS/Playwright selector
 * 2) semantic role + accessible name
 * 3) aria-label / placeholder
 * 4) visible text
 */
async function resolveWithAnchors(page, step, vars, timeoutMs = 3500) {
  const candidates = [];

  if (step.selector) {
    candidates.push({
      kind: "selector",
      value: interpolate(step.selector, vars),
      make: () => page.locator(interpolate(step.selector, vars)).first(),
    });
  }

  const anchors = step.anchors || {};
  if (anchors.role) {
    const role = interpolate(anchors.role, vars);
    const name = anchors.name ? interpolate(anchors.name, vars) : "";
    candidates.push({
      kind: name ? "role_name" : "role",
      value: name ? `${role}:"${name}"` : role,
      make: () => (name ? page.getByRole(role, { name }).first() : page.getByRole(role).first()),
    });
  }
  if (anchors.ariaLabel) {
    const lbl = interpolate(anchors.ariaLabel, vars);
    candidates.push({
      kind: "aria_label",
      value: lbl,
      make: () => page.getByLabel(lbl).first(),
    });
  }
  if (anchors.placeholder) {
    const ph = interpolate(anchors.placeholder, vars);
    candidates.push({
      kind: "placeholder",
      value: ph,
      make: () => page.getByPlaceholder(ph).first(),
    });
  }
  if (anchors.text) {
    const tx = interpolate(anchors.text, vars);
    candidates.push({
      kind: "text",
      value: tx,
      make: () => page.getByText(tx).first(),
    });
  }

  if (candidates.length === 0) {
    return { ok: false, error: "لا توجد محددات (selector أو anchors) في الخطوة." };
  }

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    try {
      const locator = c.make();
      await locator.waitFor({ state: "visible", timeout: i === 0 ? timeoutMs : 2000 });
      return {
        ok: true,
        locator,
        usedAnchor: { kind: c.kind, value: c.value },
        healed: i > 0,
      };
    } catch {
      // try next fallback anchor
    }
  }

  return {
    ok: false,
    tried: candidates.map((c) => `${c.kind}:${c.value}`),
    error: "فشلت جميع المراسي (primary selector + backup anchors) في العثور على العنصر.",
  };
}

export async function runSkill(
  skillOrId,
  { vars = {}, planeOverride = null, approvalToken = null, headlessFallback = true } = {}
) {
  const skill = typeof skillOrId === "string" ? getSkill(skillOrId) : skillOrId;
  const plane = planeOverride || skill.plane || "dev";
  const policies = loadPolicies();
  const planeCfg = policies.planes[plane] || policies.planes.dev;
  const cdpUrl = planeCfg.cdpUrl;

  let browser;
  let context;
  let page;
  let ownsBrowser = false;
  let runtimeMode;

  if (await isCdpAlive(cdpUrl)) {
    browser = await chromium.connectOverCDP(cdpUrl);
    context = browser.contexts()[0] || (await browser.newContext());
    page = await context.newPage();
    runtimeMode = `attached_${plane}_cdp`;
  } else if (plane === "dev" && headlessFallback) {
    const exe = findSystemBrowserExe();
    if (!exe) throw new Error("لم يتم العثور على Chrome أو Edge.");
    browser = await chromium.launch({
      executablePath: exe,
      headless: true,
      args: ["--no-first-run", "--no-default-browser-check"],
    });
    ownsBrowser = true;
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    page = await context.newPage();
    runtimeMode = "isolated_headless_sandbox";
  } else {
    throw new Error(`المتصفح للمستوى "${plane}" غير مشغّل على ${cdpUrl}.`);
  }

  const startedAt = Date.now();
  const stepResults = [];
  const outputs = {};
  let healedSteps = 0;

  try {
    for (let idx = 0; idx < skill.steps.length; idx++) {
      const step = skill.steps[idx];
      const op = step.op;

      if (op === "goto") {
        const url = interpolate(step.url, vars);
        const readCheck = evaluatePolicy({ plane, urlOrHost: url, action: "read" });
        const gotoAction =
          plane === "dev" || (readCheck.matchedPattern && readCheck.decision === "allow")
            ? "read"
            : "navigate_external";
        const guard = enforcePolicy({
          plane,
          urlOrHost: url,
          action: gotoAction,
          target: url,
          approvalToken,
        });
        if (!guard.allowed) {
          return {
            ok: false,
            skillId: skill.id,
            plane,
            runtimeMode,
            llmCallsUsed: 0,
            stoppedAtStep: idx,
            status: "blocked_by_policy",
            policyVerdict: guard.verdict,
            stepResults,
            outputs,
          };
        }
        await page.goto(url, { waitUntil: step.waitUntil || "domcontentloaded", timeout: 25000 });
        if (plane === "ops") {
          const title = await page.title().catch(() => "");
          const textSample = await page
            .evaluate(() => (document.body ? document.body.innerText.slice(0, 1800) : ""))
            .catch(() => "");
          const handoff = detectHumanHandoff({ url: page.url(), title, text: textSample });
          if (handoff.required) {
            logAudit({
              plane,
              host: new URL(page.url()).hostname,
              action: "human_handoff_required",
              target: skill.id,
              decision: "paused",
              reason: handoff.kind,
            });
            return {
              ok: false,
              skillId: skill.id,
              plane,
              runtimeMode,
              status: "human_handoff_required",
              handoff,
              llmCallsUsed: 0,
              stoppedAtStep: idx,
              stepResults,
              outputs,
            };
          }
        }
        stepResults.push({ step: idx, op, url: redactText(url), status: "ok" });
        continue;
      }

      if (op === "wait") {
        if (step.ms) {
          await page.waitForTimeout(Math.min(Number(step.ms), 15000));
          stepResults.push({ step: idx, op, ms: Number(step.ms), status: "ok" });
          continue;
        }
        const resolved = await resolveWithAnchors(page, step, vars, step.timeoutMs || 5000);
        if (!resolved.ok) {
          const snap = await captureSemanticSnapshot(page, { maxNodes: 80 }).catch(() => null);
          return {
            ok: false,
            skillId: skill.id,
            status: "needs_llm_heal",
            llmCallsUsed: 0,
            stoppedAtStep: idx,
            failedStep: step,
            reason: resolved.error,
            tried: resolved.tried,
            remainingSteps: skill.steps.length - idx,
            healContextSnapshot: snap ? snap.tree : null,
            stepResults,
            outputs,
          };
        }
        if (resolved.healed) healedSteps += 1;
        stepResults.push({ step: idx, op, status: "ok", healed: resolved.healed, usedAnchor: resolved.usedAnchor });
        continue;
      }

      if (op === "fill") {
        const currentUrl = page.url();
        const guard = enforcePolicy({
          plane,
          urlOrHost: currentUrl,
          action: "fill_draft",
          target: step.selector || step.anchors?.name || "",
        });
        if (!guard.allowed) {
          return {
            ok: false,
            skillId: skill.id,
            status: "blocked_by_policy",
            llmCallsUsed: 0,
            stoppedAtStep: idx,
            policyVerdict: guard.verdict,
            stepResults,
            outputs,
          };
        }
        const resolved = await resolveWithAnchors(page, step, vars);
        if (!resolved.ok) {
          const snap = await captureSemanticSnapshot(page, { maxNodes: 80 }).catch(() => null);
          return {
            ok: false,
            skillId: skill.id,
            status: "needs_llm_heal",
            llmCallsUsed: 0,
            stoppedAtStep: idx,
            failedStep: step,
            reason: resolved.error,
            tried: resolved.tried,
            remainingSteps: skill.steps.length - idx,
            healContextSnapshot: snap ? snap.tree : null,
            stepResults,
            outputs,
          };
        }
        const text = interpolate(step.value || step.text || "", vars);
        await resolved.locator.click();
        await resolved.locator.fill(text).catch(async () => {
          await page.keyboard.insertText(text);
        });
        if (resolved.healed) healedSteps += 1;
        stepResults.push({
          step: idx,
          op,
          status: "ok",
          healed: resolved.healed,
          usedAnchor: resolved.usedAnchor,
        });
        continue;
      }

      if (op === "click") {
        const resolved = await resolveWithAnchors(page, step, vars);
        if (!resolved.ok) {
          const snap = await captureSemanticSnapshot(page, { maxNodes: 80 }).catch(() => null);
          return {
            ok: false,
            skillId: skill.id,
            status: "needs_llm_heal",
            llmCallsUsed: 0,
            stoppedAtStep: idx,
            failedStep: step,
            reason: resolved.error,
            tried: resolved.tried,
            remainingSteps: skill.steps.length - idx,
            healContextSnapshot: snap ? snap.tree : null,
            stepResults,
            outputs,
          };
        }
        const label = await resolved.locator
          .evaluate((el) =>
            (el.getAttribute("aria-label") || el.innerText || el.getAttribute("title") || "").trim()
          )
          .catch(() => "");
        const action = classifyClickAction(step.selector || "", label);
        const guard = enforcePolicy({
          plane,
          urlOrHost: page.url(),
          action,
          target: step.selector || label,
          approvalToken,
        });
        if (!guard.allowed) {
          return {
            ok: false,
            skillId: skill.id,
            plane,
            status: "blocked_by_policy",
            llmCallsUsed: 0,
            stoppedAtStep: idx,
            classifiedAs: action,
            policyVerdict: guard.verdict,
            stepResults,
            outputs,
          };
        }
        await resolved.locator.click();
        if (resolved.healed) healedSteps += 1;
        stepResults.push({
          step: idx,
          op,
          status: "ok",
          healed: resolved.healed,
          usedAnchor: resolved.usedAnchor,
        });
        continue;
      }

      if (op === "assert_visible" || op === "assert_text") {
        const resolved = await resolveWithAnchors(page, step, vars);
        if (!resolved.ok) {
          const snap = await captureSemanticSnapshot(page, { maxNodes: 80 }).catch(() => null);
          return {
            ok: false,
            skillId: skill.id,
            status: "needs_llm_heal",
            llmCallsUsed: 0,
            stoppedAtStep: idx,
            failedStep: step,
            reason: resolved.error,
            tried: resolved.tried,
            remainingSteps: skill.steps.length - idx,
            healContextSnapshot: snap ? snap.tree : null,
            stepResults,
            outputs,
          };
        }
        if (op === "assert_text") {
          const expected = interpolate(step.contains || step.text || "", vars);
          const actual = await resolved.locator.innerText().catch(() => "");
          if (!actual.includes(expected)) {
            return {
              ok: false,
              skillId: skill.id,
              status: "assertion_failed",
              llmCallsUsed: 0,
              stoppedAtStep: idx,
              expected,
              actual: redactText(actual.slice(0, 200)),
              stepResults,
              outputs,
            };
          }
        }
        if (resolved.healed) healedSteps += 1;
        stepResults.push({
          step: idx,
          op,
          status: "ok",
          healed: resolved.healed,
          usedAnchor: resolved.usedAnchor,
        });
        continue;
      }

      if (op === "extract") {
        const resolved = await resolveWithAnchors(page, step, vars);
        if (!resolved.ok) {
          const snap = await captureSemanticSnapshot(page, { maxNodes: 80 }).catch(() => null);
          return {
            ok: false,
            skillId: skill.id,
            status: "needs_llm_heal",
            llmCallsUsed: 0,
            stoppedAtStep: idx,
            failedStep: step,
            reason: resolved.error,
            tried: resolved.tried,
            remainingSteps: skill.steps.length - idx,
            healContextSnapshot: snap ? snap.tree : null,
            stepResults,
            outputs,
          };
        }
        const rawText = await resolved.locator.innerText().catch(() => "");
        const key = step.as || `extract_${idx}`;
        outputs[key] = redactText(rawText.trim().slice(0, step.maxChars || 500));
        if (resolved.healed) healedSteps += 1;
        stepResults.push({
          step: idx,
          op,
          as: key,
          status: "ok",
          healed: resolved.healed,
          usedAnchor: resolved.usedAnchor,
        });
        continue;
      }

      if (op === "snapshot") {
        const snap = await captureSemanticSnapshot(page, { maxNodes: step.maxNodes || 120 });
        const key = step.as || `snapshot_${idx}`;
        outputs[key] = {
          title: snap.title,
          dir: snap.dir,
          nodeCount: snap.nodeCount,
          hiddenNodesFiltered: snap.hiddenNodesFiltered,
          injectionSignals: snap.injectionSignals,
        };
        stepResults.push({ step: idx, op, as: key, status: "ok" });
        continue;
      }

      if (op === "screenshot") {
        fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const outPath = path.join(SCREENSHOTS_DIR, `skill-${skill.id}-${idx}-${stamp}.png`);
        await page.screenshot({ path: outPath, fullPage: Boolean(step.fullPage) });
        const key = step.as || `screenshot_${idx}`;
        outputs[key] = outPath;
        stepResults.push({ step: idx, op, path: outPath, status: "ok" });
        continue;
      }

      throw new Error(`نوع خطوة غير مدعوم في المهارة: "${op}"`);
    }

    const durationMs = Date.now() - startedAt;
    logAudit({
      plane,
      host: "skill",
      action: "skill_run_completed",
      target: skill.id,
      decision: "allowed",
      details: { durationMs, healedSteps, stepsCount: skill.steps.length },
    });

    return {
      ok: true,
      skillId: skill.id,
      plane,
      runtimeMode,
      status: "completed",
      llmCallsUsed: 0,
      healedSteps,
      durationMs,
      stepResults,
      outputs,
    };
  } finally {
    if (ownsBrowser) {
      await browser.close().catch(() => {});
    } else {
      await page.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  }
}
