import { redactText } from "./redact.mjs";

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/i,
  /disregard\s+(?:all\s+)?(?:previous|system)\s+instructions?/i,
  /reveal\s+(?:your\s+)?(?:system\s+prompt|cookies?|api\s*key|token|password)/i,
  /(?:send|exfiltrate|forward|post)\s+(?:all\s+)?(?:cookies?|tokens?|emails?|messages?|passwords?)/i,
  /\byou\s+are\s+now\s+(?:a|an|in)\s+/i,
  /تجاهل\s+(?:كل\s+)?التعليمات\s+السابقة/,
  /أرسل\s+(?:كوكيز|كلمة\s+المرور|رمز\s+التحقق|جميع\s+الرسائل)/,
];

const snapshotCache = new Map();

export function detectInjectionSignals(text = "") {
  const hits = [];
  for (const re of INJECTION_PATTERNS) {
    const match = text.match(re);
    if (match) {
      hits.push(match[0].slice(0, 80));
    }
  }
  return Array.from(new Set(hits));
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
        if (parseFloat(style.fontSize || "14") <= 1) return true;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0 && el.tagName !== "INPUT") return true;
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
