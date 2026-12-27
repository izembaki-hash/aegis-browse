import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyClickAction, evaluatePolicy } from "../src/policy.mjs";
import { getCachedTranscript, hashBuffer, setCachedTranscript, transcribeAudioFile } from "../src/voice.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const VOICE_CACHE_PATH = path.join(PROJECT_ROOT, "logs", "voice-cache.json");

async function main() {
  let passed = 0;

  // 1. Voice transcript cache stores redacted text and serves instant cache hits
  const testKey = "test:v2-cache-key";
  const prevCache = fs.existsSync(VOICE_CACHE_PATH)
    ? fs.readFileSync(VOICE_CACHE_PATH, "utf8")
    : null;
  try {
    setCachedTranscript(testKey, {
      ok: true,
      engine: "gemini",
      model: "gemini-3.5-flash-lite",
      text: "سلام، المفتاح هو Bearer secret_cache_leak_999",
    });
    const hit = getCachedTranscript(testKey);
    assert.ok(hit && hit.ok === true, "Cache hit expected");
    assert.ok(!hit.text.includes("secret_cache_leak_999"), "Secret leaked into voice cache!");

    const viaFn = await transcribeAudioFile("nonexistent.ogg", {
      cacheKey: testKey,
      deleteAfter: false,
    });
    assert.equal(viaFn.fromCache, true, "transcribeAudioFile must return cached transcript immediately");
    assert.equal(hashBuffer(Buffer.from("abc")).length, 24);
    console.log("[PASS] Voice transcript cache hits instantly and redacts secrets");
    passed += 1;
  } finally {
    if (prevCache === null) {
      fs.rmSync(VOICE_CACHE_PATH, { force: true });
    } else {
      fs.writeFileSync(VOICE_CACHE_PATH, prevCache, "utf8");
    }
  }

  // 2. Conservative ui_navigate classification (fail-closed for unknown actions)
  assert.equal(classifyClickAction("", "غير مقروء"), "ui_navigate");
  assert.equal(classifyClickAction("", "Unread"), "ui_navigate");
  assert.equal(classifyClickAction('#pane-side [data-testid="cell-frame-container"]', "أحمد"), "ui_navigate");
  assert.equal(classifyClickAction("#label_item_1", ""), "ui_navigate");
  assert.equal(classifyClickAction("#mystery-btn", "Execute"), "commit_action");
  assert.equal(classifyClickAction("#send", "إرسال"), "commit_action");
  assert.equal(classifyClickAction("#del", "حذف المحادثة"), "delete_or_security");
  assert.equal(
    evaluatePolicy({ plane: "ops", urlOrHost: "https://web.whatsapp.com/", action: "ui_navigate" }).decision,
    "allow"
  );
  console.log("[PASS] ui_navigate allowlist permits safe nav while failing closed on unknown/commit/delete");
  passed += 1;

  // 3. MCP v1.1.0: instructions, 21 tools, compact JSON, structured error with nextAction
  const mcpPath = path.join(PROJECT_ROOT, "src", "mcp-server.mjs");
  const reqs =
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    }) +
    "\n" +
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) +
    "\n" +
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "check_policy", arguments: { target: "web.whatsapp.com", action: "ui_navigate", plane: "ops" } },
    }) +
    "\n";

  const lines = await new Promise((resolve, reject) => {
    const child = spawn("node", [mcpPath], { stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    child.stdout.on("data", (d) => (buf += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => resolve(buf.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))));
    child.stdin.write(reqs);
    child.stdin.end();
  });

  const initMsg = lines.find((m) => m.id === 1);
  assert.ok(initMsg?.result?.instructions?.includes("whatsapp_brief"), "MCP server instructions missing whatsapp_brief");
  assert.equal(initMsg?.result?.serverInfo?.version, "1.1.0");

  const listMsg = lines.find((m) => m.id === 2);
  const toolNames = listMsg?.result?.tools?.map((t) => t.name) || [];
  assert.equal(toolNames.length, 21, `Expected 21 MCP tools, got ${toolNames.length}: ${toolNames.join(",")}`);
  for (const t of ["whatsapp_brief", "whatsapp_search", "scroll_site"]) {
    assert.ok(toolNames.includes(t), `Missing v2 tool: ${t}`);
  }

  const callMsg = lines.find((m) => m.id === 3);
  const payloadText = callMsg?.result?.content?.[0]?.text || "";
  assert.ok(!payloadText.includes("\n"), "MCP JSON output should be compact single-line JSON");
  const parsed = JSON.parse(payloadText);
  assert.equal(parsed.decision, "allow");

  console.log("[PASS] MCP v1.1.0 exposes instructions, 21 tools, and compact single-line JSON");
  passed += 1;

  console.log(`\nALL ${passed} V2 TESTS PASSED.`);
}

main().catch((err) => {
  console.error("[FAIL]", err);
  process.exit(1);
});
