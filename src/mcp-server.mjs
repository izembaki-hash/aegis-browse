#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  getStatus,
  openSite,
  readSite,
  readAll,
  snapshotSite,
  takeScreenshot,
  fillDraft,
  clickElement,
  checkPolicy,
  getAuditEntries,
  runBugPack,
} from "./hub.mjs";
import { listSkills, runSkill, saveSkill } from "./replay.mjs";
import { compareScreenshots } from "./visual-diff.mjs";

const SITE_ENUM = z.enum([
  "gmail",
  "whatsapp",
  "facebook",
  "meta",
  "youtube",
  "youtube_studio",
]);

const server = new McpServer({
  name: "aegis-browse",
  version: "1.0.0",
});

function toTextResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

server.tool(
  "browser_status",
  "Check whether Ops and Dev Chrome planes are running, which social tabs are open, and whether any site needs manual login.",
  {},
  async () => toTextResult(await getStatus())
);

server.tool(
  "read_site",
  "Read unread messages, notifications, or visible dashboard text from an authenticated tab, wrapped with untrusted_web_content metadata and injection checks.",
  {
    site: SITE_ENUM,
    maxChars: z.number().int().min(200).max(12000).optional(),
    openIfClosed: z.boolean().optional(),
  },
  async ({ site, maxChars, openIfClosed }) =>
    toTextResult(await readSite(site, { maxChars, openIfClosed }))
);

server.tool(
  "snapshot_site",
  "Capture a compact semantic DOM snapshot with numbered refs ([e1], [e2]...), stripping hidden prompt-injection elements. Set delta=true to return only diffs since the last snapshot.",
  {
    site: SITE_ENUM,
    delta: z.boolean().optional(),
    maxNodes: z.number().int().min(20).max(500).optional(),
  },
  async ({ site, delta, maxNodes }) =>
    toTextResult(await snapshotSite(site, { delta, maxNodes }))
);

server.tool(
  "read_all_open_sites",
  "Summarize unread counts and visible highlights across all currently open social tabs at once.",
  {
    maxChars: z.number().int().min(200).max(6000).optional(),
  },
  async ({ maxChars }) => toTextResult(await readAll({ maxChars, openIfClosed: false }))
);

server.tool(
  "open_site",
  "Open or focus the browser tab for a configured site. External URL navigation requires policy check / human approval token.",
  {
    site: SITE_ENUM,
    url: z.string().url().optional(),
    approvalToken: z.string().optional(),
  },
  async ({ site, url, approvalToken }) =>
    toTextResult(await openSite(site, url || null, { approvalToken: approvalToken || null }))
);

server.tool(
  "screenshot_site",
  "Capture a PNG screenshot of a site tab into the local screenshots folder and return its path.",
  {
    site: SITE_ENUM,
  },
  async ({ site }) => toTextResult(await takeScreenshot(site))
);

server.tool(
  "fill_draft",
  "Fill a message or post editor field on a site tab WITHOUT sending or publishing, so the user can review first.",
  {
    site: SITE_ENUM,
    selector: z.string().min(1),
    text: z.string().min(1),
  },
  async ({ site, selector, text }) => toTextResult(await fillDraft(site, selector, text))
);

server.tool(
  "click_with_policy",
  "Click an element gated by the out-of-LLM Capability Broker. Sensitive actions require a single-use human approvalToken issued via the local human CLI (node src/cli.mjs approve ...). This server never self-issues approval tokens.",
  {
    site: SITE_ENUM,
    selector: z.string().min(1),
    approvalToken: z.string().optional(),
  },
  async ({ site, selector, approvalToken }) =>
    toTextResult(await clickElement(site, selector, { approvalToken: approvalToken || null }))
);

server.tool(
  "check_policy",
  "Evaluate the Capability Broker policy decision (allow, require_human_approval, deny) for a site or URL and action.",
  {
    target: z.string().min(1),
    action: z.string().min(1).default("read"),
    plane: z.enum(["ops", "dev"]).default("ops"),
  },
  async ({ target, action, plane }) => toTextResult(checkPolicy(target, action, plane))
);

server.tool(
  "get_audit_log",
  "Read the latest redacted entries from the append-only local browser audit log.",
  {
    limit: z.number().int().min(1).max(200).optional(),
  },
  async ({ limit }) => toTextResult(getAuditEntries(limit || 30))
);

server.tool(
  "run_bug_pack",
  "Run the isolated Dev Lab QA/Design/RTL audit on any http/https URL (console errors, page errors, redacted failed network requests, Core Web Vitals, 3-viewport screenshots, overflow, contrast, accessibility, and Arabic RTL/bidi checks). Writes bug-pack.json and REPORT.md.",
  {
    url: z.string().url(),
  },
  async ({ url }) => toTextResult(await runBugPack(url))
);

server.tool(
  "list_skills",
  "List locally saved Zero-LLM replayable browser skills.",
  {},
  async () => toTextResult(listSkills())
);

server.tool(
  "save_skill",
  "Save a deterministic, secret-redacted replayable skill JSON definition with multi-signal fallback anchors.",
  {
    skill: z.object({
      id: z.string().min(1),
      name: z.string().optional(),
      description: z.string().optional(),
      plane: z.enum(["ops", "dev"]).optional(),
      variables: z.array(z.string()).optional(),
      steps: z.array(z.record(z.string(), z.any())).min(1),
    }),
  },
  async ({ skill }) => toTextResult(saveSkill(skill))
);

server.tool(
  "run_skill",
  "Replay a saved browser skill with 0 LLM calls and automatic anchor self-healing. Still enforces Capability Broker policies and never bypasses human approval tokens in ops plane.",
  {
    id: z.string().min(1),
    vars: z.record(z.string(), z.string()).optional(),
    planeOverride: z.enum(["ops", "dev"]).optional(),
    approvalToken: z.string().optional(),
  },
  async ({ id, vars, planeOverride, approvalToken }) =>
    toTextResult(
      await runSkill(id, {
        vars: vars || {},
        planeOverride: planeOverride || null,
        approvalToken: approvalToken || null,
      })
    )
);

server.tool(
  "visual_diff",
  "Compare two PNG screenshots pixel-by-pixel using installed Chrome's canvas and produce a red-highlighted diff PNG plus exact changed-pixel percentage and bounding box.",
  {
    beforePath: z.string().min(1),
    afterPath: z.string().min(1),
    outputPath: z.string().optional(),
    threshold: z.number().int().min(1).max(100).optional(),
  },
  async ({ beforePath, afterPath, outputPath, threshold }) =>
    toTextResult(
      await compareScreenshots(beforePath, afterPath, {
        outputPath: outputPath || null,
        threshold: threshold || 24,
      })
    )
);

const transport = new StdioServerTransport();
await server.connect(transport);
