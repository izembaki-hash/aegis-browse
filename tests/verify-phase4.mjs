import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createDashboardServer } from "../src/dashboard.mjs";
import { runBugPack } from "../src/dev-lab.mjs";
import { consumeApprovalToken } from "../src/policy.mjs";

async function main() {
  let passed = 0;
  const { server, csrfToken } = createDashboardServer({ port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. HTML serves with CSRF token + security headers
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    const html = await htmlRes.text();
    assert.ok(html.includes(csrfToken), "CSRF token not injected into UI");
    console.log("[PASS] Dashboard serves HTML with X-Frame-Options: DENY and CSRF token");
    passed += 1;

    // 2. GET APIs return clean JSON
    for (const ep of ["/api/status", "/api/policies", "/api/skills", "/api/audit", "/api/bug-packs"]) {
      const r = await fetch(`${baseUrl}${ep}`);
      assert.equal(r.status, 200, `${ep} failed with ${r.status}`);
      await r.json();
    }
    console.log("[PASS] All 5 read API endpoints respond 200 with valid JSON");
    passed += 1;

    // 3. CSRF protection blocks POST without token and cross-site Origin
    const noCsrf = await fetch(`${baseUrl}/api/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urlOrHost: "web.whatsapp.com", action: "commit_action" }),
    });
    assert.equal(noCsrf.status, 403, "POST without CSRF must be blocked");

    const badOrigin = await fetch(`${baseUrl}/api/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Aegis-CSRF": csrfToken,
        Origin: "https://evil.example.com",
      },
      body: JSON.stringify({ urlOrHost: "web.whatsapp.com", action: "commit_action" }),
    });
    assert.equal(badOrigin.status, 403, "POST from cross-origin must be blocked");

    const validApprove = await fetch(`${baseUrl}/api/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Aegis-CSRF": csrfToken,
        Origin: baseUrl,
      },
      body: JSON.stringify({
        urlOrHost: "https://web.whatsapp.com/",
        action: "commit_action",
        target: "#dash-test-btn",
      }),
    });
    assert.equal(validApprove.status, 200);
    const issued = await validApprove.json();
    assert.ok(issued.token && issued.token.startsWith("apr_"));
    // Consume test token so approvals.json stays clean
    const consumed = consumeApprovalToken(issued.token, {
      plane: "ops",
      urlOrHost: "https://web.whatsapp.com/",
      action: "commit_action",
      target: "#dash-test-btn",
    });
    assert.equal(consumed.ok, true);
    console.log("[PASS] CSRF + Origin gate enforced on POST /api/approve and issued valid single-use token");
    passed += 1;

    // 4. Path traversal blocked on /api/bug-pack-asset
    const trav = await fetch(`${baseUrl}/api/bug-pack-asset?id=..&file=config/policies.json`);
    assert.equal(trav.status, 403, "Path traversal must be blocked");
    const travPng = await fetch(`${baseUrl}/api/bug-pack-asset?id=../../&file=test.png`);
    assert.equal(travPng.status, 403, "Parent traversal must be blocked");
    console.log("[PASS] Path traversal strictly blocked on /api/bug-pack-asset");
    passed += 1;

    // 5. Dogfooding: run our own Bug Pack audit against our own Dashboard UI!
    const selfAudit = await runBugPack(`${baseUrl}/`);
    assert.equal(selfAudit.screenshots.length, 3);
    const pack = JSON.parse(fs.readFileSync(selfAudit.jsonPath, "utf8"));
    assert.equal(pack.pageErrors.length, 0, `Dashboard pageErrors: ${pack.pageErrors.join("; ")}`);
    assert.equal(pack.consoleErrors.length, 0, `Dashboard consoleErrors: ${pack.consoleErrors.join("; ")}`);
    assert.equal(pack.failedRequests.length, 0, `Dashboard failedRequests: ${JSON.stringify(pack.failedRequests)}`);
    const overflows = pack.viewports.filter((v) => v.overflowPx > 1);
    assert.equal(overflows.length, 0, `Dashboard overflow detected: ${JSON.stringify(overflows)}`);
    assert.equal(
      selfAudit.issuesCount,
      0,
      `Dashboard Bug Pack should have 0 issues, got: ${JSON.stringify(selfAudit.issuesSummary)}`
    );

    // Copy screenshots for visual inspection when SAVE_PREVIEW_DIR is set
    if (process.env.SAVE_PREVIEW_DIR) {
      fs.mkdirSync(process.env.SAVE_PREVIEW_DIR, { recursive: true });
      for (const s of selfAudit.screenshots) {
        fs.copyFileSync(s.path, path.join(process.env.SAVE_PREVIEW_DIR, `dashboard-${s.viewport}.png`));
      }
    }
    fs.rmSync(selfAudit.outputDir, { recursive: true, force: true });
    console.log(
      "[PASS] Dogfood Bug Pack on Dashboard UI: 0 issues across all 9 categories (0 errors, 0 overflow, 0 a11y/RTL/contrast)"
    );
    passed += 1;
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  console.log(`\nALL ${passed} PHASE-4 TESTS PASSED.`);
}

main().catch((err) => {
  console.error("[FAIL]", err);
  process.exit(1);
});
