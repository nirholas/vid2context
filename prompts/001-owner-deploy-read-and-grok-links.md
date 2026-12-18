# Owner runbook: deploy `main` to vid2context.com, verify the readable links (`/read`) and the Grok page (`/grok`), and let AI fetchers through to `/read`

**How to run:** paste this whole file into a fresh Claude Code chat opened at the root of `nirholas/vid2context` (or say "run prompts/001-owner-deploy-read-and-grok-links.md"). **Pasting this file is the owner's approval for exactly the action named in its title, and nothing else:** one production deploy of `main` to the Worker `vid2context`, and one WAF custom rule on the vid2context.com zone that skips bot protection for paths starting with `/read`. It is self-contained, depends on no other order, and is safe to run alone, in any order and in parallel with every other order. Its path in the repo is `prompts/001-owner-deploy-read-and-grok-links.md`.

**Priority:** P1. **Area:** deploy / Grok integration. **Written:** 2026-12-18. **Source:** `integrations/grok/README.md`, "Owner checklist", A (steps 1 to 4).

## Operating clause (binding)

- Read `AGENTS.md` (loaded by `CLAUDE.md`) first. It overrides this file where they disagree, except the push rule below, which is the owner's direct instruction.
- **Approval scope:** `wrangler deploy` of `main` as it stands (it also ships the undeployed 2026-12-16 work: watch mode and the speech cross-check), and one WAF skip rule for `/read`. It does NOT approve: turning on hosted mode or the X bot, setting or changing secrets, changing `vars`, turning Bot Fight Mode off, or any paid API use.
- Finish 100% in this session. Never end with a question or a plan you did not execute. One task; bugs outside it go under "Found, not fixed".
- **Commit and push to `main` after every verified piece** (owner instruction 2026-12-18; see `prompts/README.md`). `git pull --rebase`, then `git push origin main`. Never force-push, never a branch or a PR. Identity: `nirholas` with `22895867+nirholas@users.noreply.github.com`; check `git config user.name` and `user.email` before each commit; end each message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Stage explicit paths only. Never stash, reset or revert files you did not change.
- Never write the em-dash or en-dash characters. No emojis.
- Secrets never go into git and are never printed. Cloudflare credentials live in mode-600 files under `~/.config/` and are sourced in a subshell.
- Disk: `/home` is usually full. Clone and install in `/tmp` with `--cache /tmp/npm-cache`.

## Step 0: re-derive the current state

```bash
df -h /home /tmp
git clone https://github.com/nirholas/vid2context /tmp/v2c-001 2>/dev/null || git -C /tmp/v2c-001 pull --rebase
cd /tmp/v2c-001 && git log origin/main --oneline -5
curl -s https://vid2context.com/api/v1/health | head -c 200; echo
curl -s -o /dev/null -w 'read %{http_code} %{content_type} -> %{redirect_url}\n' 'https://vid2context.com/read/https://youtu.be/jNQXAC9IVRw'
curl -s 'https://vid2context.com/read/https://youtu.be/jNQXAC9IVRw' | head -3
curl -s -o /dev/null -w 'grok %{http_code}\n' https://vid2context.com/grok
# Which saved token reaches the vid2context.com zone? (never print a token)
for f in ~/.config/vid2context/cloudflare.env ~/.config/*/cloudflare*.env; do [ -f "$f" ] || continue
  ( set -a; . "$f"; set +a; z=$(curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" 'https://api.cloudflare.com/client/v4/zones?name=vid2context.com' | python3 -c 'import json,sys; r=json.load(sys.stdin).get("result") or []; print(r[0]["id"]+" "+r[0]["plan"]["name"] if r else "")'); [ -n "$z" ] && echo "$f reaches the zone: $z" ); done
```

Done already when `/read/...` answers `200` with `text/plain` starting `# Me at the zoo`, `/grok` answers 200, and the WAF rule from task 5 exists: then only verify and report.

## What is known (re-verify)

Measured 2026-12-18 about 18:40 UTC:

- vid2context.com is served by Cloudflare (`/api/v1/health` reports `version` 0.2.1, `runtime` workers) from an older build: `/read/https://youtu.be/jNQXAC9IVRw` answered **307** to `/read/https%3A/youtu.be/jNQXAC9IVRw` and `/grok` answered **404**. The `/read` and `/grok` routes landed in `927af3e`; `main` is at `d8a3d10` or later.
- **No saved token reached the zone.** The tokens in `~/.config/sperax-release/cloudflare.env`, `~/.config/sperax-release/cloudflare-93da.env` and `~/.config/agent-api-kit/cloudflare-2.env` see other accounts; none lists the vid2context.com zone or a Worker named `vid2context`. The account that owns vid2context.com is a different one.
- Deploy: `npm run deploy` = `npm run gen && npm run build:site && npm run build:assets && wrangler deploy`, using `wrangler.jsonc` (Worker `vid2context`, main `packages/server/src/workers.ts`, custom domains `vid2context.com` and `www.vid2context.com`, `workers_dev` on, Workers AI binding `AI`, rate limit binding `RATE_LIMITER`). `docs/deploy/cloudflare.md` recommends `npm run build:assets -- --strict && npx wrangler deploy` for production, and documents the token: "Edit Cloudflare Workers" template, plus `CLOUDFLARE_ACCOUNT_ID` when it sees several accounts. Verify commands: `docs/deploy/cloudflare.md` "Verify a deploy".
- `/read` (code `packages/server/src/routes/read.ts`): captions only unless `VID2CONTEXT_READ_STT=1`; edge-cached 6 hours; rate limited by `RATE_LIMITER` (60 per minute per key or IP; Grok fetches from xAI's addresses, so all Grok users share them); `X-Robots-Tag: noindex`.
- WAF: the checklist (A3) asks for a custom rule that skips bot protection for `starts_with(http.request.uri.path, "/read")`. Through the API that is a rule in the zone's `http_request_firewall_custom` phase entrypoint ruleset with `action: "skip"`. Cloudflare's documentation says Super Bot Fight Mode (Pro plans and up) can be skipped by a custom rule (`action_parameters.phases: ["http_request_sbfm"]`), but the free plan's Bot Fight Mode cannot be skipped by any rule; it can only be turned off. Reading the zone's bot settings (`GET /zones/{zone_id}/bot_management`) tells which applies.
- A4 (trying the custom instructions on a free Grok account and on Grok in X) and the final A3 check ("ask Grok on grok.com to read the link") need a human with a Grok account: owner steps, listed in the report.

## Tasks

1. **Credentials.** Use the first token file Step 0 found that reaches the zone. If none did, check `npx wrangler whoami` (an existing OAuth login under `~/.wrangler` or `~/.config/.wrangler` counts). If nothing reaches the account, stop: the owner step is "save a token for the vid2context.com account to `~/.config/vid2context/cloudflare.env` (mode 600) with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`; template Edit Cloudflare Workers, plus Zone: WAF Edit and Zone: Read on vid2context.com for the rule". Record everything else measured, push nothing broken, report.
2. **Build and test.** `cd /tmp/v2c-001 && npm ci --cache /tmp/npm-cache` (or `npm install` if `ci` fails on the lockfile), then `npm run check` (typecheck, lint, tests on recorded fixtures). If the full suite is too slow or the machine is loaded, run at least `npx vitest run integrations/grok packages/server` and say so. A failure in code you did not touch that also fails on the previous commit is "Found, not fixed"; a failure in `/read`, `/grok` or the Worker entry stops the deploy.
3. **Dry run, then deploy.** In a subshell with the token sourced: `npm run gen && npm run build:site && npm run build:assets -- --strict && npx wrangler deploy --dry-run --outdir /tmp/v2c-001-dist` (bindings must be `AI`, `RATE_LIMITER`, `ASSETS` and the vars in `wrangler.jsonc`; note any secret names `wrangler secret list` shows, names only). Record the active version first for rollback: `npx wrangler deployments list | head -15`. Then `npx wrangler deploy`.
4. **Verify the deploy.**
   ```bash
   curl -s https://vid2context.com/api/v1/health | head -c 200; echo
   curl -s -D - 'https://vid2context.com/read/https://youtu.be/jNQXAC9IVRw' -o /tmp/read-001.txt | grep -i -E '^(HTTP|content-type|x-robots-tag)'; head -3 /tmp/read-001.txt   # 200, text/plain, noindex, "# Me at the zoo"
   curl -s 'https://vid2context.com/read?url=https%3A%2F%2Fyoutu.be%2FjNQXAC9IVRw&part=all' | head -5
   curl -s -o /dev/null -w 'grok %{http_code}\n' https://vid2context.com/grok
   curl -s "https://vid2context.com/api/v1/transcript?url=https://youtu.be/jNQXAC9IVRw&timestamps=1" | head -c 300; echo
   curl -s 'https://vid2context.com/read/https://youtu.be/does-not-exist-00' | head -3   # a plain-text error telling the assistant not to guess
   ```
   Also fetch `/read` with an AI fetcher's user agent to see what bot protection does to it: `curl -s -o /dev/null -w '%{http_code}\n' -A 'Mozilla/5.0 (compatible; GrokBot/1.0; +https://x.ai)' 'https://vid2context.com/read/https://youtu.be/jNQXAC9IVRw'` (a 403 or a challenge page means bot protection is in the way). Watch `npx wrangler tail --format pretty` for a minute during these calls: no exceptions.
5. **WAF skip rule for `/read`.** With the zone id from Step 0:
   ```bash
   Z=<zone id>; H="Authorization: Bearer $CLOUDFLARE_API_TOKEN"
   curl -s -H "$H" https://api.cloudflare.com/client/v4/zones/$Z/bot_management | python3 -m json.tool | grep -E '"(fight_mode|sbfm_[a-z_]+|enable_js)"'
   curl -s -H "$H" https://api.cloudflare.com/client/v4/zones/$Z/rulesets/phases/http_request_firewall_custom/entrypoint | python3 -m json.tool | head -40
   ```
   - If a rule with the expression `starts_with(http.request.uri.path, "/read")` and action `skip` already exists, do nothing.
   - If Super Bot Fight Mode settings are on (Pro or higher), add the rule: when the entrypoint exists, `POST /zones/$Z/rulesets/<entrypoint id>/rules`; when it does not (404), `PUT /zones/$Z/rulesets/phases/http_request_firewall_custom/entrypoint` with `{"rules":[...]}`. The rule: `{"description":"Let AI assistants read /read links","expression":"starts_with(http.request.uri.path, \"/read\")","action":"skip","action_parameters":{"phases":["http_request_sbfm"],"products":["bic","securityLevel","uaBlock"]},"logging":{"enabled":true}}`. Keep every existing rule as it is and add yours last.
   - If only the free plan's Bot Fight Mode is on (`fight_mode: true`), a rule cannot skip it: add no rule, and list the owner's one-line decision: "Bot Fight Mode is on and cannot be skipped for `/read`; turn it off in Security, Bots, if Grok cannot open the links." If neither is on, add no rule and say nothing is in the way.
   - If the token lacks WAF permission (403), the owner step is one line: "In the dashboard for vid2context.com, Security, WAF, Custom rules, create a rule: field URI Path, starts with `/read`, action Skip, skip Super Bot Fight Mode and the Browser Integrity Check."
   Then repeat the AI-user-agent fetch from task 4.
6. **Record it.** In `integrations/grok/README.md`, under Owner checklist A, mark steps 1, 2 and 3 done with the date, the deployed version id and what the bot check found (keep step 4 and the Grok check open as owner steps). Add a `CHANGELOG.md` line under `[Unreleased]` only if the repo's changelog records deploys (it records features: skip it otherwise). Commit by path, push.

## Rollback

`npx wrangler rollback <version id recorded in task 3>` restores the previous Worker in seconds. A WAF rule you added is removed with `DELETE /zones/$Z/rulesets/<ruleset id>/rules/<rule id>`.

## Definition of done

- [ ] `npx wrangler deployments list` shows a version deployed today as active.
- [ ] `/read/https://youtu.be/jNQXAC9IVRw` answers 200, `text/plain`, `X-Robots-Tag: noindex`, first line `# Me at the zoo`; `/grok` answers 200; `/api/v1/health` 200.
- [ ] The bot settings and the WAF result are recorded: the rule exists (with its id), or the reason none was added and the owner's one line.
- [ ] The README checklist update is pushed: `git log origin/main --oneline -3`.

## Never blocked

| Blocker | Answer |
| --- | --- |
| No token reaches the zone | Owner step (task 1). Everything measured goes in the report. |
| `npm ci` fails on `/home` space | Everything is in `/tmp/v2c-001` with `--cache /tmp/npm-cache`. |
| `build:assets --strict` fails on one app | Read why; if the app is broken on `main` before your run too, deploy with the non-strict build and record the missing app under "Found, not fixed". |
| `/read` answers 429 during checks | That is the shared `RATE_LIMITER` (60 per minute); wait a minute. |
| YouTube answers `blocked` from the Worker | Record it; that is checklist C (an owner decision), not this order. |
| Push rejected | `git pull --rebase`, push again; never force. |

## Report

- Step 0 output, test output, the deployed and rollback version ids.
- Every verification line with its result, the bot settings, the WAF rule id or the reason.
- Commits pushed. What is live now.
- Owner steps in one list: a token if one was missing; the Grok check on grok.com ("Read https://vid2context.com/read/https://youtu.be/jNQXAC9IVRw and tell me the first line"); checklist A4 (custom instructions on a free Grok account and on Grok in X); turning Bot Fight Mode off if it is the blocker.
- Found, not fixed.
