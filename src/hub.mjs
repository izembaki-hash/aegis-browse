import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { readAuditLog } from "./audit.mjs";
import {
  detectHumanHandoff,
  isCdpAlive,
  launchBrowserPlane,
  resolveCdpEndpoint,
} from "./browser-env.mjs";
import { runBugPack } from "./dev-lab.mjs";
import { captureSemanticSnapshot, detectInjectionSignals } from "./perception.mjs";
import { classifyClickAction, enforcePolicy, evaluatePolicy, loadPolicies } from "./policy.mjs";
import { redactText } from "./redact.mjs";
import {
  TMP_AUDIO_DIR,
  getCachedTranscript,
  getVoiceEngineStatus,
  hashBuffer,
  transcribeBatch,
} from "./voice.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(PROJECT_ROOT, "config", "sites.json");
const SCREENSHOTS_DIR = path.join(PROJECT_ROOT, "screenshots");
const WA_MEDIA_DIR = path.join(SCREENSHOTS_DIR, "wa-media");

let sitesConfigCache = { mtimeMs: -1, data: null };
const cdpPool = new Map();

export function loadConfig() {
  const stat = fs.statSync(CONFIG_PATH);
  if (sitesConfigCache.data && sitesConfigCache.mtimeMs === stat.mtimeMs) {
    return sitesConfigCache.data;
  }
  const data = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  sitesConfigCache = { mtimeMs: stat.mtimeMs, data };
  return data;
}

export async function disconnectPool() {
  const entries = Array.from(cdpPool.values());
  cdpPool.clear();
  for (const entry of entries) {
    if (entry.browser) {
      await entry.browser.close().catch(() => {});
    }
  }
}

/**
 * Gracefully close a running Chrome plane via CDP Browser.close so Chrome flushes
 * IndexedDB, Local Storage, and SQLite Cookies cleanly (exit_type: Normal).
 */
export async function stopPlane(plane = "ops") {
  const config = loadConfig();
  const policies = loadPolicies();
  const planeCfg = policies.planes[plane];
  if (!planeCfg) {
    throw new Error(`مستوى غير معروف: "${plane}". المتاح: ops | dev`);
  }
  const targetCdpUrl = planeCfg.cdpUrl || config.cdpUrl;
  const found = await resolveCdpEndpoint(targetCdpUrl, 2000);
  if (!found) {
    return { stopped: false, alreadyStopped: true, plane, cdpUrl: targetCdpUrl };
  }

  // Drop pooled handle first
  const pooled = cdpPool.get(plane);
  if (pooled) {
    await pooled.browser?.close().catch(() => {});
    cdpPool.delete(plane);
  }

  const browser = await chromium.connectOverCDP(found.cdpUrl);
  try {
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send("Browser.close");
  } catch {
    // Closing the browser naturally tears down the CDP socket.
  } finally {
    await browser.close().catch(() => {});
  }
  return { stopped: true, plane, cdpUrl: found.cdpUrl, note: "تم إغلاق المتصفح بأمان وحفظ الجلسات على القرص." };
}

async function getWarmConnection(plane = "ops") {
  const config = loadConfig();
  const policies = loadPolicies();
  const planeCfg = policies.planes[plane] || policies.planes.ops;
  const targetCdpUrl = planeCfg.cdpUrl || config.cdpUrl;

  const existing = cdpPool.get(plane);
  if (existing && existing.browser && existing.browser.isConnected()) {
    return { ...existing, config };
  }
  if (existing) {
    await existing.browser?.close().catch(() => {});
    cdpPool.delete(plane);
  }

  const found = await resolveCdpEndpoint(targetCdpUrl, 2000);
  if (!found) {
    const launcher = plane === "dev" ? "Start-Dev-Browser.bat" : "Start-Browser.bat";
    const err = new Error(
      `المتصفح المخصص للمستوى "${plane}" غير مشغّل حالياً على ${targetCdpUrl}. شغّل ${launcher} أولاً.`
    );
    err.code = "BROWSER_NOT_RUNNING";
    err.nextAction = `Run "node src/cli.mjs start ${plane}" or double-click ${launcher}.`;
    throw err;
  }

  const browser = await chromium.connectOverCDP(found.cdpUrl);
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => {});
    const err = new Error("لم يتم العثور على سياق متصفح نشط (browser context).");
    err.code = "NO_CONTEXT";
    throw err;
  }

  const entry = { browser, context, version: found.version, cdpUrl: found.cdpUrl, plane };
  cdpPool.set(plane, entry);
  browser.on("disconnected", () => {
    if (cdpPool.get(plane)?.browser === browser) {
      cdpPool.delete(plane);
    }
  });
  return { ...entry, config };
}

export async function isBrowserRunning(cdpUrl) {
  const found = await resolveCdpEndpoint(cdpUrl, 2000);
  return found ? found.version : null;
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
  let conn;
  try {
    conn = await getWarmConnection(plane);
    return await fn(conn);
  } catch (err) {
    // One automatic reconnect retry if a warm CDP socket dropped mid-call.
    const transientDisconnect =
      conn &&
      /closed|disconnected|target page|context or browser/i.test(String(err.message || ""));
    if (!transientDisconnect) throw err;
    cdpPool.delete(plane);
    await conn.browser?.close().catch(() => {});
    const fresh = await getWarmConnection(plane);
    return await fn(fresh);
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

  const [opsFound, devFound] = await Promise.all([
    resolveCdpEndpoint(opsUrl, 2000),
    resolveCdpEndpoint(devUrl, 2000),
  ]);

  const devPlane = {
    running: Boolean(devFound),
    cdpUrl: devFound ? devFound.cdpUrl : devUrl,
    browser: devFound ? devFound.version.Browser : null,
  };

  if (!opsFound) {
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

  const opsVersion = opsFound.version;
  const activeOpsUrl = opsFound.cdpUrl;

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
      cdpUrl: activeOpsUrl,
      planes: {
        ops: { running: true, cdpUrl: activeOpsUrl, browser: opsVersion.Browser },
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

async function extractWhatsApp(page, maxItems = 30) {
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
        unreadChats: [],
        textSnippet: bodyText,
      };
    }

    // Prefer cell-frame-container to avoid duplicating wrapped [role="row"] elements.
    let rowEls = Array.from(pane.querySelectorAll('[data-testid="cell-frame-container"]'));
    if (rowEls.length === 0) {
      rowEls = Array.from(pane.querySelectorAll('[role="row"], [role="listitem"]'));
    }

    const seen = new Set();
    const chats = [];
    for (const el of rowEls) {
      if (chats.length >= limit) break;
      const titleNode = el.querySelector('[data-testid="cell-frame-title"]');
      const titleSpan = titleNode ? titleNode.querySelector("span[title]") : el.querySelector("span[title]");
      const rawName = (
        (titleSpan && titleSpan.getAttribute("title")) ||
        (titleNode && titleNode.innerText) ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim();

      const timeNode = el.querySelector('[data-testid="chat-list-timestamp"]');
      const secNode = el.querySelector('[data-testid="cell-frame-secondary"]');
      const time = timeNode ? (timeNode.innerText || "").replace(/\s+/g, " ").trim() : "";
      let preview = secNode ? (secNode.innerText || "").replace(/\s+/g, " ").trim() : "";

      let name = rawName;
      if (!name || !time) {
        const lines = (el.innerText || "")
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        // Skip single-character avatar initials when no profile photo is present.
        const startIdx = lines.length > 2 && lines[0].length <= 2 ? 1 : 0;
        if (!name) name = lines[startIdx] || "";
        if (!preview) preview = lines.slice(startIdx + 2, startIdx + 5).join(" ");
      }
      if (!name) continue;

      const dedupKey = `${name}|${time}|${preview.slice(0, 40)}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const unreadEl = el.querySelector(
        'span[aria-label*="unread"], span[aria-label*="غير مقروء"], [data-testid="icon-unread-count"]'
      );
      const unreadLabel = unreadEl
        ? unreadEl.getAttribute("aria-label") || unreadEl.textContent?.trim()
        : "";
      const normalizedUnread = (unreadLabel || "").replace(/[٠-٩]/g, (d) =>
        String("٠١٢٣٤٥٦٧٨٩".indexOf(d))
      );
      const unreadCountMatch = normalizedUnread.match(/(\d+)/);
      const unreadCount = unreadCountMatch
        ? Number(unreadCountMatch[1])
        : /رسالتان/.test(normalizedUnread)
        ? 2
        : unreadLabel
        ? 1
        : 0;
      chats.push({
        name,
        time,
        preview,
        unreadBadge: unreadLabel || null,
        unreadCount,
      });
    }

    const unreadChats = chats.filter((c) => Boolean(c.unreadBadge));
    return {
      title,
      ready: true,
      unreadCountFromTitle: unreadTitleMatch ? Number(unreadTitleMatch[1]) : 0,
      totalLoadedRows: rowEls.length,
      chats,
      unreadVisibleChats: unreadChats.length,
      unreadChats,
    };
  }, maxItems);
}

/**
 * List unread WhatsApp Web chats without opening any chat (so nothing is marked as read).
 * Temporarily toggles the "Unread" / "غير مقروء" filter pill, extracts rows, then restores "All" / "الكل".
 */
export async function readWhatsAppUnread({ maxItems = 30 } = {}) {
  const config = loadConfig();
  const site = getSiteConfig(config, "whatsapp");
  const guard = enforcePolicy({ plane: "ops", urlOrHost: site.url, action: "read" });
  if (!guard.allowed) {
    return { site: "whatsapp", action: "blocked_by_policy", ...guard.verdict };
  }

  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, "whatsapp", { create: false });
    if (!page) {
      return { site: "whatsapp", label: site.label, open: false, state: "closed" };
    }

    const toggled = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll("button, [role='tab']")).find((el) => {
        const txt = (el.innerText || "").trim();
        const aria = el.getAttribute("aria-label") || "";
        return (
          /^(غير مقروء|Unread)\b/i.test(txt) ||
          /(غير مقروء|Unread)/i.test(aria) ||
          el.id === "label_item_1"
        );
      });
      if (!btn) return false;
      btn.click();
      return true;
    });

    if (toggled) {
      await page.waitForTimeout(700);
    }

    const data = await extractWhatsApp(page, maxItems);

    if (toggled) {
      await page.evaluate(() => {
        const allBtn = Array.from(document.querySelectorAll("button, [role='tab']")).find((el) => {
          const txt = (el.innerText || "").trim();
          return /^(الكل|All)$/i.test(txt) || el.id === "label_item_0";
        });
        if (allBtn) allBtn.click();
      });
    }

    const injectionSignals = detectInjectionSignals(JSON.stringify(data));
    return {
      site: "whatsapp",
      label: site.label,
      trust: "untrusted_web_content",
      filterToggled: toggled,
      injectionSignals,
      state: data.ready ? "ready" : "needs_login",
      unreadCountFromTitle: data.unreadCountFromTitle,
      unreadChats: data.unreadChats,
      allShownInFilter: data.chats,
    };
  });
}

async function getOpenWhatsAppHeader(page) {
  return await page
    .evaluate(() => {
      const h = document.querySelector("#main header");
      if (!h) return "";
      const span = h.querySelector('span[title], [dir="auto"]');
      return (span ? span.getAttribute("title") || span.textContent : h.innerText || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
    })
    .catch(() => "");
}

async function searchWhatsAppInPage(page, query) {
  const searchBox = page
    .locator(
      '#side div[contenteditable="true"], #side [role="textbox"], #side input[type="text"], div[aria-label*="البحث"], div[aria-label*="Search"]'
    )
    .first();
  const visible = await searchBox.isVisible().catch(() => false);
  if (!visible) return false;
  await searchBox.click({ timeout: 4000 }).catch(() => {});
  await page.keyboard.press("Control+a").catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
  await page.keyboard.insertText(String(query));
  await page.waitForTimeout(700);
  return true;
}

async function clearWhatsAppSearch(page) {
  await page.keyboard.press("Escape").catch(() => {});
  const clearBtn = page
    .locator('#side button[aria-label*="إلغاء"], #side button[aria-label*="Clear"], #side button[aria-label*="الرجوع"]')
    .first();
  if (await clearBtn.isVisible().catch(() => false)) {
    await clearBtn.click({ timeout: 2000 }).catch(() => {});
  }
}

/**
 * Open a WhatsApp Web chat row using a real Playwright trusted click (not synthetic DOM .click()),
 * because modern WhatsApp Web ignores untrusted el.click() events for chat navigation.
 * Skips clicking if the chat is already open, and falls back to the search box for older chats.
 */
async function openWhatsAppChatByName(page, chatName) {
  const needle = String(chatName).trim().toLowerCase();

  // Fast path: skip re-clicking if this exact chat is already active in #main.
  const currentHeader = await getOpenWhatsAppHeader(page);
  if (currentHeader && currentHeader.toLowerCase().includes(needle)) {
    return { name: currentHeader, mainVisible: true, headerName: currentHeader, alreadyOpen: true };
  }

  async function findMatchIndex() {
    return await page.evaluate((targetNeedle) => {
      const pane = document.querySelector("#pane-side");
      if (!pane) return null;
      const rows = Array.from(pane.querySelectorAll('[data-testid="cell-frame-container"]'));
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const titleEl = row.querySelector('[data-testid="cell-frame-title"]');
        const titleSpan = titleEl ? titleEl.querySelector("span[title]") : null;
        const name = (
          (titleSpan && titleSpan.getAttribute("title")) ||
          (titleEl && titleEl.innerText) ||
          ""
        ).trim();
        if (name.toLowerCase().includes(targetNeedle)) {
          return { index: i, name };
        }
      }
      return null;
    }, needle);
  }

  let match = await findMatchIndex();
  let usedSearch = false;
  if (!match) {
    usedSearch = await searchWhatsAppInPage(page, chatName);
    if (usedSearch) {
      match = await findMatchIndex();
    }
  }

  if (!match) {
    if (usedSearch) await clearWhatsAppSearch(page);
    return null;
  }

  await page.bringToFront().catch(() => {});
  const rowLocator = page.locator('#pane-side [data-testid="cell-frame-container"]').nth(match.index);
  await rowLocator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  await rowLocator.click({ timeout: 8000 });

  await page.locator("#main").waitFor({ state: "visible", timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(500);
  if (usedSearch) await clearWhatsAppSearch(page);
  const mainVisible = await page.locator("#main").isVisible().catch(() => false);
  const headerName = mainVisible ? await getOpenWhatsAppHeader(page) : "";

  return { name: match.name, mainVisible, headerName, alreadyOpen: false, usedSearch };
}

/**
 * Open a specific WhatsApp Web chat by visible name (or search query) and read its latest messages.
 * Note: Opening an unread chat in WhatsApp Web marks it as read on your account.
 */
export async function readWhatsAppChat(chatName, { maxMessages = 30 } = {}) {
  if (!chatName || !String(chatName).trim()) {
    throw new Error("يجب تحديد اسم المحادثة أو جهة الاتصال.");
  }
  const config = loadConfig();
  const site = getSiteConfig(config, "whatsapp");
  const guard = enforcePolicy({
    plane: "ops",
    urlOrHost: site.url,
    action: "read",
    target: String(chatName),
  });
  if (!guard.allowed) {
    return { site: "whatsapp", action: "blocked_by_policy", ...guard.verdict };
  }

  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, "whatsapp", { create: false });
    if (!page) {
      return { site: "whatsapp", label: site.label, open: false, state: "closed" };
    }

    const opened = await openWhatsAppChatByName(page, chatName);
    if (!opened) {
      return {
        site: "whatsapp",
        found: false,
        query: chatName,
        message: "لم يتم العثور على المحادثة في القائمة الظاهرة. مرّر القائمة أو استخدم اسماً أدق.",
      };
    }

    if (!opened.mainVisible) {
      return {
        site: "whatsapp",
        found: true,
        opened: false,
        chat: opened.name,
        messagesCount: 0,
        messages: [],
        message: "تم النقر على المحادثة لكن لوحة الرسائل (#main) لم تظهر. تأكد أن النافذة ليست مصغرة ثم أعد المحاولة.",
      };
    }

    const messages = await page.evaluate((limit) => {
      const main = document.querySelector("#main");
      if (!main) return [];
      let nodes = Array.from(main.querySelectorAll("#main [data-id]")).filter((el) =>
        Boolean(el.querySelector('[data-testid="msg-container"]'))
      );
      if (nodes.length === 0) {
        const legacy = Array.from(main.querySelectorAll(".message-in, .message-out"));
        nodes =
          legacy.length > 0
            ? legacy
            : Array.from(main.querySelectorAll("[data-pre-plain-text]"));
      }
      const list = [];
      const seen = new Set();
      for (const el of nodes) {
        const pre = el.getAttribute("data-pre-plain-text") || "";
        const copyable = el.querySelector("[data-pre-plain-text]");
        const meta = pre || (copyable ? copyable.getAttribute("data-pre-plain-text") || "" : "");
        const timeMeta = el.querySelector('[data-testid="msg-meta"]');
        const fallbackTime = timeMeta ? (timeMeta.innerText || "").replace(/\s+/g, " ").trim() : "";

        const hasOutCheck = Boolean(
          el.querySelector(
            '[data-testid="msg-check"], [data-testid="msg-dblcheck"], [data-testid="msg-time"], [data-icon="msg-check"], [data-icon="msg-dblcheck"], [data-testid="tail-out"]'
          )
        );
        const dir = el.classList.contains("message-out")
          ? "out"
          : el.classList.contains("message-in")
          ? "in"
          : hasOutCheck
          ? "out"
          : el.querySelector('[data-testid="tail-in"]')
          ? "in"
          : "unknown";

        const hasAudio = Boolean(
          el.querySelector(
            'audio, [data-testid="ptt_audio_body"], [data-testid="audio-play"], [data-icon="audio-play"], button[aria-label*="تشغيل الرسالة الصوتية"], button[aria-label*="Play voice message"]'
          )
        );
        const hasImage = Boolean(el.querySelector('img[src^="blob:"], [data-testid="image-thumb"]'));
        const textEl = el.querySelector('[data-testid="selectable-text"], .selectable-text');
        const rawText = textEl
          ? (textEl.innerText || "").trim()
          : (el.innerText || "").replace(/\s+/g, " ").trim();

        const type = hasAudio ? "voice" : hasImage ? "image" : "text";
        const text =
          type === "voice"
            ? `[voice_note] ${rawText}`.trim().slice(0, 200)
            : rawText
            ? rawText.slice(0, 1000)
            : hasImage
            ? "[image]"
            : "";
        if (!text) continue;
        const key = `${el.getAttribute("data-id") || ""}|${meta}|${text.slice(0, 60)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          direction: dir,
          type,
          meta: (meta || fallbackTime).trim() || null,
          text,
        });
      }
      return list.slice(-limit);
    }, maxMessages);

    const injectionSignals = detectInjectionSignals(JSON.stringify(messages));
    return {
      site: "whatsapp",
      found: true,
      opened: true,
      chat: opened.name,
      header: opened.headerName,
      trust: "untrusted_web_content",
      injectionSignals,
      messagesCount: messages.length,
      messages,
    };
  });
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
  const entries = await Promise.all(
    keys.map(async (key) => {
      try {
        return [key, await readSite(key, { maxChars, openIfClosed })];
      } catch (err) {
        return [key, { site: key, error: err.message, nextAction: err.nextAction || null }];
      }
    })
  );
  return Object.fromEntries(entries);
}

export async function scrollSite(siteKey, { direction = "up", amount = 700, target = "auto" } = {}) {
  const config = loadConfig();
  const site = getSiteConfig(config, siteKey);
  const guard = enforcePolicy({ plane: "ops", urlOrHost: site.url, action: "ui_navigate", target: "scroll" });
  if (!guard.allowed) {
    return { site: siteKey, action: "blocked_by_policy", ...guard.verdict };
  }
  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, siteKey, { create: false });
    if (!page) {
      return {
        site: siteKey,
        open: false,
        state: "closed",
        nextAction: `Call open_site for "${siteKey}" first.`,
      };
    }
    const result = await page.evaluate(
      ({ dir, px, tgt }) => {
        let el = null;
        if (tgt === "main") el = document.querySelector("#main div[role='application'], #main .copyable-area > div");
        else if (tgt === "sidebar") el = document.querySelector("#pane-side");
        else if (tgt === "auto") {
          el =
            document.querySelector("#main div[role='application']") ||
            Array.from(document.querySelectorAll("#main div")).find(
              (d) => d.scrollHeight > d.clientHeight + 40 && getComputedStyle(d).overflowY !== "hidden"
            ) ||
            document.querySelector("#pane-side");
        }
        const scroller = el || document.scrollingElement || document.documentElement;
        const delta = dir === "up" ? -px : dir === "down" ? px : 0;
        if (dir === "top") scroller.scrollTop = 0;
        else if (dir === "bottom") scroller.scrollTop = scroller.scrollHeight;
        else scroller.scrollTop += delta;
        return {
          scrolledTarget: el ? el.id || el.getAttribute("role") || el.tagName : "window",
          scrollTop: Math.round(scroller.scrollTop),
          scrollHeight: Math.round(scroller.scrollHeight),
          clientHeight: Math.round(scroller.clientHeight),
        };
      },
      { dir: direction, px: Math.max(100, Math.min(Number(amount) || 700, 5000)), tgt: target }
    );
    await page.waitForTimeout(300);
    return { site: siteKey, direction, ...result };
  });
}

export async function searchWhatsApp(query, { maxResults = 15 } = {}) {
  if (!query || !String(query).trim()) {
    throw new Error("يجب تمرير نص البحث.");
  }
  const config = loadConfig();
  const site = getSiteConfig(config, "whatsapp");
  const guard = enforcePolicy({ plane: "ops", urlOrHost: site.url, action: "read", target: `search:${query}` });
  if (!guard.allowed) {
    return { site: "whatsapp", action: "blocked_by_policy", ...guard.verdict };
  }
  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, "whatsapp", { create: false });
    if (!page) return { site: "whatsapp", open: false, state: "closed" };
    const searched = await searchWhatsAppInPage(page, query);
    if (!searched) {
      return {
        site: "whatsapp",
        ok: false,
        code: "SEARCH_BOX_NOT_FOUND",
        error: "لم يتم العثور على مربع البحث في واتساب ويب.",
      };
    }
    const data = await extractWhatsApp(page, maxResults);
    await clearWhatsAppSearch(page);
    return {
      site: "whatsapp",
      ok: true,
      query,
      trust: "untrusted_web_content",
      resultsCount: data.chats.length,
      results: data.chats,
    };
  });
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
    await page.bringToFront().catch(() => {});
    try {
      await page.screenshot({
        path: filePath,
        fullPage: false,
        animations: "disabled",
        timeout: 12000,
      });
    } catch {
      // Fallback to raw CDP Page.captureScreenshot when Playwright stalls on fonts/compositor.
      const cdp = await context.newCDPSession(page);
      try {
        const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(filePath, Buffer.from(data, "base64"));
      } finally {
        await cdp.detach().catch(() => {});
      }
    }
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

export async function readWhatsAppVoiceNotes(
  chatName,
  { maxNotes = 3, engine = "auto", model = "" } = {}
) {
  if (!chatName || !String(chatName).trim()) {
    throw new Error("يجب تحديد اسم المحادثة أو جهة الاتصال.");
  }
  const config = loadConfig();
  const site = getSiteConfig(config, "whatsapp");
  const guard = enforcePolicy({
    plane: "ops",
    urlOrHost: site.url,
    action: "read",
    target: `voice:${chatName}`,
  });
  if (!guard.allowed) {
    return { site: "whatsapp", action: "blocked_by_policy", ...guard.verdict };
  }

  fs.mkdirSync(TMP_AUDIO_DIR, { recursive: true });
  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, "whatsapp", { create: false });
    if (!page) {
      return { site: "whatsapp", label: site.label, open: false, state: "closed" };
    }

    const opened = await openWhatsAppChatByName(page, chatName);
    if (!opened) {
      return {
        site: "whatsapp",
        found: false,
        query: chatName,
        engineStatus: getVoiceEngineStatus(),
        message: "لم يتم العثور على المحادثة في القائمة الظاهرة.",
      };
    }
    const openedChat = opened.name;
    if (!opened.mainVisible) {
      return {
        site: "whatsapp",
        found: true,
        opened: false,
        chat: openedChat,
        voiceNotesFound: 0,
        engineStatus: getVoiceEngineStatus(),
        transcripts: [],
        message: "تعذّر فتح لوحة الرسائل (#main) داخل المحادثة.",
      };
    }

    // Collect the latest voice-note message bubbles inside #main (supports modern [data-id] + ptt_audio_body)
    const targets = await page.evaluate((limit) => {
      const main = document.querySelector("#main");
      if (!main) return [];
      let bubbles = Array.from(main.querySelectorAll("[data-id]")).filter((el) =>
        Boolean(el.querySelector('[data-testid="msg-container"]'))
      );
      if (bubbles.length === 0) {
        bubbles = Array.from(main.querySelectorAll(".message-in, .message-out"));
      }
      const found = [];
      for (let i = 0; i < bubbles.length; i++) {
        const el = bubbles[i];
        const hasVoice = Boolean(
          el.querySelector(
            '[data-testid="ptt_audio_body"], [data-testid="audio-play"], [data-icon="audio-play"], button[aria-label*="تشغيل الرسالة الصوتية"], button[aria-label*="Play voice message"], audio'
          )
        );
        if (hasVoice) {
          const preEl = el.querySelector("[data-pre-plain-text]");
          const timeEl = el.querySelector('[data-testid="msg-meta"]');
          const meta = preEl
            ? (preEl.getAttribute("data-pre-plain-text") || "").trim()
            : timeEl
            ? (timeEl.innerText || "").replace(/\s+/g, " ").trim()
            : null;
          const hasOutCheck = Boolean(
            el.querySelector(
              '[data-testid="msg-check"], [data-testid="msg-dblcheck"], [data-icon="msg-check"], [data-icon="msg-dblcheck"], [data-testid="tail-out"]'
            )
          );
          found.push({
            dataId: el.getAttribute("data-id") || null,
            index: i,
            direction: el.classList.contains("message-out") || hasOutCheck ? "out" : "in",
            meta,
            durationLabel: (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 40),
          });
        }
      }
      return found.slice(-Math.max(1, Math.min(limit, 10)));
    }, maxNotes);

    if (targets.length === 0) {
      return {
        site: "whatsapp",
        found: true,
        chat: openedChat,
        voiceNotesFound: 0,
        engineStatus: getVoiceEngineStatus(),
        transcripts: [],
      };
    }

    const startedAt = Date.now();
    const result = await extractAndTranscribeVoice(page, targets, { engine, model });
    const injectionSignals = detectInjectionSignals(JSON.stringify(result.transcripts));
    return {
      site: "whatsapp",
      found: true,
      chat: openedChat,
      trust: "untrusted_web_content",
      injectionSignals,
      engineStatus: getVoiceEngineStatus(),
      voiceNotesFound: targets.length,
      stats: {
        durationMs: Date.now() - startedAt,
        cacheHits: result.cacheHits,
        transcribedNow: result.transcribedNow,
      },
      transcripts: result.transcripts,
    };
  });
}

async function extractAndTranscribeVoice(page, targets, { engine = "auto", model = "" } = {}) {
  if (!targets || targets.length === 0) {
    return { transcripts: [], cacheHits: 0, transcribedNow: 0 };
  }

  fs.mkdirSync(TMP_AUDIO_DIR, { recursive: true });
  const resultsByIdx = new Array(targets.length);
  const toTranscribe = [];
  let cacheHits = 0;

  // Check persistent cache first so already-transcribed notes never even touch the browser player.
  for (let i = 0; i < targets.length; i++) {
    const item = targets[i];
    if (item.dataId) {
      const hit = getCachedTranscript(`wa:${item.dataId}`);
      if (hit) {
        cacheHits += 1;
        resultsByIdx[i] = {
          dataId: item.dataId,
          direction: item.direction,
          meta: item.meta,
          durationLabel: item.durationLabel,
          ...hit,
          fromCache: true,
        };
        continue;
      }
    }
    toTranscribe.push({ idx: i, item });
  }

  if (toTranscribe.length > 0) {
    // Capture ALL uncached blob: audio buffers silently in one hook session, then transcribe in parallel.
    await page.evaluate(() => {
      if (!window.__aegisOrigPlay) {
        window.__aegisOrigPlay = HTMLMediaElement.prototype.play;
      }
      window.__aegisCapturedAudios = [];
      HTMLMediaElement.prototype.play = function () {
        this.muted = true;
        this.volume = 0;
        if (this.src) window.__aegisCapturedAudios.push(this.src);
        return Promise.resolve();
      };
    });

    const batchJobs = [];
    const batchMap = [];
    try {
      for (const { idx, item } of toTranscribe) {
        await page.evaluate(() => {
          window.__aegisCapturedAudios = [];
        });

        const bubbleLocator = item.dataId
          ? page.locator(`#main [data-id="${item.dataId}"]`).first()
          : page.locator("#main [data-id]").nth(item.index);

        await bubbleLocator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
        const playBtn = bubbleLocator
          .locator(
            'button[aria-label*="تشغيل الرسالة الصوتية"], button[aria-label*="Play voice message"], button[aria-label*="تشغيل"], button[aria-label*="Play"], [data-testid="audio-play"]'
          )
          .first();

        if (await playBtn.isVisible().catch(() => false)) {
          await playBtn.click({ timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(650);
        }

        const audioMeta = await bubbleLocator
          .evaluate(async (el) => {
            const captured = window.__aegisCapturedAudios || [];
            const domAudio = el.querySelector("audio");
            const url = captured[captured.length - 1] || (domAudio && domAudio.src) || "";
            if (!url) return null;
            const res = await fetch(url);
            const buf = await res.arrayBuffer();
            const bytes = new Uint8Array(buf);
            let binary = "";
            for (let j = 0; j < bytes.length; j++) binary += String.fromCharCode(bytes[j]);
            return {
              mime: res.headers.get("content-type") || "audio/ogg",
              bytes: bytes.length,
              b64: btoa(binary),
            };
          })
          .catch(() => null);

        if (!audioMeta || !audioMeta.b64) {
          resultsByIdx[idx] = {
            dataId: item.dataId,
            direction: item.direction,
            meta: item.meta,
            durationLabel: item.durationLabel,
            ok: false,
            error: "تعذّر استخراج بيانات الصوت من الرسالة.",
          };
          continue;
        }

        const rawBuf = Buffer.from(audioMeta.b64, "base64");
        const cacheKey = item.dataId ? `wa:${item.dataId}` : `sha:${hashBuffer(rawBuf)}`;
        const hitByHash = getCachedTranscript(cacheKey);
        if (hitByHash) {
          cacheHits += 1;
          resultsByIdx[idx] = {
            dataId: item.dataId,
            direction: item.direction,
            meta: item.meta,
            durationLabel: item.durationLabel,
            bytes: audioMeta.bytes,
            ...hitByHash,
            fromCache: true,
          };
          continue;
        }

        const ext =
          audioMeta.mime.includes("mp4") || audioMeta.mime.includes("m4a")
            ? ".m4a"
            : audioMeta.mime.includes("mpeg")
            ? ".mp3"
            : ".ogg";
        const tmpPath = path.join(TMP_AUDIO_DIR, `voice-${Date.now()}-${item.index}${ext}`);
        fs.writeFileSync(tmpPath, rawBuf);
        batchJobs.push({ audioPath: tmpPath, cacheKey });
        batchMap.push({ idx, item, bytes: audioMeta.bytes });
      }
    } finally {
      await page
        .evaluate(() => {
          if (window.__aegisOrigPlay) {
            HTMLMediaElement.prototype.play = window.__aegisOrigPlay;
            delete window.__aegisOrigPlay;
          }
          delete window.__aegisCapturedAudios;
        })
        .catch(() => {});
    }

    const batchResults = await transcribeBatch(batchJobs, {
      engine,
      model,
      concurrency: 4,
      deleteAfter: true,
    });
    for (let k = 0; k < batchResults.length; k++) {
      const { idx, item, bytes } = batchMap[k];
      resultsByIdx[idx] = {
        dataId: item.dataId,
        direction: item.direction,
        meta: item.meta,
        durationLabel: item.durationLabel,
        bytes,
        ...batchResults[k],
      };
    }
  }

  return {
    transcripts: resultsByIdx.filter(Boolean),
    cacheHits,
    transcribedNow: toTranscribe.length - Math.max(0, cacheHits - (targets.length - toTranscribe.length)),
  };
}

/**
 * One-shot composite brief for a WhatsApp Web chat: returns chronological timeline
 * combining text messages + parallel cached Darija voice transcripts + full-res saved images.
 */
export async function getWhatsAppBrief(
  chatName,
  {
    maxMessages = 30,
    maxVoice = 6,
    maxImages = 6,
    includeVoice = true,
    includeImages = true,
    scrollUpSteps = 0,
    engine = "auto",
    model = "",
  } = {}
) {
  if (!chatName || !String(chatName).trim()) {
    throw new Error("يجب تحديد اسم المحادثة أو جهة الاتصال.");
  }
  const config = loadConfig();
  const site = getSiteConfig(config, "whatsapp");
  const guard = enforcePolicy({
    plane: "ops",
    urlOrHost: site.url,
    action: "read",
    target: `brief:${chatName}`,
  });
  if (!guard.allowed) {
    return { site: "whatsapp", action: "blocked_by_policy", ...guard.verdict };
  }

  const startedAt = Date.now();
  return await withBrowser(async ({ context }) => {
    const { page } = await findOrOpenSitePage(context, config, "whatsapp", { create: false });
    if (!page) {
      return {
        site: "whatsapp",
        open: false,
        state: "closed",
        nextAction: 'Call open_site for "whatsapp" first.',
      };
    }

    const opened = await openWhatsAppChatByName(page, chatName);
    if (!opened) {
      return {
        site: "whatsapp",
        found: false,
        query: chatName,
        code: "CHAT_NOT_FOUND",
        nextAction: "Try whatsapp_search with a shorter keyword or phone digits.",
      };
    }
    if (!opened.mainVisible) {
      return {
        site: "whatsapp",
        found: true,
        opened: false,
        chat: opened.name,
        code: "CHAT_PANE_HIDDEN",
        nextAction: "Ensure the Ops Chrome window is not minimized and retry.",
      };
    }

    for (let s = 0; s < Math.min(Math.max(0, Number(scrollUpSteps) || 0), 10); s++) {
      await page.evaluate(() => {
        const scroller =
          document.querySelector("#main div[role='application']") ||
          Array.from(document.querySelectorAll("#main div")).find(
            (d) => d.scrollHeight > d.clientHeight + 40 && getComputedStyle(d).overflowY !== "hidden"
          );
        if (scroller) scroller.scrollTop = Math.max(0, scroller.scrollTop - 800);
      });
      await page.waitForTimeout(450);
    }

    const rawTimeline = await page.evaluate((limit) => {
      const main = document.querySelector("#main");
      if (!main) return [];
      let nodes = Array.from(main.querySelectorAll("[data-id]")).filter((el) =>
        Boolean(el.querySelector('[data-testid="msg-container"]'))
      );
      if (nodes.length === 0) {
        nodes = Array.from(main.querySelectorAll(".message-in, .message-out"));
      }
      const list = [];
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const dataId = el.getAttribute("data-id") || null;
        const pre = el.getAttribute("data-pre-plain-text") || "";
        const copyable = el.querySelector("[data-pre-plain-text]");
        const meta = pre || (copyable ? copyable.getAttribute("data-pre-plain-text") || "" : "");
        const timeMeta = el.querySelector('[data-testid="msg-meta"]');
        const fallbackTime = timeMeta ? (timeMeta.innerText || "").replace(/\s+/g, " ").trim() : "";
        const hasOutCheck = Boolean(
          el.querySelector(
            '[data-testid="msg-check"], [data-testid="msg-dblcheck"], [data-icon="msg-check"], [data-icon="msg-dblcheck"], [data-testid="tail-out"]'
          )
        );
        const dir = el.classList.contains("message-out") || hasOutCheck ? "out" : "in";
        const hasVoice = Boolean(
          el.querySelector(
            '[data-testid="ptt_audio_body"], [data-testid="audio-play"], [data-icon="audio-play"], button[aria-label*="تشغيل الرسالة الصوتية"], button[aria-label*="Play voice message"], audio'
          )
        );
        const imgEl = el.querySelector('img[src^="blob:"]');
        const hasImage = Boolean(imgEl || el.querySelector('[data-testid="image-thumb"]'));
        const textEl = el.querySelector('[data-testid="selectable-text"], .selectable-text');
        const rawText = textEl
          ? (textEl.innerText || "").trim()
          : (el.innerText || "").replace(/\s+/g, " ").trim();

        const type = hasVoice ? "voice" : hasImage ? "image" : "text";
        if (type === "text" && !rawText) continue;
        list.push({
          dataId,
          index: i,
          direction: dir,
          type,
          meta: (meta || fallbackTime).trim() || null,
          text: type === "text" ? rawText.slice(0, 1000) : rawText.slice(0, 200),
          imgSrc: imgEl ? imgEl.src : null,
        });
      }
      return list.slice(-Math.max(1, Math.min(limit, 80)));
    }, maxMessages);

    // 1. Voice notes (cached + parallel Darija transcription)
    const voiceTargets = includeVoice
      ? rawTimeline.filter((m) => m.type === "voice").slice(-Math.max(1, Math.min(maxVoice, 10)))
      : [];
    const voiceResult = await extractAndTranscribeVoice(page, voiceTargets, { engine, model });
    const voiceMap = new Map(voiceResult.transcripts.map((t) => [t.dataId || t.meta, t]));

    // 2. Full-res inline images saved locally for direct inspection
    const savedImages = [];
    const imageMap = new Map();
    if (includeImages) {
      const imgTargets = rawTimeline
        .filter((m) => m.type === "image" && m.imgSrc)
        .slice(-Math.max(1, Math.min(maxImages, 10)));
      if (imgTargets.length > 0) {
        fs.mkdirSync(WA_MEDIA_DIR, { recursive: true });
        for (let k = 0; k < imgTargets.length; k++) {
          const item = imgTargets[k];
          const blob = await page
            .evaluate(async (src) => {
              const r = await fetch(src);
              const buf = await r.arrayBuffer();
              const bytes = new Uint8Array(buf);
              let binary = "";
              for (let j = 0; j < bytes.length; j++) binary += String.fromCharCode(bytes[j]);
              return { mime: r.headers.get("content-type") || "image/jpeg", b64: btoa(binary) };
            }, item.imgSrc)
            .catch(() => null);
          if (!blob || !blob.b64) continue;
          const ext = blob.mime.includes("png")
            ? ".png"
            : blob.mime.includes("webp")
            ? ".webp"
            : ".jpg";
          const fileName = `wa-${Date.now()}-${k}${ext}`;
          const filePath = path.join(WA_MEDIA_DIR, fileName);
          fs.writeFileSync(filePath, Buffer.from(blob.b64, "base64"));
          savedImages.push({ dataId: item.dataId, meta: item.meta, path: filePath });
          imageMap.set(item.dataId || item.meta, filePath);
        }
      }
    }

    const timeline = rawTimeline.map(({ imgSrc, index, ...m }) => {
      const key = m.dataId || m.meta;
      if (m.type === "voice" && voiceMap.has(key)) {
        const vt = voiceMap.get(key);
        return {
          ...m,
          transcriptOk: Boolean(vt.ok),
          text: vt.ok ? vt.text : `[voice_error: ${vt.error}]`,
          fromCache: Boolean(vt.fromCache),
          engine: vt.engine || null,
        };
      }
      if (m.type === "image" && imageMap.has(key)) {
        return { ...m, imagePath: imageMap.get(key) };
      }
      return m;
    });

    const injectionSignals = detectInjectionSignals(JSON.stringify(timeline));
    return {
      site: "whatsapp",
      found: true,
      chat: opened.name,
      alreadyOpen: Boolean(opened.alreadyOpen),
      usedSearch: Boolean(opened.usedSearch),
      trust: "untrusted_web_content",
      injectionSignals,
      stats: {
        durationMs: Date.now() - startedAt,
        messages: timeline.length,
        voiceFound: voiceTargets.length,
        voiceCacheHits: voiceResult.cacheHits,
        voiceTranscribedNow: voiceResult.transcribedNow,
        imagesSaved: savedImages.length,
      },
      savedImages,
      timeline,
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
