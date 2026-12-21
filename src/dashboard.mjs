import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAuditLog } from "./audit.mjs";
import { runBugPack } from "./dev-lab.mjs";
import { checkPolicy, getStatus, loadConfig } from "./hub.mjs";
import { issueApprovalToken, loadPolicies } from "./policy.mjs";
import { listSkills, runSkill } from "./replay.mjs";
import { redactDeep } from "./redact.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const UI_PATH = path.join(__dirname, "dashboard-ui.html");
const BUG_PACKS_DIR = path.join(PROJECT_ROOT, "bug-packs");

function sendJson(res, status, data, { redact = true } = {}) {
  const safe = redact ? redactDeep(data) : data;
  const body = JSON.stringify(safe, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function isAllowedLocalHost(hostHeader, port) {
  if (!hostHeader) return false;
  const h = hostHeader.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === "127.0.0.1" || h === "localhost";
}

function isAllowedOrigin(originHeader, port) {
  if (!originHeader) return true; // direct curl/node local calls without browser Origin
  try {
    const u = new URL(originHeader);
    return (u.hostname === "127.0.0.1" || u.hostname === "localhost") && (!u.port || Number(u.port) === port);
  } catch {
    return false;
  }
}

function safeResolveInside(rootDir, ...segments) {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, ...segments);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return null;
  }
  return resolved;
}

function listSavedBugPacks() {
  if (!fs.existsSync(BUG_PACKS_DIR)) return [];
  const entries = fs.readdirSync(BUG_PACKS_DIR, { withFileTypes: true });
  const packs = [];
  for (const d of entries) {
    if (!d.isDirectory() || d.name === "visual-diffs") continue;
    const jsonFile = path.join(BUG_PACKS_DIR, d.name, "bug-pack.json");
    if (!fs.existsSync(jsonFile)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
      packs.push({
        id: d.name,
        url: data.url,
        title: data.title,
        timestamp: data.timestamp,
        issuesCount: Array.isArray(data.issues) ? data.issues.length : 0,
      });
    } catch {
      // skip malformed folder
    }
  }
  return packs.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
}

export function createDashboardServer({ port = 9330 } = {}) {
  const csrfToken = "csrf_" + crypto.randomBytes(24).toString("hex");
  const htmlTemplate = fs.readFileSync(UI_PATH, "utf8");

  const server = http.createServer(async (req, res) => {
    const activePort = server.address()?.port || port;
    if (!isAllowedLocalHost(req.headers.host, activePort)) {
      sendJson(res, 403, { error: "Forbidden host header (localhost only)." });
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${activePort}`);
    const pathname = reqUrl.pathname;

    if (req.method === "GET" && pathname === "/favicon.ico") {
      res.writeHead(204, { "Cache-Control": "max-age=86400" });
      res.end();
      return;
    }

    // Serve main UI with per-session CSRF token
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = htmlTemplate.replace("__CSRF_TOKEN__", csrfToken);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(html);
      return;
    }

    // Strict CSRF + Origin protection on every state-changing POST endpoint
    if (req.method === "POST") {
      const supplied = req.headers["x-aegis-csrf"];
      if (!isAllowedOrigin(req.headers.origin, activePort) || supplied !== csrfToken) {
        sendJson(res, 403, { error: "CSRF أو Origin غير مصرح به." });
        return;
      }
    }

    try {
      if (req.method === "GET" && pathname === "/api/status") {
        sendJson(res, 200, await getStatus());
        return;
      }

      if (req.method === "GET" && pathname === "/api/policies") {
        sendJson(res, 200, loadPolicies());
        return;
      }

      if (req.method === "GET" && pathname === "/api/skills") {
        sendJson(res, 200, listSkills());
        return;
      }

      if (req.method === "GET" && pathname === "/api/audit") {
        const limit = Number(reqUrl.searchParams.get("limit") || 50);
        sendJson(res, 200, readAuditLog(limit));
        return;
      }

      if (req.method === "GET" && pathname === "/api/bug-packs") {
        sendJson(res, 200, listSavedBugPacks());
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/bug-packs/")) {
        const id = decodeURIComponent(pathname.slice("/api/bug-packs/".length));
        const jsonPath = safeResolveInside(BUG_PACKS_DIR, id, "bug-pack.json");
        if (!jsonPath || !fs.existsSync(jsonPath)) {
          sendJson(res, 404, { error: "التقرير غير موجود." });
          return;
        }
        const pack = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
        pack.screenshotUrls = (pack.screenshots || []).map((s) => ({
          viewport: s.viewport,
          width: s.width,
          height: s.height,
          url: `/api/bug-pack-asset?id=${encodeURIComponent(id)}&file=${encodeURIComponent(
            path.basename(s.path)
          )}`,
        }));
        sendJson(res, 200, pack);
        return;
      }

      if (req.method === "GET" && pathname === "/api/bug-pack-asset") {
        const id = reqUrl.searchParams.get("id") || "";
        const file = reqUrl.searchParams.get("file") || "";
        const safePath = safeResolveInside(BUG_PACKS_DIR, id, file);
        if (!safePath || !safePath.endsWith(".png") || !fs.existsSync(safePath)) {
          sendJson(res, 403, { error: "مسار غير مسموح به أو غير موجود." });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        fs.createReadStream(safePath).pipe(res);
        return;
      }

      if (req.method === "POST" && pathname === "/api/policy-check") {
        const body = await readJsonBody(req);
        sendJson(res, 200, checkPolicy(body.target || "", body.action || "read", body.plane || "ops"));
        return;
      }

      if (req.method === "POST" && pathname === "/api/approve") {
        const body = await readJsonBody(req);
        const config = loadConfig();
        const urlOrHost = config.sites[body.urlOrHost]
          ? config.sites[body.urlOrHost].url
          : body.urlOrHost;
        const token = issueApprovalToken({
          plane: body.plane || "ops",
          urlOrHost,
          action: body.action || "commit_action",
          target: body.target || "",
        });
        sendJson(res, 200, token, { redact: false });
        return;
      }

      if (req.method === "POST" && pathname === "/api/bug-packs/run") {
        const body = await readJsonBody(req);
        if (!body.url) {
          sendJson(res, 400, { error: "يجب تمرير الرابط (url)." });
          return;
        }
        sendJson(res, 200, await runBugPack(body.url));
        return;
      }

      if (req.method === "POST" && pathname === "/api/skills/run") {
        const body = await readJsonBody(req);
        if (!body.id) {
          sendJson(res, 400, { error: "يجب تمرير معرّف المهارة (id)." });
          return;
        }
        sendJson(
          res,
          200,
          await runSkill(body.id, {
            vars: body.vars || {},
            planeOverride: body.planeOverride || null,
            approvalToken: body.approvalToken || null,
          })
        );
        return;
      }

      sendJson(res, 404, { error: "Endpoint not found" });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  return { server, csrfToken };
}

export function startDashboard({ port = 9330 } = {}) {
  const { server } = createDashboardServer({ port });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const url = `http://127.0.0.1:${addr.port}`;
      console.log(`[AegisBrowse Dashboard] Listening on ${url} (localhost only)`);
      resolve({ server, url, port: addr.port });
    });
  });
}

// Allow direct invocation: node src/dashboard.mjs [port]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || process.env.DASHBOARD_PORT || 9330);
  startDashboard({ port });
}
