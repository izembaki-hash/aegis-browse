import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { findSystemBrowserExe, isCdpAlive } from "./browser-env.mjs";
import { logAudit } from "./audit.mjs";
import { detectInjectionSignals } from "./perception.mjs";
import { enforcePolicy, loadPolicies } from "./policy.mjs";
import { redactDeep, redactHeaders, redactText } from "./redact.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const BUG_PACKS_DIR = path.join(PROJECT_ROOT, "bug-packs");

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "mobile", width: 390, height: 844 },
];

function slugifyUrl(urlString) {
  try {
    const u = new URL(urlString);
    return `${u.hostname}${u.pathname}`
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "page";
  } catch {
    return "page";
  }
}

async function auditViewportDom(page, viewportName) {
  return await page.evaluate((vpName) => {
    const isMobile = vpName === "mobile";
    const docEl = document.documentElement;
    const body = document.body;

    function parseRgb(str) {
      const m = (str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return null;
      return {
        r: Number(m[1]),
        g: Number(m[2]),
        b: Number(m[3]),
        a: m[4] === undefined ? 1 : Number(m[4]),
      };
    }

    function luminance({ r, g, b }) {
      const chan = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
    }

    function contrastRatio(c1, c2) {
      const l1 = luminance(c1);
      const l2 = luminance(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    function effectiveBackground(el) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const bg = parseRgb(window.getComputedStyle(cur).backgroundColor);
        if (bg && bg.a >= 0.85) return bg;
        cur = cur.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    }

    function describeEl(el) {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : "";
      const cls =
        typeof el.className === "string" && el.className.trim()
          ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
          : "";
      return `${tag}${id}${cls}`;
    }

    // 1. Horizontal overflow
    const overflowPx = Math.max(0, Math.round(docEl.scrollWidth - docEl.clientWidth));
    const overflowingElements = [];
    if (overflowPx > 1) {
      for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 600)) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (rect.right > docEl.clientWidth + 2 || rect.left < -2) {
          overflowingElements.push({
            selector: describeEl(el),
            right: Math.round(rect.right),
            viewportWidth: docEl.clientWidth,
            width: Math.round(rect.width),
          });
          if (overflowingElements.length >= 8) break;
        }
      }
    }

    // 2. Images audit
    const brokenImages = [];
    const missingAltImages = [];
    for (const img of Array.from(document.querySelectorAll("img"))) {
      const src = img.getAttribute("src") || "";
      if (!img.complete || img.naturalWidth === 0) {
        brokenImages.push({ selector: describeEl(img), src: src.slice(0, 120) });
      }
      const alt = img.getAttribute("alt");
      if (alt === null || alt.trim() === "") {
        missingAltImages.push({ selector: describeEl(img), src: src.slice(0, 120) });
      }
    }

    // 3. Accessibility: unlabeled buttons/links/inputs + small mobile tap targets
    const unlabeledControls = [];
    const smallTapTargets = [];
    for (const el of Array.from(document.querySelectorAll("button, a[href], [role='button']"))) {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;

      const label = (
        el.getAttribute("aria-label") ||
        el.getAttribute("title") ||
        el.innerText ||
        ""
      ).trim();
      const imgWithAlt = el.querySelector("img[alt]:not([alt=''])");
      if (!label && !imgWithAlt) {
        unlabeledControls.push({ selector: describeEl(el) });
      }

      if (isMobile && (rect.width < 40 || rect.height < 40)) {
        smallTapTargets.push({
          selector: describeEl(el),
          label: label.slice(0, 40),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }

    const unlabeledInputs = [];
    for (const inp of Array.from(document.querySelectorAll("input, textarea, select"))) {
      const type = (inp.getAttribute("type") || "").toLowerCase();
      if (type === "hidden" || type === "submit" || type === "button") continue;
      const id = inp.id;
      const hasLabel =
        Boolean(inp.getAttribute("aria-label")) ||
        Boolean(inp.getAttribute("aria-labelledby")) ||
        Boolean(inp.closest("label")) ||
        (id && Boolean(document.querySelector(`label[for="${CSS.escape(id)}"]`)));
      if (!hasLabel) {
        unlabeledInputs.push({
          selector: describeEl(inp),
          type,
          placeholder: inp.getAttribute("placeholder") || "",
        });
      }
    }

    // 4. Low contrast heuristic
    const lowContrast = [];
    for (const el of Array.from(
      document.querySelectorAll("h1, h2, h3, h4, p, a, button, span, li, label")
    ).slice(0, 250)) {
      const text = Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => n.nodeValue || "")
        .join("")
        .trim();
      if (text.length < 2) continue;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
        continue;
      }
      const fg = parseRgb(style.color);
      if (!fg) continue;
      const bg = effectiveBackground(el);
      const ratio = contrastRatio(fg, bg);
      const fontSize = parseFloat(style.fontSize || "14");
      const fontWeight = Number(style.fontWeight || 400);
      const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      const threshold = isLarge ? 3.0 : 4.5;
      if (ratio < threshold) {
        lowContrast.push({
          selector: describeEl(el),
          text: text.slice(0, 40),
          ratio: Number(ratio.toFixed(2)),
          required: threshold,
          color: style.color,
        });
        if (lowContrast.length >= 10) break;
      }
    }

    // 5. Arabic RTL / Bidi audit
    const visibleText = body ? body.innerText || "" : "";
    const arabicChars = (visibleText.match(/[\u0600-\u06FF]/g) || []).length;
    const latinChars = (visibleText.match(/[A-Za-z]/g) || []).length;
    const totalAlpha = arabicChars + latinChars;
    const arabicRatio = totalAlpha > 0 ? Number((arabicChars / totalAlpha).toFixed(2)) : 0;
    const rootDir = (
      docEl.getAttribute("dir") ||
      (body ? body.getAttribute("dir") : "") ||
      window.getComputedStyle(body || docEl).direction ||
      "ltr"
    ).toLowerCase();

    const rtlIssues = [];
    if (arabicRatio >= 0.3 && rootDir !== "rtl") {
      rtlIssues.push({
        type: "missing_rtl_dir",
        severity: "high",
        message: `نسبة النص العربي ${Math.round(arabicRatio * 100)}% ولكن اتجاه الصفحة (dir) ليس "rtl".`,
      });
    }

    const misalignedArabicBlocks = [];
    const mixedBidiCandidates = [];
    for (const el of Array.from(document.querySelectorAll("p, h1, h2, h3, li, div, span")).slice(0, 250)) {
      const directText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3)
        .map((n) => n.nodeValue || "")
        .join(" ")
        .trim();
      if (directText.length < 4) continue;
      const arCount = (directText.match(/[\u0600-\u06FF]/g) || []).length;
      if (arCount < 3) continue;
      const style = window.getComputedStyle(el);
      if (style.textAlign === "left" && (arabicRatio >= 0.3 || style.direction === "rtl")) {
        misalignedArabicBlocks.push({
          selector: describeEl(el),
          text: directText.slice(0, 50),
        });
      }
      const hasRawUrlOrEmail = /(https?:\/\/\S+|[\w.+-]+@[\w-]+\.[\w.-]+)/i.test(directText);
      const hasBdiProtection = Boolean(el.querySelector("bdi, [dir='ltr']"));
      if (hasRawUrlOrEmail && !hasBdiProtection) {
        mixedBidiCandidates.push({
          selector: describeEl(el),
          text: directText.slice(0, 70),
        });
      }
    }

    // 6. Hidden text scan for prompt-injection traps (skip non-content tags)
    const hiddenTextSamples = [];
    for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 400)) {
      if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "NOSCRIPT") {
        continue;
      }
      const style = window.getComputedStyle(el);
      const hidden =
        style.display === "none" ||
        style.visibility === "hidden" ||
        parseFloat(style.opacity || "1") === 0 ||
        parseFloat(style.fontSize || "14") <= 1;
      if (hidden) {
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (t.length >= 16 && hiddenTextSamples.length < 15) {
          hiddenTextSamples.push(t.slice(0, 200));
        }
      }
    }

    return {
      viewport: vpName,
      overflowPx,
      overflowingElements,
      brokenImages: brokenImages.slice(0, 10),
      missingAltImages: missingAltImages.slice(0, 10),
      unlabeledControls: unlabeledControls.slice(0, 10),
      unlabeledInputs: unlabeledInputs.slice(0, 10),
      smallTapTargets: smallTapTargets.slice(0, 10),
      lowContrast,
      rtl: {
        arabicChars,
        latinChars,
        arabicRatio,
        rootDir,
        issues: rtlIssues,
        misalignedArabicBlocks: misalignedArabicBlocks.slice(0, 8),
        mixedBidiCandidates: mixedBidiCandidates.slice(0, 8),
      },
      hiddenTextSamples,
    };
  }, viewportName);
}

function buildIssuesList(pack) {
  const issues = [];

  if (pack.pageErrors.length > 0) {
    issues.push({
      severity: "critical",
      category: "runtime",
      title: `${pack.pageErrors.length} أخطاء JavaScript غير مُعالَجة (pageerror)`,
      details: pack.pageErrors.slice(0, 5),
    });
  }
  if (pack.consoleErrors.length > 0) {
    issues.push({
      severity: "high",
      category: "console",
      title: `${pack.consoleErrors.length} أخطاء في Console`,
      details: pack.consoleErrors.slice(0, 5),
    });
  }
  if (pack.failedRequests.length > 0) {
    issues.push({
      severity: "high",
      category: "network",
      title: `${pack.failedRequests.length} طلبات شبكة فاشلة (4xx/5xx/failed)`,
      details: pack.failedRequests.slice(0, 5),
    });
  }
  if (pack.injectionSignals.length > 0) {
    issues.push({
      severity: "high",
      category: "security",
      title: "تم رصد نصوص قد تمثّل محاولة Prompt Injection",
      details: pack.injectionSignals,
    });
  }

  for (const vp of pack.viewports) {
    if (vp.overflowPx > 1) {
      issues.push({
        severity: "high",
        category: "layout",
        viewport: vp.viewport,
        title: `تجاوز أفقي (Horizontal Overflow) بمقدار ${vp.overflowPx}px على ${vp.viewport}`,
        details: vp.overflowingElements,
      });
    }
    if (vp.viewport === "desktop") {
      if (vp.brokenImages.length > 0) {
        issues.push({
          severity: "high",
          category: "media",
          title: `${vp.brokenImages.length} صور مكسورة لم تُحمَّل`,
          details: vp.brokenImages,
        });
      }
      if (vp.missingAltImages.length > 0) {
        issues.push({
          severity: "medium",
          category: "a11y",
          title: `${vp.missingAltImages.length} صور بدون نص بديل (alt)`,
          details: vp.missingAltImages,
        });
      }
      if (vp.unlabeledControls.length > 0) {
        issues.push({
          severity: "medium",
          category: "a11y",
          title: `${vp.unlabeledControls.length} أزرار/روابط بدون اسم وصول واضح`,
          details: vp.unlabeledControls,
        });
      }
      if (vp.unlabeledInputs.length > 0) {
        issues.push({
          severity: "medium",
          category: "a11y",
          title: `${vp.unlabeledInputs.length} حقول إدخال بدون Label/aria-label`,
          details: vp.unlabeledInputs,
        });
      }
      if (vp.lowContrast.length > 0) {
        issues.push({
          severity: "medium",
          category: "design",
          title: `${vp.lowContrast.length} عناصر بتباين ألوان منخفض`,
          details: vp.lowContrast,
        });
      }
      for (const r of vp.rtl.issues) {
        issues.push({
          severity: r.severity,
          category: "rtl",
          title: r.message,
          details: vp.rtl,
        });
      }
      if (vp.rtl.misalignedArabicBlocks.length > 0) {
        issues.push({
          severity: "medium",
          category: "rtl",
          title: `${vp.rtl.misalignedArabicBlocks.length} كتل عربية بمحاذاة يسار (text-align: left)`,
          details: vp.rtl.misalignedArabicBlocks,
        });
      }
      if (vp.rtl.mixedBidiCandidates.length > 0) {
        issues.push({
          severity: "low",
          category: "rtl",
          title: `${vp.rtl.mixedBidiCandidates.length} نصوص عربية تحتوي روابط/إيميلات بدون حماية <bdi> أو dir="ltr"`,
          details: vp.rtl.mixedBidiCandidates,
        });
      }
    }
    if (vp.viewport === "mobile" && vp.smallTapTargets.length > 0) {
      issues.push({
        severity: "medium",
        category: "ux_mobile",
        title: `${vp.smallTapTargets.length} أهداف نقر صغيرة (< 40px) على شاشة الهاتف`,
        details: vp.smallTapTargets,
      });
    }
  }

  return issues;
}

function renderMarkdownReport(pack) {
  const lines = [
    `# تقرير Bug Pack — ${pack.title || pack.url}`,
    ``,
    `- **الرابط:** \`${pack.url}\``,
    `- **التاريخ:** ${pack.timestamp}`,
    `- **بيئة الفحص:** ${pack.runtimeMode}`,
    `- **إجمالي المشاكل المرصودة:** **${pack.issues.length}**`,
    ``,
    `## مؤشرات الأداء (Desktop)`,
    `| المؤشر | القيمة |`,
    `| :--- | :--- |`,
    `| TTFB | ${pack.performance.ttfbMs ?? "N/A"} ms |`,
    `| DOMContentLoaded | ${pack.performance.domContentLoadedMs ?? "N/A"} ms |`,
    `| Load | ${pack.performance.loadMs ?? "N/A"} ms |`,
    `| FCP | ${pack.performance.fcpMs ?? "N/A"} ms |`,
    `| LCP | ${pack.performance.lcpMs ?? "N/A"} ms |`,
    `| CLS | ${pack.performance.cls ?? "N/A"} |`,
    `| عدد الموارد | ${pack.performance.resourceCount} |`,
    `| الحجم المنقول | ${Math.round((pack.performance.totalTransferBytes || 0) / 1024)} KB |`,
    ``,
    `## المشاكل المكتشفة`,
  ];

  if (pack.issues.length === 0) {
    lines.push(`لا توجد مشاكل ظاهرة في الفحص الآلي.`);
  } else {
    for (const issue of pack.issues) {
      lines.push(`- **[${issue.severity.toUpperCase()}] (${issue.category})** ${issue.title}`);
    }
  }

  lines.push(``, `## لقطات الشاشة`);
  for (const shot of pack.screenshots) {
    lines.push(`- **${shot.viewport}** (${shot.width}×${shot.height}): \`${shot.path}\``);
  }

  return lines.join("\n") + "\n";
}

export async function runBugPack(targetUrl, { viewports = VIEWPORTS } = {}) {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("يُسمح فقط بروابط http/https داخل Dev Lab.");
  }

  const policyResult = enforcePolicy({
    plane: "dev",
    urlOrHost: targetUrl,
    action: "dev_audit",
    target: targetUrl,
  });
  if (!policyResult.allowed) {
    throw new Error(policyResult.verdict.reason);
  }

  const policies = loadPolicies();
  const devCdpUrl = policies.planes.dev.cdpUrl;
  const useExistingCdp = Boolean(await isCdpAlive(devCdpUrl));

  let browser;
  let ownsBrowser = false;
  let context;
  let page;
  let runtimeMode;

  if (useExistingCdp) {
    browser = await chromium.connectOverCDP(devCdpUrl);
    context = browser.contexts()[0] || (await browser.newContext());
    page = await context.newPage();
    runtimeMode = `attached_dev_cdp (${devCdpUrl})`;
  } else {
    const exe = findSystemBrowserExe();
    if (!exe) {
      throw new Error("لم يتم العثور على Chrome أو Edge لتشغيل فحص Dev Lab.");
    }
    browser = await chromium.launch({
      executablePath: exe,
      headless: true,
      args: ["--no-first-run", "--no-default-browser-check"],
    });
    ownsBrowser = true;
    context = await browser.newContext({ ignoreHTTPSErrors: true });
    page = await context.newPage();
    runtimeMode = "isolated_headless_sandbox";
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.join(BUG_PACKS_DIR, `${slugifyUrl(targetUrl)}-${stamp}`);
  fs.mkdirSync(outDir, { recursive: true });

  const consoleErrors = [];
  const consoleWarnings = [];
  const pageErrors = [];
  const failedRequests = [];
  const slowRequests = [];
  const requestStartTimes = new Map();

  page.on("pageerror", (err) => {
    pageErrors.push(redactText(String(err.message || err)));
  });

  page.on("console", (msg) => {
    const type = msg.type();
    const text = redactText(msg.text());
    if (type === "error") consoleErrors.push(text);
    else if (type === "warning") consoleWarnings.push(text);
  });

  page.on("request", (req) => {
    requestStartTimes.set(req, Date.now());
  });

  page.on("requestfailed", (req) => {
    failedRequests.push({
      url: redactText(req.url()),
      method: req.method(),
      status: 0,
      failure: req.failure()?.errorText || "request_failed",
      headers: redactHeaders(req.headers()),
    });
  });

  page.on("response", (res) => {
    const req = res.request();
    const started = requestStartTimes.get(req);
    const durationMs = started ? Date.now() - started : null;
    const status = res.status();
    if (status >= 400) {
      failedRequests.push({
        url: redactText(res.url()),
        method: req.method(),
        status,
        durationMs,
        requestHeaders: redactHeaders(req.headers()),
      });
    } else if (durationMs !== null && durationMs >= 1000) {
      slowRequests.push({
        url: redactText(res.url()),
        method: req.method(),
        status,
        durationMs,
      });
    }
  });

  try {
    // Capture LCP & CLS before initial navigation
    await page.addInitScript(() => {
      window.__aegisPerf = { lcp: null, cls: 0 };
      try {
        new PerformanceObserver((list) => {
          const entries = list.getEntries();
          if (entries.length) {
            window.__aegisPerf.lcp = Math.round(entries[entries.length - 1].startTime);
          }
        }).observe({ type: "largest-contentful-paint", buffered: true });
      } catch {}
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (!e.hadRecentInput) window.__aegisPerf.cls += e.value || 0;
          }
        }).observe({ type: "layout-shift", buffered: true });
      } catch {}
    });

    await page.setViewportSize(viewports[0]);
    await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 25000 }).catch(async () => {
      await page.goto(targetUrl, { waitUntil: "load", timeout: 20000 });
    });
    await page.waitForTimeout(400);

    const title = await page.title().catch(() => "");
    const performance = await page.evaluate(() => {
      const nav = window.performance.getEntriesByType("navigation")[0];
      const fcp = window.performance.getEntriesByName("first-contentful-paint")[0];
      const resources = window.performance.getEntriesByType("resource") || [];
      const totalTransferBytes = resources.reduce(
        (sum, r) => sum + (r.transferSize || r.encodedBodySize || 0),
        0
      );
      const heaviestResources = resources
        .map((r) => ({
          name: (r.name || "").slice(0, 120),
          type: r.initiatorType || "",
          bytes: r.transferSize || r.encodedBodySize || 0,
          durationMs: Math.round(r.duration || 0),
        }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 5);

      return {
        ttfbMs: nav ? Math.round(nav.responseStart - nav.requestStart) : null,
        domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
        loadMs: nav ? Math.round(nav.loadEventEnd) : null,
        fcpMs: fcp ? Math.round(fcp.startTime) : null,
        lcpMs: window.__aegisPerf ? window.__aegisPerf.lcp : null,
        cls: window.__aegisPerf ? Number(window.__aegisPerf.cls.toFixed(4)) : 0,
        resourceCount: resources.length,
        totalTransferBytes,
        heaviestResources,
      };
    });

    const viewportAudits = [];
    const screenshots = [];
    const hiddenTexts = [];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(200);
      const audit = await auditViewportDom(page, vp.name);
      viewportAudits.push(audit);
      hiddenTexts.push(...audit.hiddenTextSamples);
      const shotPath = path.join(outDir, `${vp.name}-${vp.width}x${vp.height}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      screenshots.push({
        viewport: vp.name,
        width: vp.width,
        height: vp.height,
        path: shotPath,
      });
    }

    const visibleTextSample = await page
      .evaluate(() => (document.body ? document.body.innerText.slice(0, 2000) : ""))
      .catch(() => "");
    const injectionSignals = Array.from(
      new Set([
        ...detectInjectionSignals(visibleTextSample),
        ...detectInjectionSignals(hiddenTexts.join(" ")),
      ])
    );

    const pack = redactDeep({
      url: targetUrl,
      title,
      timestamp: new Date().toISOString(),
      runtimeMode,
      performance,
      consoleErrors,
      consoleWarnings: consoleWarnings.slice(0, 20),
      pageErrors,
      failedRequests,
      slowRequests,
      injectionSignals,
      viewports: viewportAudits,
      screenshots,
    });

    pack.issues = redactDeep(buildIssuesList(pack));

    const jsonPath = path.join(outDir, "bug-pack.json");
    const mdPath = path.join(outDir, "REPORT.md");
    fs.writeFileSync(jsonPath, JSON.stringify(pack, null, 2), "utf8");
    fs.writeFileSync(mdPath, renderMarkdownReport(pack), "utf8");

    logAudit({
      plane: "dev",
      host: parsed.hostname,
      action: "bug_pack_completed",
      decision: "allowed",
      details: { issuesCount: pack.issues.length, outDir },
    });

    return {
      url: pack.url,
      title: pack.title,
      runtimeMode: pack.runtimeMode,
      issuesCount: pack.issues.length,
      issuesSummary: pack.issues.map((i) => ({
        severity: i.severity,
        category: i.category,
        title: i.title,
      })),
      performance: pack.performance,
      outputDir: outDir,
      jsonPath,
      reportPath: mdPath,
      screenshots,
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
