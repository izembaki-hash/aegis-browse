import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { findSystemBrowserExe } from "../src/browser-env.mjs";
import { deleteSkill, listSkills, runSkill, saveSkill } from "../src/replay.mjs";
import { compareScreenshots } from "../src/visual-diff.mjs";

const CHROME_PATH = findSystemBrowserExe();

async function main() {
  let passed = 0;

  // Serve two versions of a page (before/after) + a redesigned ID for self-healing test
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    const changed = req.url === "/after";
    res.end(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <title>اختبار المرحلة الثالثة</title>
  <style>
    body { margin: 24px; font-family: Arial, sans-serif; background: #fff; color: #111; }
    .card { width: 360px; padding: 20px; border: 1px solid #ddd; border-radius: 8px; }
    button { padding: 10px 18px; border: 0; border-radius: 6px; color: #fff; background: ${
      changed ? "#dc2626" : "#2563eb"
    }; }
  </style>
</head>
<body>
  <div class="card">
    <h1 id="page-title">مرحباً بك</h1>
    <input id="renamed-input" aria-label="الرسالة" placeholder="اكتب هنا" />
    <button id="redesigned-btn-v2">حفظ المسودة</button>
    <p id="status">جاهز</p>
  </div>
  <script>
    document.getElementById("redesigned-btn-v2").addEventListener("click", () => {
      const val = document.getElementById("renamed-input").value;
      document.getElementById("status").textContent = "تم الحفظ: " + val;
    });
  </script>
</body>
</html>`);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const afterUrl = `http://127.0.0.1:${port}/after`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aegis-phase3-"));

  try {
    // 1. Skill save redaction + list + Zero-LLM self-healing replay
    saveSkill({
      id: "tmp-self-heal-test",
      name: "Self Heal Test",
      description: "Token=secret_skill_leak_123",
      plane: "dev",
      variables: ["url", "msg"],
      steps: [
        { op: "goto", url: "{{url}}" },
        {
          op: "fill",
          selector: "#old-deleted-input",
          anchors: { ariaLabel: "الرسالة" },
          value: "{{msg}}",
        },
        {
          op: "click",
          selector: "#old-btn-v1",
          anchors: { role: "button", name: "حفظ المسودة" },
        },
        {
          op: "assert_text",
          selector: "#status",
          contains: "{{msg}}",
        },
        {
          op: "extract",
          selector: "#status",
          as: "finalStatus",
        },
      ],
    });

    const skills = listSkills();
    const saved = skills.find((s) => s.id === "tmp-self-heal-test");
    assert.ok(saved, "Saved skill should appear in listSkills()");
    const rawSaved = fs.readFileSync(saved.file, "utf8");
    assert.ok(!rawSaved.includes("secret_skill_leak_123"), "Secret leaked into saved skill JSON");
    console.log("[PASS] saveSkill redacts secrets and registers skill");
    passed += 1;

    const run = await runSkill("tmp-self-heal-test", {
      vars: { url: baseUrl, msg: "اختبار حي" },
    });
    assert.equal(run.ok, true);
    assert.equal(run.llmCallsUsed, 0);
    assert.equal(run.healedSteps, 2, "Expected both broken selectors to self-heal via anchors");
    assert.equal(run.outputs.finalStatus, "تم الحفظ: اختبار حي");
    console.log(`[PASS] Zero-LLM Skill Replay completed with ${run.healedSteps} self-healed steps in ${run.durationMs}ms`);
    passed += 1;

    // 2. When ALL anchors fail, return structured needs_llm_heal payload
    const brokenRun = await runSkill({
      id: "tmp-broken",
      plane: "dev",
      steps: [
        { op: "goto", url: baseUrl },
        { op: "click", selector: "#never-exists", anchors: { text: "غير موجود أبداً" } },
      ],
    });
    assert.equal(brokenRun.ok, false);
    assert.equal(brokenRun.status, "needs_llm_heal");
    assert.equal(brokenRun.stoppedAtStep, 1);
    assert.ok(brokenRun.healContextSnapshot && brokenRun.healContextSnapshot.includes("حفظ المسودة"));
    console.log("[PASS] Unresolvable step stops cleanly with needs_llm_heal + semantic snapshot");
    passed += 1;

    // 3. Built-in dev-rtl-smoke skill works end-to-end
    const smoke = await runSkill("dev-rtl-smoke", { vars: { url: baseUrl } });
    assert.equal(smoke.ok, true);
    assert.equal(smoke.outputs.heading, "مرحباً بك");
    assert.equal(smoke.outputs.overview.dir, "rtl");
    if (smoke.outputs.capture && fs.existsSync(smoke.outputs.capture)) {
      fs.unlinkSync(smoke.outputs.capture);
    }
    console.log("[PASS] Built-in dev-rtl-smoke skill executed cleanly with 0 LLM calls");
    passed += 1;

    // 4. Visual Diff (identical = 0%, modified button color = >0% + diff.png)
    const beforePng = path.join(tmpDir, "before.png");
    const afterPng = path.join(tmpDir, "after.png");
    const diffSamePng = path.join(tmpDir, "diff-same.png");
    const diffModPng = path.join(tmpDir, "diff-mod.png");

    const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 500, height: 320 } });
      await page.goto(baseUrl, { waitUntil: "networkidle" });
      await page.screenshot({ path: beforePng });
      await page.goto(afterUrl, { waitUntil: "networkidle" });
      await page.screenshot({ path: afterPng });
    } finally {
      await browser.close();
    }

    const sameDiff = await compareScreenshots(beforePng, beforePng, { outputPath: diffSamePng });
    assert.equal(sameDiff.identical, true);
    assert.equal(sameDiff.diffPercent, 0);

    const modDiff = await compareScreenshots(beforePng, afterPng, { outputPath: diffModPng });
    assert.equal(modDiff.identical, false);
    assert.ok(modDiff.diffPercent > 0, "Expected non-zero pixel diff");
    assert.ok(modDiff.diffBoundingBox && modDiff.diffBoundingBox.width > 0);
    assert.ok(fs.existsSync(diffModPng));
    console.log(`[PASS] Visual Diff verified: 0% on identical, ${modDiff.diffPercent}% (${modDiff.changedPixels}px) on changed button`);
    passed += 1;

    // Cleanup temp skill & temp screenshots
    deleteSkill("tmp-self-heal-test");
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nALL ${passed} PHASE-3 TESTS PASSED.`);
}

main().catch((err) => {
  console.error("[FAIL]", err);
  process.exit(1);
});
