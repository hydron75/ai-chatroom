# Shared Agent Instructions (`hydron75/ai-chatroom`)

Shared working rules for all AI coding agents in this repository (ChatGPT Codex on Windows, Claude Code on macOS, and cloud agents). For Mac mini local deployment/operations notes, see `CLAUDE.md`.

## Runtime & Tests

- **Runtime:** Zero external npm dependencies; plain **Node.js 22+** on macOS, Windows, and Linux. Do not introduce `npm install` requirements.
- **Run offline tests (all OSes, Node 22+):**
  ```bash
  node scripts/run-tests.mjs
  ```
  This unsets `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, and `NODE_OPTIONS` in JavaScript and runs `test/*.test.mjs` with `--test-concurrency=1` (works identically in bash, zsh, PowerShell, and cmd on Node 22+). Pass `--checks` to include `checks/*.check.mjs`.
- **Smoke test:** `node scripts/smoke.mjs` starts the real server on a throwaway home and free port with every member offline (no model calls). Full pre-commit procedure: `.claude/skills/verify/SKILL.md`. Never start or restart the owner's room to test.
- **Principles:** `docs/PRODUCT.md`, `docs/DESIGN.md`, `docs/SECURITY.md` (threat model).
- Never use `env -u ... node --test test/` in scripts or docs: `env -u` fails on Windows and bare directory arguments fail on Node 22.

## Fork & Cross-Platform Rules

- **Upstream merge hygiene:** This repo forks `Moris-kr/ai-chatroom`. Keep changes to upstream files minimal, mark fork lines with `// [fork]`, and prefer placing new fork logic in dedicated files.
- **Windows / macOS split:** Keep shared code cross-platform. Use `path.join` / `path.posix` appropriately, avoid POSIX-only shell commands in shared JS, and pass `windowsHide: true` (or spread `spawnOpts`) on background `spawn`/`execFile` calls.
- **3-language parity:** When changing UI strings or prompts, update `ko`, `en`, and `ja` together (`public/i18n.js`, `lib/i18n.mjs`, `lib/prompts/{ko,en,ja}.mjs`). Enforced by `test/repo-invariants.test.mjs`.

## Security & Privacy Invariants

- **Never commit secrets or local room data:** `.env` (`DEV_BRIDGE_TOKEN`, `GEMINI_API_KEY`), `config.json`, `data/`, `workspace/`, `assets/sheets/`, and `*.log` stay gitignored and must never be printed, logged, or committed.
- **Gemini direct API (`lib/gemini-api.mjs`):** Keep `store: false` forced on every Interactions API request; never fall back from `auth: "api"` or Vertex AI to `agy` / subscription login; always scrub secrets from error details.
- **Keep existing guardrails intact:** No tools in member chat turns, Workspace CSP sandbox, `127.0.0.1` binding + `lib/local-host.mjs` DNS rebinding check, and Grok `seePhotos`/`imageEdit` off by default.
