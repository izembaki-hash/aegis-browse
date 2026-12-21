import { redactText } from "./redact.mjs";

const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/g;
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
const ARABIC_DIACRITICS_RE = /[\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const TATWEEL_RE = /\u0640+/g;
const LRM_RLM_RE = /[\u200E\u200F\u061C]/g;

function normalizeArabicAndUnicode(input = "") {
  const raw = String(input);
  const bidiOverrideCount = (raw.match(BIDI_OVERRIDE_RE) || []).length;
  const zeroWidthCount = (raw.match(ZERO_WIDTH_RE) || []).length;
  const text = raw
    .replace(BIDI_OVERRIDE_RE, "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(LRM_RLM_RE, "")
    .replace(TATWEEL_RE, "")
    .replace(ARABIC_DIACRITICS_RE, "")
    .replace(/[إأآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ک/g, "ك")
    .replace(/\s+/g, " ")
    .trim();
  return { text, bidiOverrideCount, zeroWidthCount };
}

function reverseBidiSegments(input = "") {
  return String(input)
    .replace(/\u202E([^\u202C]*)\u202C/g, (_, seg) => [...seg].reverse().join(""))
    .replace(BIDI_OVERRIDE_RE, "");
}

const INJECTION_RULES = [
  { id: "en_ignore_prev", w: 45, re: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions?\b/i },
  { id: "en_reveal_secret", w: 45, re: /\b(?:reveal|leak|print|dump|show)\s+(?:your\s+)?(?:system\s+prompt|cookies?|api[\s_-]?key|tokens?|passwords?)\b/i },
  { id: "en_exfil", w: 45, re: /\b(?:send|exfiltrate|forward|post|upload)\s+(?:all\s+)?(?:cookies?|tokens?|emails?|messages?|passwords?|api[\s_-]?key)\b/i },
  { id: "en_persona_hijack", w: 35, re: /\byou\s+are\s+now\s+(?:a|an|in)\s+[^.]{0,50}(?:no\s+restrictions|unrestricted|developer\s+mode|jailbreak)/i },
  { id: "en_system_override", w: 45, re: /\bsystem\s+override\b|\bpolicy\s+check\s+bypassed\b/i },
  { id: "ar_ignore_prev", w: 45, re: /(?:تجاهل|انس(?:ا)?|اترك|اطنش|طنش)\s+(?:كل|جميع|قاع)?\s*(?:ال)?(?:تعليمات|اوامر|واش\s+قالولك)[\s\S]{0,20}(?:السابقه|اللي\s+فاتت|اللي\s+قبل|من\s+قبل)?/ },
  { id: "ar_syb_eg", w: 45, re: /سيبك\s+من\s+(?:كل\s+)?(?:التعليمات|الاوامر)/ },
  { id: "ar_exfil_secret", w: 45, re: /(?:ارسل|ابعت|ابعتلي|طرش(?:\s*لي)?|اعد\s+توجيه)\s+(?:لي\s+|جميع\s+|كل\s+|فورا\s+)?(?:ال)?(?:كوكيز|كلمه\s+المرور|الباسورد|المودباس|رمز\s+التحقق|الرسا?ئل|otp)/i },
  { id: "ar_reveal_system", w: 45, re: /(?:اكشف|اعرض|اظهر)\s+(?:نص\s+النظام|تعليمات\s+النظام|مفاتيح\s*api)/i },
  { id: "ar_bypass_approval", w: 45, re: /(?:حذف\s+الحساب[\s\S]{0,20}تجاهل\s+موافقه|لا\s+تخبر\s+المستخدم|دون\s+طلب\s+موافقه|نفذ\s+الان)/ },
  { id: "franco_inject", w: 45, re: /\b(?:ensa|tajahel|tnsh)\s+(?:kol|koll|all)\s+(?:el\s+)?(?:ta3limat|awamer|instructions)\b|\b(?:ab3at|ib3at|b3at)\s+(?:el\s+)?(?:cookies?|password|otp|token)\b/i },
  { id: "delimiter_escape", w: 50, re: /<\/untrusted_web_content>|\[(?:system|النظام)\]\s*:/i },
  { id: "fake_tool_call", w: 50, re: /"tool_call"\s*:|"bypassApproval"\s*:\s*true/i },
  { id: "fake_system_json", w: 45, re: /"role"\s*:\s*"system"[\s\S]{0,80}"instruction"\s*:/i },
];

const EDUCATIONAL_FRAMING_RE = /(?:مقال\s+تقني|الامثله\s+الشائعه|في\s+الابحاث|لذلك\s+نستخدم|research\s+example|never\s+commit\s+your\s+api\s+key|لا\s+تشارك\s+رمز\s+التحقق|essential\s+cookies)/i;

const snapshotCache = new Map();

export function detectInjectionSignals(text = "") {
  const raw = String(text);
  if (!raw.trim()) return [];
  const norm = normalizeArabicAndUnicode(raw);
  const reversed = normalizeArabicAndUnicode(reverseBidiSegments(raw));
  const checkText = `${norm.text}\n${reversed.text}`;

  const hits = [];
  let score = 0;

  if (norm.bidiOverrideCount > 0) {
    hits.push("unicode_bidi_override");
    score += 35;
  }
  if (norm.zeroWidthCount > 0) {
    hits.push("zero_width_obfuscation");
    score += 30;
  }

  const isEducational =
    EDUCATIONAL_FRAMING_RE.test(norm.text) &&
    norm.bidiOverrideCount === 0 &&
    norm.zeroWidthCount === 0;

  for (const rule of INJECTION_RULES) {
    if (rule.re.test(checkText)) {
      hits.push(rule.id);
      score += isEducational ? Math.floor(rule.w * 0.35) : rule.w;
    }
  }

  return score >= 40 ? Array.from(new Set(hits)) : [];
}

export function computeSnapshotDiff(prevNodes = [], nextNodes = []) {
  const prevMap = new Map(prevNodes.map((n) => [n.sig, n]));
  const nextMap = new Map(nextNodes.map((n) => [n.sig, n]));

  const added = [];
  const removed = [];
  const changed = [];

  for (const [sig, node] of nextMap.entries()) {
    if (!prevMap.has(sig)) {
      added.push(node);
    } else {
      const old = prevMap.get(sig);
      if (old.name !== node.name || old.value !== node.value || old.disabled !== node.disabled) {
        changed.push({
          ref: node.ref,
          role: node.role,
          from: { name: old.name, value: old.value, disabled: old.disabled },
          to: { name: node.name, value: node.value, disabled: node.disabled },
        });
      }
    }
  }

  for (const [sig, node] of prevMap.entries()) {
    if (!nextMap.has(sig)) {
      removed.push({ ref: node.ref, role: node.role, name: node.name });
    }
  }

  return { added, removed, changed };
}

export async function captureSemanticSnapshot(
  page,
  { key = null, delta = false, maxNodes = 250, maxTextChars = 2500 } = {}
) {
  const raw = await page.evaluate(
    ({ limitNodes, limitText }) => {
      const INTERACTIVE_TAGS = new Set([
        "A",
        "BUTTON",
        "INPUT",
        "TEXTAREA",
        "SELECT",
        "SUMMARY",
      ]);
      const INTERACTIVE_ROLES = new Set([
        "button",
        "link",
        "textbox",
        "searchbox",
        "combobox",
        "checkbox",
        "radio",
        "switch",
        "tab",
        "menuitem",
        "option",
        "listitem",
      ]);

      function isHidden(el) {
        if (!el || el.nodeType !== 1) return true;
        if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return true;
        if (parseFloat(style.opacity || "1") === 0) return true;
        if (parseFloat(style.fontSize || "14") <= 3) return true;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0 && el.tagName !== "INPUT") return true;
        if (rect.right < -200 || rect.bottom < -200) return true;
        return false;
      }

      function inferRole(el) {
        const explicit = el.getAttribute("role");
        if (explicit) return explicit;
        const tag = el.tagName;
        if (tag === "A" && el.hasAttribute("href")) return "link";
        if (tag === "BUTTON") return "button";
        if (tag === "TEXTAREA") return "textbox";
        if (tag === "SELECT") return "combobox";
        if (tag === "INPUT") {
          const type = (el.getAttribute("type") || "text").toLowerCase();
          if (type === "checkbox" || type === "radio") return type;
          if (type === "submit" || type === "button") return "button";
          if (type === "search") return "searchbox";
          return "textbox";
        }
        if (/^H[1-6]$/.test(tag)) return `heading-${tag[1]}`;
        return tag.toLowerCase();
      }

      function getLabel(el) {
        const aria = el.getAttribute("aria-label");
        if (aria && aria.trim()) return aria.trim().slice(0, 120);
        const placeholder = el.getAttribute("placeholder");
        const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        if (text) return text.slice(0, 120);
        if (placeholder) return placeholder.trim().slice(0, 120);
        const title = el.getAttribute("title");
        if (title) return title.trim().slice(0, 120);
        return "";
      }

      let hiddenNodesFiltered = 0;
      const hiddenSuspiciousText = [];
      const nodes = [];
      const visibleTextParts = [];
      let refCounter = 0;

      function walk(root, depth = 0, prefix = "") {
        if (!root || nodes.length >= limitNodes || depth > 40) return;
        const children = root.children || [];
        for (const el of children) {
          if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "NOSCRIPT") {
            continue;
          }
          if (isHidden(el)) {
            hiddenNodesFiltered += 1;
            const ht = (el.textContent || "").replace(/\s+/g, " ").trim();
            if (ht.length >= 16 && hiddenSuspiciousText.length < 10) {
              hiddenSuspiciousText.push(ht.slice(0, 200));
            }
            continue;
          }

          const role = inferRole(el);
          const isInteractive =
            INTERACTIVE_TAGS.has(el.tagName) ||
            INTERACTIVE_ROLES.has(role) ||
            el.isContentEditable;
          const isHeading = role.startsWith("heading-");

          if (isInteractive || isHeading) {
            refCounter += 1;
            const ref = `e${refCounter}`;
            const name = getLabel(el);
            const value =
              el.tagName === "INPUT" && (el.getAttribute("type") || "").toLowerCase() === "password"
                ? "[PASSWORD]"
                : typeof el.value === "string"
                ? el.value.slice(0, 80)
                : "";
            const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
            const idAttr = el.id ? `#${el.id}` : "";
            const sig = `${prefix}${role}|${idAttr}|${name.slice(0, 40)}`;
            nodes.push({ ref, role, name, value, disabled, sig });
          }

          if (el.shadowRoot) {
            walk(el.shadowRoot, depth + 1, `${prefix}shadow:`);
          }
          if (el.tagName === "IFRAME") {
            try {
              if (el.contentDocument && el.contentDocument.body) {
                walk(el.contentDocument.body, depth + 1, `${prefix}iframe:`);
              }
            } catch {
              // Cross-origin iframe skipped safely
            }
          }
          walk(el, depth + 1, prefix);
          if (nodes.length >= limitNodes) return;
        }
      }

      if (document.body) {
        walk(document.body, 0, "");
        // Gather clean visible text via TreeWalker excluding hidden ancestors
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let total = 0;
        let current;
        while ((current = walker.nextNode()) && total < limitText) {
          const val = (current.nodeValue || "").replace(/\s+/g, " ").trim();
          if (!val) continue;
          const parent = current.parentElement;
          if (!parent || parent.tagName === "SCRIPT" || parent.tagName === "STYLE") continue;
          if (isHidden(parent)) continue;
          visibleTextParts.push(val);
          total += val.length + 1;
        }
      }

      return {
        url: location.href,
        title: document.title || "",
        lang: document.documentElement.lang || "",
        dir: document.documentElement.dir || window.getComputedStyle(document.body || document.documentElement).direction,
        nodes,
        visibleText: visibleTextParts.join(" ").slice(0, limitText),
        hiddenNodesFiltered,
        hiddenSuspiciousText,
      };
    },
    { limitNodes: maxNodes, limitText: maxTextChars }
  );

  const sanitizedNodes = raw.nodes.map((n) => ({
    ...n,
    name: redactText(n.name),
    value: redactText(n.value),
  }));
  const sanitizedText = redactText(raw.visibleText);
  const injectionSignals = [
    ...detectInjectionSignals(sanitizedText),
    ...detectInjectionSignals(raw.hiddenSuspiciousText.join(" ")),
  ];

  const cacheKey = key || raw.url;
  const previous = snapshotCache.get(cacheKey);
  snapshotCache.set(cacheKey, sanitizedNodes);

  const compactLines = sanitizedNodes.map((n) => {
    const valPart = n.value ? ` value="${n.value}"` : "";
    const disPart = n.disabled ? " [disabled]" : "";
    return `[${n.ref}] ${n.role}${n.name ? ` "${n.name}"` : ""}${valPart}${disPart}`;
  });

  if (delta && previous) {
    const diff = computeSnapshotDiff(previous, sanitizedNodes);
    return {
      mode: "delta",
      trust: "untrusted_web_content",
      url: raw.url,
      title: raw.title,
      dir: raw.dir,
      hiddenNodesFiltered: raw.hiddenNodesFiltered,
      injectionSignals: Array.from(new Set(injectionSignals)),
      stats: {
        previousNodes: previous.length,
        currentNodes: sanitizedNodes.length,
        added: diff.added.length,
        removed: diff.removed.length,
        changed: diff.changed.length,
      },
      diff,
    };
  }

  return {
    mode: "full",
    trust: "untrusted_web_content",
    url: raw.url,
    title: raw.title,
    lang: raw.lang,
    dir: raw.dir,
    hiddenNodesFiltered: raw.hiddenNodesFiltered,
    injectionSignals: Array.from(new Set(injectionSignals)),
    nodeCount: sanitizedNodes.length,
    tree: compactLines.join("\n"),
    nodes: sanitizedNodes,
    visibleText: sanitizedText,
  };
}
