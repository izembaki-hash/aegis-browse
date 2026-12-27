#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDashboard } from "./dashboard.mjs";
import {
  disconnectPool,
  getStatus,
  startPlane,
  stopPlane,
  openSite,
  readSite,
  readWhatsAppUnread,
  readWhatsAppChat,
  readWhatsAppVoiceNotes,
  getWhatsAppBrief,
  searchWhatsApp,
  scrollSite,
  readAll,
  snapshotSite,
  takeScreenshot,
  fillDraft,
  clickElement,
  checkPolicy,
  getAuditEntries,
  loadConfig,
  runBugPack,
} from "./hub.mjs";
import { issueApprovalToken } from "./policy.mjs";
import { listSkills, runSkill, saveSkill } from "./replay.mjs";
import { getVoiceEngineStatus, transcribeAudioFile } from "./voice.mjs";
import { compareScreenshots } from "./visual-diff.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const [, , command, arg1, arg2, ...rest] = process.argv;

function printJson(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function getFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

function getRepeatedFlagValues(args, flag) {
  const out = {};
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag) {
      const kv = args[i + 1];
      const eq = kv.indexOf("=");
      if (eq > 0) {
        out[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
    }
  }
  return out;
}

async function main() {
  switch (command) {
    case "init": {
      const mcpEntry = path.join(PROJECT_ROOT, "src", "mcp-server.mjs");
      printJson({
        projectRoot: PROJECT_ROOT,
        mcpConfigSnippet: {
          mcpServers: {
            "aegis-browse": {
              command: "node",
              args: [mcpEntry],
            },
          },
        },
        nextSteps: [
          "aegis-browse start ops",
          "aegis-browse dashboard",
          "aegis-browse bug-pack http://localhost:3000",
        ],
      });
      break;
    }

    case "start": {
      const plane = arg1 === "dev" ? "dev" : "ops";
      printJson(await startPlane(plane));
      break;
    }

    case "stop": {
      const plane = arg1 === "dev" ? "dev" : "ops";
      printJson(await stopPlane(plane));
      break;
    }

    case "status":
      printJson(await getStatus());
      break;

    case "open": {
      if (!arg1) throw new Error("Usage: aegis-browse open <site> [url] [--token apr_...]");
      const urlArg = arg2 && !arg2.startsWith("--") ? arg2 : null;
      const approvalToken = getFlagValue([arg2, ...rest].filter(Boolean), "--token");
      printJson(await openSite(arg1, urlArg, { approvalToken }));
      break;
    }

    case "read":
      if (!arg1) throw new Error("Usage: aegis-browse read <site>");
      printJson(await readSite(arg1));
      break;

    case "whatsapp-unread":
      printJson(await readWhatsAppUnread({ maxItems: arg1 ? Number(arg1) : 30 }));
      break;

    case "whatsapp-chat":
      if (!arg1) throw new Error('Usage: aegis-browse whatsapp-chat "<name>" [limit]');
      printJson(await readWhatsAppChat(arg1, { maxMessages: arg2 ? Number(arg2) : 30 }));
      break;

    case "whatsapp-voice": {
      if (!arg1) {
        throw new Error(
          'Usage: aegis-browse whatsapp-voice "<name>" [--limit 3] [--engine auto|gemini|whisper] [--model <name>]'
        );
      }
      const flags = [arg2, ...rest].filter(Boolean);
      const maxNotes = Number(getFlagValue(flags, "--limit") || 3);
      const engine = getFlagValue(flags, "--engine") || "auto";
      const model = getFlagValue(flags, "--model") || "";
      printJson(await readWhatsAppVoiceNotes(arg1, { maxNotes, engine, model }));
      break;
    }

    case "whatsapp-brief": {
      if (!arg1) {
        throw new Error(
          'Usage: aegis-browse whatsapp-brief "<name>" [--messages 30] [--voice 6] [--images 6] [--scroll-up 0] [--engine auto|gemini|whisper]'
        );
      }
      const flags = [arg2, ...rest].filter(Boolean);
      const maxMessages = Number(getFlagValue(flags, "--messages") || 30);
      const maxVoice = Number(getFlagValue(flags, "--voice") || 6);
      const maxImages = Number(getFlagValue(flags, "--images") || 6);
      const scrollUpSteps = Number(getFlagValue(flags, "--scroll-up") || 0);
      const engine = getFlagValue(flags, "--engine") || "auto";
      const model = getFlagValue(flags, "--model") || "";
      const includeVoice = !flags.includes("--no-voice");
      const includeImages = !flags.includes("--no-images");
      printJson(
        await getWhatsAppBrief(arg1, {
          maxMessages,
          maxVoice,
          maxImages,
          scrollUpSteps,
          includeVoice,
          includeImages,
          engine,
          model,
        })
      );
      break;
    }

    case "whatsapp-search": {
      if (!arg1) throw new Error('Usage: aegis-browse whatsapp-search "<query>" [limit]');
      printJson(await searchWhatsApp(arg1, { maxResults: arg2 ? Number(arg2) : 15 }));
      break;
    }

    case "scroll": {
      if (!arg1) throw new Error("Usage: aegis-browse scroll <site> [up|down|top|bottom] [px] [auto|main|sidebar]");
      printJson(
        await scrollSite(arg1, {
          direction: arg2 || "up",
          amount: rest[0] ? Number(rest[0]) : 700,
          target: rest[1] || "auto",
        })
      );
      break;
    }

    case "transcribe-audio": {
      if (!arg1) {
        printJson(getVoiceEngineStatus());
        break;
      }
      const flags = [arg2, ...rest].filter(Boolean);
      const engine = getFlagValue(flags, "--engine") || "auto";
      const model = getFlagValue(flags, "--model") || "";
      printJson(await transcribeAudioFile(arg1, { engine, model, deleteAfter: false }));
      break;
    }

    case "snapshot": {
      if (!arg1) throw new Error("Usage: aegis-browse snapshot <site> [--delta]");
      const delta = [arg2, ...rest].includes("--delta");
      printJson(await snapshotSite(arg1, { delta }));
      break;
    }

    case "summary":
      printJson(await readAll({ openIfClosed: false }));
      break;

    case "screenshot":
      if (!arg1) throw new Error("Usage: aegis-browse screenshot <site>");
      printJson(await takeScreenshot(arg1));
      break;

    case "draft": {
      if (!arg1 || !arg2 || rest.length === 0) {
        throw new Error('Usage: aegis-browse draft <site> "<selector>" "<text>"');
      }
      printJson(await fillDraft(arg1, arg2, rest.join(" ")));
      break;
    }

    case "click": {
      if (!arg1 || !arg2) {
        throw new Error('Usage: aegis-browse click <site> "<selector>" --token apr_...');
      }
      const approvalToken = getFlagValue(rest, "--token");
      printJson(await clickElement(arg1, arg2, { approvalToken }));
      break;
    }

    case "approve": {
      if (!arg1 || !arg2) {
        throw new Error(
          'Usage: aegis-browse approve <site-or-url> <action> ["<selector>"] [--plane ops|dev]'
        );
      }
      const config = loadConfig();
      const targetUrl = config.sites[arg1] ? config.sites[arg1].url : arg1;
      const target = rest.find((a) => !a.startsWith("--")) || "";
      const plane = getFlagValue(rest, "--plane") || "ops";
      printJson(issueApprovalToken({ plane, urlOrHost: targetUrl, action: arg2, target }));
      break;
    }

    case "policy": {
      if (!arg1) {
        throw new Error("Usage: aegis-browse policy <site-or-url> [action] [ops|dev]");
      }
      printJson(checkPolicy(arg1, arg2 || "read", rest[0] || "ops"));
      break;
    }

    case "audit":
      printJson(getAuditEntries(arg1 ? Number(arg1) : 30));
      break;

    case "bug-pack":
      if (!arg1) {
        throw new Error("Usage: aegis-browse bug-pack <http://localhost:3000>");
      }
      printJson(await runBugPack(arg1));
      break;

    case "skill": {
      const sub = arg1;
      if (sub === "list") {
        printJson(listSkills());
      } else if (sub === "save") {
        if (!arg2) throw new Error("Usage: aegis-browse skill save <file.json>");
        const def = JSON.parse(fs.readFileSync(arg2, "utf8"));
        printJson(saveSkill(def));
      } else if (sub === "run") {
        if (!arg2) {
          throw new Error(
            "Usage: aegis-browse skill run <id> [--var k=v] [--plane ops|dev] [--token apr_...]"
          );
        }
        const vars = getRepeatedFlagValues(rest, "--var");
        const planeOverride = getFlagValue(rest, "--plane");
        const approvalToken = getFlagValue(rest, "--token");
        printJson(await runSkill(arg2, { vars, planeOverride, approvalToken }));
      } else {
        throw new Error("Subcommands: skill list | skill save <file.json> | skill run <id>");
      }
      break;
    }

    case "visual-diff": {
      if (!arg1 || !arg2) {
        throw new Error("Usage: aegis-browse visual-diff <before.png> <after.png> [out.png]");
      }
      const outputPath = rest[0] && !rest[0].startsWith("--") ? rest[0] : null;
      printJson(await compareScreenshots(arg1, arg2, { outputPath }));
      break;
    }

    case "dashboard": {
      const port = arg1 ? Number(arg1) : 9330;
      await startDashboard({ port });
      break;
    }

    default:
      console.log(`AegisBrowse CLI

Setup & Runtime:
  init                                    Print ready-to-paste MCP config snippet
  start [ops|dev]                         Launch isolated Chrome/Edge/Chromium plane (cross-platform)
  stop [ops|dev]                          Gracefully close plane via CDP so IndexedDB/cookies flush cleanly
  dashboard [port]                        Start local dashboard on http://127.0.0.1:9330
  status                                  Show ops/dev plane status and open tabs

Ops Plane:
  summary                                 Summarize all currently open tabs
  open <site> [url] [--token apr_...]     Open or focus a configured site tab
  read <site>                             Read unread items wrapped as untrusted web data
  whatsapp-unread [limit]                 Read all unread WhatsApp chats without marking them read
  whatsapp-chat "<name>" [limit]          Open a WhatsApp chat and read recent messages (marks read)
  whatsapp-voice "<name>" [flags]         Transcribe recent WhatsApp voice notes (Darija-tuned, cached)
  whatsapp-brief "<name>" [flags]         One-shot timeline: texts + parallel voice + full-res images
  whatsapp-search "<query>" [limit]       Search WhatsApp chats (finds older conversations)
  scroll <site> [up|down|top|bottom]      Scroll site pane safely (ui_navigate allowed)
  transcribe-audio [file] [flags]         Transcribe a local audio file (or show engine status)
  snapshot <site> [--delta]               Semantic ref-snapshot with hidden-trap filtering
  screenshot <site>                       Capture PNG screenshot of a site tab
  draft <site> <selector> <text>          Fill a draft field without sending
  click <site> <selector> --token apr_... Click gated by a single-use human approval token

Policy & Audit:
  policy <site|url> [action] [ops|dev]    Check Capability Broker decision
  approve <site|url> <action> [target]    Issue single-use approval token (human CLI only)
  audit [limit]                           Read latest redacted audit entries

Dev Lab & Zero-LLM Skills:
  bug-pack <url>                          Generate Bug Pack (Console/Network/Vitals/A11y/RTL/3 viewports)
  visual-diff <before.png> <after.png>    Pixel diff PNG and metrics
  skill list | save <file> | run <id>     Manage and replay Zero-LLM skills

Configured sites: gmail | whatsapp | facebook | meta | youtube | youtube_studio
`);
      process.exit(command ? 1 : 0);
  }
}

main()
  .catch((err) => {
    console.error(
      JSON.stringify(
        {
          ok: false,
          code: err.code || "CLI_ERROR",
          error: err.message,
          ...(err.nextAction ? { nextAction: err.nextAction } : {}),
        },
        null,
        2
      )
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectPool();
  });
