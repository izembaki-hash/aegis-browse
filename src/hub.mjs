import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { readAuditLog } from "./audit.mjs";
import { detectHumanHandoff, isCdpAlive, launchBrowserPlane } from "./browser-env.mjs";
import { runBugPack } from "./dev-lab.mjs";
import { captureSemanticSnapshot, detectInjectionSignals } from "./perception.mjs";
import { classifyClickAction, enforcePolicy, evaluatePolicy, loadPolicies } from "./policy.mjs";
import { redactText } from "./redact.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(PROJECT_ROOT, "config", "sites.json");
const SCREENSHOTS_DIR = path.join(PROJECT_ROOT, "screenshots");

export function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

export async function isBrowserRunning(cdpUrl) {
  return await isCdpAlive(cdpUrl, 2000);
}

export async function startPlane(plane = "ops") {
  const config = loadConfig();
  const policies = loadPolicies();
  const planeCfg = policies.planes[plane];
  if (!planeCfg) {
    throw new Error(`مستوى غير معروف: "${plane}". المتاح: ops | dev`);
  }
  const startupUrls =
    plane === "ops"
      ? Object.values(config.sites)
          .filter((s) => s.openOnStart)
          .map((s) => s.url)
      : [];
  return await launchBrowserPlane({
    plane,
    debugPort: planeCfg.debugPort,
    profileDir: planeCfg.profileDir,
    startupUrls,
  });
}

export async function withBrowser(fn, { plane = "ops" } = {}) {
  const config = loadConfig();
  const policies = loadPolicies();
  const planeCfg = policies.planes[plane] || policies.planes.ops;
  const cdpUrl = planeCfg.cdpUrl || config.cdpUrl;

  const version = await isBrowserRunning(cdpUrl);
  if (!version) {
    const launcher = plane === "dev" ? "Start-Dev-Browser.bat" : "Start-Browser.bat";
    throw new Error(
      `المتصفح المخصص للمستوى "${plane}" غير مشغّل حالياً على ${cdpUrl}. شغّل ${launcher} أولاً.`
    );
  }
  const browser = await chromium.connectOverCDP(cdpUrl);
  try {
    const context = browser.contexts()[0];
    if (!context) {
      throw new Error("لم يتم العثور على سياق متصفح نشط (browser context).");
    }
    return await fn({ browser, context, config, version, cdpUrl, plane });
  } finally {
    await browser.close().catch(() => {});
  }
}

function matchesSite(urlString, siteConfig) {
  if (!urlString) return false;
  try {
    const host = new URL(urlString).hostname.toLowerCase();
    return siteConfig.matchHosts.some(
      (h) => host === h.toLowerCase() || host.endsWith("." + h.toLowerCase())
    );
  } catch {
    return false;
  }
}

function isLikelyLoggedOut(siteKey, url, title, bodyText) {
  const lowerUrl = (url || "").toLowerCase();
  const lowerTitle = (title || "").toLowerCase();
  const lowerText = (bodyText || "").slice(0, 1200).toLowerCase();

  if (
    lowerUrl.includes("accounts.google.com") ||
    lowerUrl.includes("/login") ||
    lowerUrl.includes("/checkpoint") ||
    lowerUrl.includes("business.facebook.com/overview")
  ) {
    return true;
  }

  if (siteKey === "whatsapp") {
    if (
      lowerText.includes("log in to whatsapp web") ||
      lowerText.includes("scan the qr") ||
      lowerText.includes("امسح رمز") ||
      lowerText.includes("ربط جهاز")
    ) {
      return true;
    }
  }

  if (siteKey === "facebook" || siteKey === "meta") {
    if (lowerTitle.includes("log in") || lowerTitle.includes("تسجيل الدخول")) {
      return true;
    }
  }

  return false;
}

export function getSiteConfig(config, siteKey) {
  const site = config.sites[siteKey];
  if (!site) {
    const valid = Object.keys(config.sites).join(", ");
    throw new Error(`موقع غير معروف: "${siteKey}". المتاح: ${valid}`);
  }
  return site;
}

export async function findOrOpenSitePage(context, config, siteKey, { create = false } = {}) {
  const site = getSiteConfig(config, siteKey);
  const pages = context.pages();
  let page = pages.find((p) => matchesSite(p.url(), site));

  if (!page && create) {
    page = await context.newPage();
    await page.goto(site.url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(1500);
  }
  return { page, site };
}

export async function getStatus() {
  const config = loadConfig();
  const policies = loadPolicies();
  const opsUrl = policies.planes.ops.cdpUrl;
  const devUrl = policies.planes.dev.cdpUrl;

  const [opsVersion, devVersion] = await Promise.all([
    isBrowserRunning(opsUrl),
    isBrowserRunning(devUrl),
  ]);

  const devPlane = {
    running: Boolean(devVersion),
    cdpUrl: devUrl,
    browser: devVersion ? devVersion.Browser : null,
  };

  if (!opsVersion) {
    return {
      running: false,
      cdpUrl: opsUrl,
      planes: { ops: { running: false, cdpUrl: opsUrl }, dev: devPlane },
      message: "متصفح Ops غير مشغّل حالياً. شغّل Start-Browser.bat لفتحه.",
      sites: Object.fromEntries(
        Object.entries(config.sites).map(([k, s]) => [k, { label: s.label, open: false }])
      ),
    };
  }

  return await withBrowser(async ({ context }) => {
    const pages = context.pages();
    const tabs = [];
    for (const p of pages) {
      const url = p.url();
      const title = await p.title().catch(() => "");
      tabs.push({ url: redactText(url), title: redactText(title) });
    }

    const sites = {};
    for (const [key, site] of Object.entries(config.sites)) {
      const matched = pages.find((p) => matchesSite(p.url(), site));
      if (!matched) {
        sites[key] = { label: site.label, open: false, state: "closed" };
        continue;
      }
      const url = matched.url();
      const title = await matched.title().catch(() => "");
      const bodySample = await matched
        .evaluate(() => (document.body ? document.body.innerText.slice(0, 1800) : ""))
        .catch(() => "");
      const handoff = detectHumanHandoff({ url, title, text: bodySample });
      const loggedOut = isLikelyLoggedOut(key, url, title, bodySample);
      sites[key] = {
        label: site.label,
        open: true,
        url: redactText(url),
        title: redactText(title),
        state: handoff.required ? "handoff" : loggedOut ? "needs_login" : "ready",
        handoff: handoff.required ? handoff : null,
      };
    }

    return {
      running: true,
      browser: opsVersion.Browser,
      cdpUrl: opsUrl,
      planes: {
        ops: { running: true, cdpUrl: opsUrl, browser: opsVersion.Browser },
        dev: devPlane,
      },
      openTabsCount: tabs.length,
      sites,
      tabs,
    };
  });
}

export async function openSite(siteKey, customUrl = null, { approvalToken = null } = {}) {
  const config = loadConfig();
  const site = getSiteConfig(config, siteKey);
  const targetUrl = customUrl || site.url;

  if (customUrl) {
    const parsed = new URL(customUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("يُسمح فقط بروابط http/https.");
    }
    const isSameSite = matchesSite(customUrl, site);
    const guard = enforcePolicy({
      plane: "ops",
      urlOrHost: customUrl,
      action: isSameSite ? "read" : "navigate_external",
      target: customUrl,
      approvalToken,
    });
    if (!guard.allowed) {
      return {
        site: siteKey,
        action: "blocked_by_policy",
        ...guard.verdict,
      };
    }
  } else {
    const guard = enforcePolicy({ plane: "ops", urlOrHost: targetUrl, action: "read" });
    if (!guard.allowed) {
      return { site: siteKey, action: "blocked_by_policy", ...guard.verdict };
    }
  }

  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, siteKey, { create: true });
    if (customUrl) {
      await page.goto(customUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(1000);
    }
    await page.bringToFront().catch(() => {});
    return {
      site: siteKey,
      label: site.label,
      url: redactText(page.url()),
      title: redactText(await page.title().catch(() => "")),
    };
  });
}

async function extractGmail(page, maxItems = 15) {
  return await page.evaluate((limit) => {
    const title = document.title || "";
    const unreadMatch = title.match(/\((\d+)\)/);
    const rows = Array.from(document.querySelectorAll("tr.zA")).slice(0, limit);
    const messages = rows.map((row) => {
      const isUnread = row.classList.contains("zE");
      const senderEl = row.querySelector(".yX .yW span[email], .yX .yW span, .zF, .yP");
      const subjectEl = row.querySelector(".bog");
      const snippetEl = row.querySelector(".y2");
      const timeEl = row.querySelector(".xW span");
      return {
        unread: isUnread,
        from: senderEl ? senderEl.textContent?.trim() || "" : "",
        subject: subjectEl ? subjectEl.textContent?.trim() || "" : "",
        snippet: snippetEl
          ? snippetEl.textContent?.replace(/^\s*-\s*/, "").trim() || ""
          : "",
        time: timeEl ? timeEl.getAttribute("title") || timeEl.textContent?.trim() || "" : "",
      };
    });
    return {
      title,
      unreadCountFromTitle: unreadMatch ? Number(unreadMatch[1]) : 0,
      messages,
      unreadInVisibleRows: messages.filter((m) => m.unread).length,
    };
  }, maxItems);
}

async function extractWhatsApp(page, maxItems = 20) {
  return await page.evaluate((limit) => {
    const title = document.title || "";
    const unreadTitleMatch = title.match(/\((\d+)\)/);
    const bodyText = document.body ? document.body.innerText.slice(0, 1000) : "";
    const pane = document.querySelector("#pane-side");
    if (!pane) {
      return {
        title,
        ready: false,
        unreadCountFromTitle: unreadTitleMatch ? Number(unreadTitleMatch[1]) : 0,
        chats: [],
        textSnippet: bodyText,
      };
    }

    const rowEls = Array.from(
      pane.querySelectorAll('[role="listitem"], [data-testid="cell-frame-container"]')
    ).slice(0, limit);
    const chats = rowEls
      .map((el) => {
        const text = (el.innerText || "").trim();
        if (!text) return null;
        const lines = text
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const unreadEl = el.querySelector(
          'span[aria-label*="unread"], span[aria-label*="غير مقروءة"], span[data-testid="icon-unread-count"]'
        );
        const unreadLabel = unreadEl
          ? unreadEl.getAttribute("aria-label") || unreadEl.textContent?.trim()
          : "";
        return {
          name: lines[0] || "",
          time: lines[1] || "",
          preview: lines.slice(2, 4).join(" "),
          unreadBadge: unreadLabel || null,
        };
      })
      .filter(Boolean);

    return {
      title,
      ready: true,
      unreadCountFromTitle: unreadTitleMatch ? Number(unreadTitleMatch[1]) : 0,
      chats,
      unreadVisibleChats: chats.filter((c) => Boolean(c.unreadBadge)).length,
    };
  }, maxItems);
}

async function extractGeneric(page, maxChars = 3500) {
  return await page.evaluate((limit) => {
    const title = document.title || "";
    const unreadTitleMatch = title.match(/\((\d+)\)/);
    const ariaAlerts = Array.from(
      document.querySelectorAll(
        '[aria-label*="unread"], [aria-label*="notification"], [aria-label*="message"], [aria-label*="إشعار"], [aria-label*="رسائل"], [aria-label*="رسالة"]'
      )
    )
      .slice(0, 15)
      .map((el) => el.getAttribute("aria-label"))
      .filter(Boolean);

    const cleanText = (document.body ? document.body.innerText : "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, limit);

    return {
      title,
      unreadCountFromTitle: unreadTitleMatch ? Number(unreadTitleMatch[1]) : null,
      ariaHighlights: Array.from(new Set(ariaAlerts)),
      textSnippet: cleanText,
    };
  }, maxChars);
}

export async function readSite(siteKey, { maxChars = 3500, openIfClosed = true } = {}) {
  const config = loadConfig();
  const site = getSiteConfig(config, siteKey);
  const guard = enforcePolicy({ plane: "ops", urlOrHost: site.url, action: "read" });
  if (!guard.allowed) {
    return { site: siteKey, action: "blocked_by_policy", ...guard.verdict };
  }

  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, siteKey, {
      create: openIfClosed,
    });
    if (!page) {
      return {
        site: siteKey,
        label: site.label,
        open: false,
        state: "closed",
      };
    }

    const url = page.url();
    const title = await page.title().catch(() => "");
    const bodySample = await page
      .evaluate(() => (document.body ? document.body.innerText.slice(0, 1800) : ""))
      .catch(() => "");

    const handoff = detectHumanHandoff({ url, title, text: bodySample });
    if (handoff.required) {
      return {
        site: siteKey,
        label: site.label,
        open: true,
        url: redactText(url),
        title: redactText(title),
        state: "human_handoff_required",
        handoff,
      };
    }

    if (isLikelyLoggedOut(siteKey, url, title, bodySample)) {
      return {
        site: siteKey,
        label: site.label,
        open: true,
        url: redactText(url),
        title: redactText(title),
        state: "needs_login",
        message: "يبدو أنك بحاجة لتسجيل الدخول يدوياً داخل نافذة المتصفح المخصص أولاً.",
      };
    }

    let data;
    if (siteKey === "gmail") {
      data = await extractGmail(page);
    } else if (siteKey === "whatsapp") {
      data = await extractWhatsApp(page);
    } else {
      data = await extractGeneric(page, maxChars);
    }

    const injectionSignals = detectInjectionSignals(JSON.stringify(data));

    return {
      site: siteKey,
      label: site.label,
      trust: "untrusted_web_content",
      injectionSignals,
      open: true,
      url: redactText(url),
      title: redactText(title),
      state: "ready",
      data,
    };
  });
}

export async function snapshotSite(siteKey, { delta = false, maxNodes = 200 } = {}) {
  const config = loadConfig();
  const site = getSiteConfig(config, siteKey);
  const guard = enforcePolicy({ plane: "ops", urlOrHost: site.url, action: "snapshot" });
  if (!guard.allowed) {
    return { site: siteKey, action: "blocked_by_policy", ...guard.verdict };
  }

  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, siteKey, { create: false });
    if (!page) {
      throw new Error(`علامة التبويب غير مفتوحة للموقع: ${site.label}`);
    }
    const snap = await captureSemanticSnapshot(page, {
      key: `ops:${siteKey}`,
      delta,
      maxNodes,
    });
    return {
      site: siteKey,
      label: site.label,
      ...snap,
    };
  });
}

export async function readAll({ maxChars = 1500, openIfClosed = false } = {}) {
  const config = loadConfig();
  const keys = Object.keys(config.sites);
  const results = {};
  for (const key of keys) {
    try {
      results[key] = await readSite(key, { maxChars, openIfClosed });
    } catch (err) {
      results[key] = { site: key, error: err.message };
    }
  }
  return results;
}

export async function takeScreenshot(siteKey) {
  const config = loadConfig();
  const site = getSiteConfig(config, siteKey);
  const guard = enforcePolicy({ plane: "ops", urlOrHost: site.url, action: "screenshot" });
  if (!guard.allowed) {
    return { site: siteKey, action: "blocked_by_policy", ...guard.verdict };
  }

  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, siteKey, {
      create: false,
    });
    if (!page) {
      throw new Error(`علامة التبويب غير مفتوحة للموقع: ${site.label}`);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = path.join(SCREENSHOTS_DIR, `${siteKey}-${stamp}.png`);
    await page.screenshot({ path: filePath, fullPage: false });
    return {
      site: siteKey,
      label: site.label,
      url: redactText(page.url()),
      screenshotPath: filePath,
    };
  });
}

export async function fillDraft(siteKey, selector, text) {
  const config = loadConfig();
  const site = getSiteConfig(config, siteKey);
  const guard = enforcePolicy({
    plane: "ops",
    urlOrHost: site.url,
    action: "fill_draft",
    target: selector,
  });
  if (!guard.allowed) {
    return { site: siteKey, action: "blocked_by_policy", ...guard.verdict };
  }

  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, siteKey, {
      create: false,
    });
    if (!page) {
      throw new Error(`علامة التبويب غير مفتوحة للموقع: ${site.label}`);
    }
    await page.bringToFront().catch(() => {});
    const target = page.locator(selector).first();
    await target.waitFor({ state: "visible", timeout: 10000 });
    await target.click();
    await target.fill(text).catch(async () => {
      await page.keyboard.insertText(text);
    });
    return {
      site: siteKey,
      label: site.label,
      action: "draft_filled",
      sent: false,
      message: "تم إدخال المسودة في الحقل بدون إرسال. راجعها في المتصفح ثم أكّد الإرسال عند الرغبة.",
    };
  });
}

/**
 * Capability-gated click:
 * NEVER trusts a plain boolean flag alone in ops plane — requires a single-use human
 * approvalToken issued via the local human CLI (`node src/cli.mjs approve ...`).
 */
export async function clickElement(siteKey, selector, { approvalToken = null } = {}) {
  const config = loadConfig();
  const site = getSiteConfig(config, siteKey);

  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, siteKey, {
      create: false,
    });
    if (!page) {
      throw new Error(`علامة التبويب غير مفتوحة للموقع: ${site.label}`);
    }
    const target = page.locator(selector).first();
    await target.waitFor({ state: "visible", timeout: 10000 });
    const label = await target
      .evaluate((el) =>
        (el.getAttribute("aria-label") || el.innerText || el.getAttribute("title") || "").trim()
      )
      .catch(() => "");

    const action = classifyClickAction(selector, label);
    const guard = enforcePolicy({
      plane: "ops",
      urlOrHost: page.url(),
      action,
      target: selector,
      approvalToken,
    });

    if (!guard.allowed) {
      return {
        site: siteKey,
        action: "blocked_by_policy",
        classifiedAs: action,
        elementLabel: label.slice(0, 80),
        clicked: false,
        ...guard.verdict,
        howToApprove: `node src/cli.mjs approve ${siteKey} ${action} "${selector}"`,
      };
    }

    await page.bringToFront().catch(() => {});
    await target.click();
    return {
      site: siteKey,
      label: site.label,
      classifiedAs: action,
      action: "clicked",
      clicked: true,
      approvedByHuman: Boolean(guard.approvedByHuman),
    };
  });
}

export function checkPolicy(siteOrUrl, action = "read", plane = "ops") {
  const config = loadConfig();
  const target = config.sites[siteOrUrl] ? config.sites[siteOrUrl].url : siteOrUrl;
  return evaluatePolicy({ plane, urlOrHost: target, action });
}

export function getAuditEntries(limit = 50) {
  return readAuditLog(limit);
}

export { runBugPack };
