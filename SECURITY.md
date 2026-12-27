# Security Policy

## Threat Model & Design Principles
AegisBrowse is built around four hard invariants:
1. **Localhost-Only Control Surfaces:** Chrome CDP ports (`9242` Ops, `9223` Dev) and the Control Dashboard (`9330`) bind exclusively to `127.0.0.1` (with `[::1]` fallback discovery).
2. **Out-of-LLM Capability Broker:** Policy checks (`config/policies.json`) execute in Node.js **outside** the LLM. State-changing actions in the `ops` plane require a single-use short-lived approval token (`apr_...`) issued only by a human via the local CLI or CSRF-protected local Dashboard — never exposed as an MCP tool.
3. **Dual-Plane Isolation:** Personal/authenticated profiles (`browser-profile/`) stay separated from developer QA/sandbox profiles (`dev-profile/`).
4. **Automatic Secret Redaction:** Logs, Bug Packs, saved skills, and failed network headers pass through `src/redact.mjs` before storage or return.

## Sensitive Files (Never Commit)
- `browser-profile/`
- `dev-profile/`
- `logs/`
- `screenshots/`
- `bug-packs/`

All of these are excluded in `.gitignore`.

## Reporting a Vulnerability
Please report security issues privately to the repository maintainers before opening a public issue. Include reproduction steps and affected module (`policy`, `perception`, `redact`, `dashboard`, `replay`, or `dev-lab`).
