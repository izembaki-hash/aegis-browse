# AegisBrowse

**[English](README.md)** · **[العربية](README.ar.md)**

A local-first AI browser runtime built on top of your already-installed Chrome, Edge, or Chromium. It combines safe daily account automation, deterministic replay without repeated LLM calls, and a developer QA/RTL/design audit toolkit behind one MCP server and CLI.

## Why AegisBrowse

Instead of forking Chromium or handing raw session cookies to an LLM, AegisBrowse puts four thin layers between AI agents and your real browser:

- **Out-of-LLM Capability Broker (`src/policy.mjs`)**: Per-origin rules (`config/policies.json`) let agents read and draft freely while blocking sensitive sites (banking, account security) and gating sends/posts/deletes behind single-use 5-minute approval tokens (`apr_...`). Token issuance is intentionally excluded from MCP.
- **Dual-Plane Isolation**: `ops` (`127.0.0.1:9242`, `browser-profile/`) holds authenticated accounts (with IPv4/IPv6 loopback auto-discovery and graceful CDP shutdown via `stop ops`); `dev` (`127.0.0.1:9223`, `dev-profile/`) stays clean for `localhost` and staging audits.
- **Persistent CDP Pool & Conservative `ui_navigate` Policy**: Reuses warm CDP connections with automatic reconnect, runs `readAll` concurrently, and allows strictly allowlisted read-only navigation (filters, scrolling, opening chat rows) while keeping unknown/send/post clicks gated behind human `apr_...` tokens.
- **WhatsApp Brief, Search & Darija Voice Transcription (`src/voice.mjs`, `scripts/transcribe-audio.py`)**: One-shot `whatsapp_brief` combines chronological text messages, parallel cached Algerian Darija voice transcripts (`gemini-3.5-flash-lite` with `503`/`429` retry/fallback when `GEMINI_API_KEY` is set, or offline `faster-whisper`), and full-res saved image paths.
- **Anti-Injection Perception & Delta Snapshots (`src/perception.mjs`)**: Produces compact ref-tagged trees (`[e1]`, `[e2]`) across shadow DOMs and same-origin iframes, strips hidden elements, flags prompt-injection patterns (English and Arabic), wraps outputs as `untrusted_web_content`, and supports `--delta` diffs.
- **Smart Human Handoff (`src/browser-env.mjs`)**: Detects 2FA, OTP, account checkpoints, and CAPTCHA screens and pauses so you complete verification manually instead of attempting bypasses.
- **Zero-LLM Skill Replay (`src/replay.mjs`)**: Runs saved JSON workflows with 0 LLM calls using fallback anchors (`selector` -> `role+name` -> `ariaLabel` -> `placeholder` -> `text`). If every anchor fails, it returns a structured `needs_llm_heal` report for just that step.
- **Dev Lab Bug Pack (`src/dev-lab.mjs`) & Visual Diff (`src/visual-diff.mjs`)**: Captures console/page errors, redacted failed/slow network requests, Web Vitals (`TTFB`, `FCP`, `LCP`, `CLS`), 3-viewport screenshots, horizontal overflow, contrast, accessibility, and native Arabic RTL/bidi checks, plus zero-dependency pixel-by-pixel PNG diffs.
- **Local Control Dashboard (`src/dashboard.mjs`)**: Bilingual (EN/AR) Light/Dark UI locked to `127.0.0.1:9330` with CSRF, `Host`/`Origin` validation, and path-traversal protection.

## Requirements

- Node.js `>= 20`
- Google Chrome, Microsoft Edge, or Chromium (override with `CHROME_PATH` if installed elsewhere)

## Quick Start

```bash
npm install
npm test
```

Print the MCP config snippet for your client (uses your actual local repo path):

```bash
node src/cli.mjs init
```

Start the browser planes and local dashboard (cross-platform on Windows, macOS, and Linux):

```bash
node src/cli.mjs start ops        # Or Start-Browser.bat on Windows
node src/cli.mjs stop ops         # Or Stop-Browser.bat (clean CDP shutdown to preserve sessions)
node src/cli.mjs start dev        # Or Start-Dev-Browser.bat on Windows
node src/cli.mjs dashboard        # Or Start-Dashboard.bat on Windows -> http://127.0.0.1:9330
```

Log in manually once inside the `ops` Chrome window (Gmail, WhatsApp Web, Facebook, Meta Business Suite, YouTube Studio). Cookies remain strictly inside `browser-profile/` on your disk.

## Common Commands

```bash
# Ops plane
node src/cli.mjs status
node src/cli.mjs summary
node src/cli.mjs read whatsapp
node src/cli.mjs whatsapp-unread
node src/cli.mjs whatsapp-brief "<name>" --scroll-up 1
node src/cli.mjs whatsapp-search "<query>"
node src/cli.mjs scroll whatsapp up 700
node src/cli.mjs snapshot gmail
node src/cli.mjs snapshot gmail --delta

# Policy broker & human approval (CLI-only, never exposed via MCP)
node src/cli.mjs policy web.whatsapp.com commit_action ops
node src/cli.mjs approve whatsapp commit_action "#send-btn"
node src/cli.mjs click whatsapp "#send-btn" --token apr_...
node src/cli.mjs audit 30

# Dev Lab & Visual Diff
node src/cli.mjs bug-pack http://localhost:3000
node src/cli.mjs visual-diff before.png after.png diff.png

# Zero-LLM skills
node src/cli.mjs skill list
node src/cli.mjs skill run dev-rtl-smoke --var url=http://localhost:3000
```

## MCP Tools (21)

`browser_status`, `whatsapp_brief`, `whatsapp_search`, `scroll_site`, `read_site`, `read_whatsapp_unread`, `read_whatsapp_chat`, `read_whatsapp_voice`, `snapshot_site`, `read_all_open_sites`, `open_site`, `screenshot_site`, `fill_draft`, `click_with_policy`, `check_policy`, `get_audit_log`, `run_bug_pack`, `list_skills`, `save_skill`, `run_skill`, `visual_diff`.

## Security & Limits

- Sensitive directories (`browser-profile/`, `dev-profile/`, `logs/`, `screenshots/`, `bug-packs/`) are git-ignored. Never commit them.
- `src/redact.mjs` strips `Bearer`, `Basic`, JWTs, `sk-`/`AIza`/`AQ.`/`ghp_`/`xox` keys, cookies, sensitive query params, and inline secret assignments across logs, voice cache, Bug Packs, and saved skills.
- Automated checks on personal accounts remain subject to each platform's terms; prefer official APIs for high-volume business messaging.
- See [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE)
