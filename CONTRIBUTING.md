# Contributing

Contributions are welcome! Whether you are adding site presets, Zero-LLM skills, RTL/accessibility checks, or security improvements:

## Local Setup
```bash
npm install
npm test
```

## Guidelines
1. **Never commit browser profiles, logs, screenshots, or secrets.**
2. **Keep MCP tools least-privilege:** Never expose approval-token issuance as an MCP tool.
3. **Every new feature must preserve `redactDeep` sanitization** for outputs returned to LLMs or written to disk.
4. **Add tests** under `tests/` and verify `npm test` passes before submitting a pull request.
5. **Preserve dual-plane separation** between `ops` (authenticated accounts) and `dev` (`localhost`/staging sandbox).

## Good First Contributions
- Additional site presets in `config/sites.json` and `config/policies.json`
- Reusable read-only skills in `skills/` (zero secrets!)
- Additional Arabic/RTL and WCAG checks in `src/dev-lab.mjs`
- Optional MV3 companion extension adapter for attaching to already-open tabs
