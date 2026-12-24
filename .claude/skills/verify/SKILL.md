---
name: verify
description: Check a code change in this repo end to end before committing - offline tests, then the real server on a throwaway home with every AI member offline. Use before each commit that touches code, and when asked to verify a change.
---

# Verify a change

Takes about 10 seconds. Nothing here calls a model, uses an API key, or touches the owner's room.

## Never do this while verifying

- Don't start, stop or restart the owner's room: no `./start.sh`, no plain `node server.mjs`, no `pkill`. The owner turns it on and off. If a real-room check is needed, say so and ask.
- Don't use port 8321, or read, copy or change `config.json`, `.env`, `data/` or `workspace/`.
- Don't call real APIs or CLIs, and don't run `node setup.mjs`.
- Don't skip or loosen a failing test to get a pass.

## Steps

1. **Offline tests**
   ```bash
   node scripts/run-tests.mjs
   ```
   Add `--checks` if `lib/gemini-api.mjs`, `lib/provider-api.mjs` or `lib/agents.mjs` changed, or after an upstream merge. After a failure, re-run only the failing file (`node --test test/<name>.test.mjs`) until it passes, then the whole set once.
2. **Real server, throwaway home**
   ```bash
   node scripts/smoke.mjs
   ```
   Starts `server.mjs` in a temp folder on a free port with missing CLIs, checks the main routes and the security refusals, stops it and deletes the folder.
3. **The change itself.** Steps 1 and 2 don't prove that a new behavior works.
   - Server or `lib/`: exercise the changed path, with a test if none covers it.
   - `public/`: run `node scripts/smoke.mjs --keep` in the background, open the printed address in a headless browser, use the changed control, and check for console errors in light and dark, wide and under 820px. Stop it with Ctrl+C (SIGINT) so the temp folder is removed. `world.html` needs cdn.jsdelivr.net; if that is blocked, report it as not verified.
   - UI or prompt text: `ko`, `en` and `ja` all changed.
   - A safety boundary: compare with `docs/SECURITY.md`.

If the same files already passed and nothing changed since, don't run it again.

## Report

State what ran with its counts, what you exercised in step 3, and what was not verified (real model replies, the 3D world, another OS). If a step failed, give its output.
