import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOGS_DIR, logAudit } from "./audit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const POLICIES_PATH = path.join(PROJECT_ROOT, "config", "policies.json");
const APPROVALS_PATH = path.join(LOGS_DIR, "approvals.json");

const DESTRUCTIVE_RE =
  /(delete|remove|trash|deactivate|terminate|revoke|disable 2fa|password|change email|billing|payment|checkout|transfer|حذف|إزالة|تعطيل|كلمة المرور|الدفع|تحويل|شراء|إلغاء الحساب)/i;
const COMMIT_RE =
  /(send|post|publish|submit|reply|tweet|share|comment|upload|confirm|إرسال|ارسل|نشر|انشر|رد|تعليق|رفع|تأكيد|مشاركة)/i;
// Strict allowlist for clearly read-only UI navigation inside authenticated ops tabs.
// Anything unknown MUST still fall through to commit_action (fail-closed).
const SAFE_NAV_RE =
  /^(الكل|غير مقروء|المفضلة|المجموعات|all|unread|favorites|groups|inbox|البريد الوارد|التالي|السابق|next|previous|close|إغلاق|اغلاق|load more|عرض المزيد)$/i;
const SAFE_NAV_SELECTOR_RE =
  /^#(?:pane-side|main)\s+\[data-testid="cell-frame-container"\]|^#label_item_\d+$/i;

let policiesCache = { mtimeMs: -1, data: null };

export function loadPolicies() {
  const stat = fs.statSync(POLICIES_PATH);
  if (policiesCache.data && policiesCache.mtimeMs === stat.mtimeMs) {
    return policiesCache.data;
  }
  const data = JSON.parse(fs.readFileSync(POLICIES_PATH, "utf8"));
  policiesCache = { mtimeMs: stat.mtimeMs, data };
  return data;
}

function normalizeHost(urlOrHost) {
  if (!urlOrHost) return "";
  try {
    if (urlOrHost.includes("://")) {
      return new URL(urlOrHost).hostname.toLowerCase();
    }
  } catch {
    // fall through
  }
  return String(urlOrHost).split("/")[0].split(":")[0].toLowerCase();
}

export function matchHostPattern(host, pattern) {
  const h = (host || "").toLowerCase();
  const p = (pattern || "").toLowerCase();
  if (!h || !p) return false;
  if (p === h) return true;
  if (p.startsWith("*.")) {
    const suffix = p.slice(2);
    return h === suffix || h.endsWith("." + suffix);
  }
  if (p.includes("*")) {
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i").test(h);
  }
  return false;
}

export function classifyClickAction(selector = "", label = "") {
  const trimmedLabel = String(label || "").trim();
  const trimmedSel = String(selector || "").trim();
  const combined = `${trimmedSel} ${trimmedLabel}`;
  if (DESTRUCTIVE_RE.test(combined)) return "delete_or_security";
  if (COMMIT_RE.test(combined)) return "commit_action";
  if (SAFE_NAV_RE.test(trimmedLabel) || SAFE_NAV_SELECTOR_RE.test(trimmedSel)) {
    return "ui_navigate";
  }
  return "commit_action"; // Fail-closed default for unknown clicks in ops plane
}

export function evaluatePolicy({
  plane = "ops",
  urlOrHost = "",
  action = "read",
  target = "",
} = {}) {
  const policies = loadPolicies();
  const host = normalizeHost(urlOrHost);

  if (plane === "ops") {
    const blocked = (policies.blockedOrigins || []).some((pat) =>
      matchHostPattern(host, pat)
    );
    if (blocked) {
      return {
        decision: "deny",
        plane,
        host,
        action,
        target,
        reason: `الموقع "${host}" محظور لحمايتك ضمن قائمة المواقع الحساسة (blockedOrigins).`,
      };
    }
  }

  const planeConfig = policies.planes[plane] || policies.planes.ops;
  let matchedRule = null;
  for (const rule of policies.originRules || []) {
    if (rule.plane && rule.plane !== plane) continue;
    if (matchHostPattern(host, rule.pattern)) {
      matchedRule = rule;
      break;
    }
  }

  const decision =
    (matchedRule && matchedRule.permissions && matchedRule.permissions[action]) ||
    (planeConfig.defaultPermissions && planeConfig.defaultPermissions[action]) ||
    "require_human_approval";

  return {
    decision,
    plane,
    host,
    action,
    target,
    matchedPattern: matchedRule ? matchedRule.pattern : null,
    reason:
      decision === "allow"
        ? "مسموح حسب سياسة الموقع."
        : decision === "deny"
        ? `مرفوض حسب سياسة الأمان للموقع "${host || plane}".`
        : `يتطلب موافقة بشرية صريحة قبل تنفيذ "${action}" على "${host || plane}".`,
  };
}

function readApprovals() {
  if (!fs.existsSync(APPROVALS_PATH)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(APPROVALS_PATH, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeApprovals(list) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  fs.writeFileSync(APPROVALS_PATH, JSON.stringify(list, null, 2), "utf8");
}

function purgeExpired(list) {
  const now = Date.now();
  return list.filter((item) => !item.used && item.expiresAt > now);
}

/**
 * Create a single-use short-lived approval token (intended for human CLI invocation ONLY,
 * never exposed as an MCP tool so an LLM cannot self-approve its own blocked actions).
 */
export function issueApprovalToken({
  plane = "ops",
  urlOrHost,
  action,
  target = "",
  ttlSeconds = 300,
}) {
  const host = normalizeHost(urlOrHost);
  if (!host || !action) {
    throw new Error("يجب تحديد الموقع والإجراء لإصدار رمز موافقة.");
  }
  const active = purgeExpired(readApprovals());
  const token = "apr_" + crypto.randomBytes(12).toString("hex");
  const entry = {
    token,
    plane,
    host,
    action,
    target,
    createdAt: Date.now(),
    expiresAt: Date.now() + ttlSeconds * 1000,
    used: false,
  };
  active.push(entry);
  writeApprovals(active);
  logAudit({
    plane,
    host,
    action: "approval_issued",
    decision: "allowed",
    details: { forAction: action, target, ttlSeconds },
  });
  return {
    token,
    plane,
    host,
    action,
    target,
    expiresAt: new Date(entry.expiresAt).toISOString(),
  };
}

export function consumeApprovalToken(token, { plane = "ops", urlOrHost, action, target = "" }) {
  if (!token) return { ok: false, reason: "لم يتم تقديم رمز موافقة بشري." };
  const host = normalizeHost(urlOrHost);
  const all = readApprovals();
  const idx = all.findIndex((item) => item.token === token);
  if (idx === -1) {
    return { ok: false, reason: "رمز الموافقة غير موجود." };
  }
  const entry = all[idx];
  if (entry.used) {
    return { ok: false, reason: "تم استخدام رمز الموافقة سابقاً (صالح لمرة واحدة فقط)." };
  }
  if (entry.expiresAt <= Date.now()) {
    return { ok: false, reason: "انتهت صلاحية رمز الموافقة." };
  }
  if (entry.plane !== plane || entry.host !== host || entry.action !== action) {
    return {
      ok: false,
      reason: `رمز الموافقة لا يطابق العملية المطلوبة (${entry.plane}/${entry.host}/${entry.action}).`,
    };
  }
  if (entry.target && target && entry.target !== target) {
    return { ok: false, reason: "رمز الموافقة مخصص لعنصر (target) مختلف." };
  }
  all[idx] = { ...entry, used: true, usedAt: Date.now() };
  writeApprovals(purgeExpired(all));
  return { ok: true, entry: all[idx] };
}

export function enforcePolicy({
  plane = "ops",
  urlOrHost,
  action,
  target = "",
  approvalToken = null,
}) {
  const verdict = evaluatePolicy({ plane, urlOrHost, action, target });

  if (verdict.decision === "allow") {
    logAudit({ plane, host: verdict.host, action, target, decision: "allowed" });
    return { allowed: true, verdict };
  }

  if (verdict.decision === "deny") {
    logAudit({
      plane,
      host: verdict.host,
      action,
      target,
      decision: "denied",
      reason: verdict.reason,
    });
    return { allowed: false, verdict };
  }

  // require_human_approval
  if (approvalToken) {
    const check = consumeApprovalToken(approvalToken, {
      plane,
      urlOrHost,
      action,
      target,
    });
    if (check.ok) {
      logAudit({
        plane,
        host: verdict.host,
        action,
        target,
        decision: "allowed_with_approval",
      });
      return { allowed: true, verdict, approvedByHuman: true };
    }
    logAudit({
      plane,
      host: verdict.host,
      action,
      target,
      decision: "blocked_invalid_approval",
      reason: check.reason,
    });
    return { allowed: false, verdict: { ...verdict, reason: check.reason } };
  }

  logAudit({
    plane,
    host: verdict.host,
    action,
    target,
    decision: "blocked_needs_approval",
    reason: verdict.reason,
  });
  return { allowed: false, verdict };
}
