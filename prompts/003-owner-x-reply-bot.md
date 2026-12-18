# Owner runbook: turn on the X reply bot (secrets, KV, two-minute cron, first run) once the owner has supplied the bot's X API keys

**How to run:** paste this whole file into a fresh Claude Code chat opened at the root of `nirholas/vid2context` (or say "run prompts/003-owner-x-reply-bot.md"). **Pasting this file is the owner's approval for exactly the action named in its title, and nothing else:** setting the `X_BOT_*` secrets on the Worker, binding KV, turning on the `*/2 * * * *` cron with a low daily reply cap, one production deploy of `main` with them, and the bot then reading mentions and posting replies on X as the bot account. It is self-contained, depends on no other order, and is safe to run alone, in any order and in parallel with every other order. Its path in the repo is `prompts/003-owner-x-reply-bot.md`.

**Cost warning, read before pasting.** X's API is paid, per use or by tier. Reading mentions and posting replies both cost money. The cron polls `GET /2/users/:id/mentions` every 2 minutes (720 reads a day even when nobody mentions the bot) and posts one reply per qualifying mention, up to `X_BOT_DAILY_MAX` a day. Check the current prices at developer.x.com before pasting. This order sets `X_BOT_DAILY_MAX` to 20 to start.

**What the owner supplies first (not an order: it needs a human with an X account and a browser):** the bot's X account (for example `@vid2context`); at developer.x.com a project and app with Read and write permissions; its consumer key and secret, and the bot account's access token and secret; the account's numeric user id. Save them to `~/.config/vid2context/x-bot.env` (mode 600) as `X_BOT_CONSUMER_KEY`, `X_BOT_CONSUMER_SECRET`, `X_BOT_ACCESS_TOKEN`, `X_BOT_ACCESS_SECRET`, `X_BOT_USER_ID`. Without that file this order stops after Step 0.

**Priority:** P3 (optional in the checklist). **Area:** bots / distribution. **Written:** 2026-12-18. **Source:** `integrations/grok/README.md`, "Owner checklist", D (steps 1 to 6).

## Operating clause (binding)

- Read `AGENTS.md` (loaded by `CLAUDE.md`) first. It overrides this file where they disagree, except the push rule below, which is the owner's direct instruction.
- **Approval scope:** as in the title. It does NOT approve: `X_BOT_TAG_GROK=1` (asking @grok in replies; X's automation rules need the owner's read first), `X_BOT_MODE=auto` or `VID2CONTEXT_READ_STT=1` (speech-to-text spend), raising `X_BOT_DAILY_MAX` above 20, posting from any account other than the bot, hosted mode, or any other secret.
- The agent never posts to X by hand. The bot posts its own replies; the test mention in task 7 comes from the owner's account.
- Finish 100% in this session. Never end with a question or a plan you did not execute. One task; bugs outside it go under "Found, not fixed".
- **Commit and push to `main` after every verified piece** (owner instruction 2026-12-18; see `prompts/README.md`). `git pull --rebase`, then `git push origin main`. Never force-push, never a branch or a PR. Identity: `nirholas` with `22895867+nirholas@users.noreply.github.com` (check before each commit); end each message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Stage explicit paths only. Re-read `wrangler.jsonc` right before editing it (order 002 may edit it at the same time).
- Never write the em-dash or en-dash characters. No emojis. Never print or commit a key; pipe them into `wrangler secret put`.
- Fixtures: X responses contain usernames, ids and post text of real people. Before committing a recorded fixture, replace every handle, display name, id and post text that is not the bot's or the owner's own test post with clearly synthetic values, and document the file in `packages/bots/test/fixtures/README.md` (AGENTS.md: remove anything personal).
- Disk: `/home` is usually full. Work in `/tmp/v2c-003`, `--cache /tmp/npm-cache`.

## Step 0: re-derive the current state

```bash
df -h /home /tmp
git clone https://github.com/nirholas/vid2context /tmp/v2c-003 2>/dev/null || git -C /tmp/v2c-003 pull --rebase
cd /tmp/v2c-003 && git log origin/main --oneline -5
test -f ~/.config/vid2context/x-bot.env && { stat -c '%a' ~/.config/vid2context/x-bot.env; grep -o -E '^X_BOT_[A-Z_]+' ~/.config/vid2context/x-bot.env; } || echo "NO X BOT KEYS: stop after Step 0"
grep -n -E '"triggers"|"kv_namespaces"|"VID2CONTEXT_KV"|"X_BOT_' wrangler.jsonc
curl -s -o /dev/null -w 'poll %{http_code}\n' -X POST https://vid2context.com/api/v1/bots/x/poll   # 404 = bot not configured, 401 = configured
```

Then the credentials and the account state exactly as `prompts/002-owner-hosted-connector-github-sign-in.md` Step 0 describes (token, `npx wrangler kv namespace list`, `npx wrangler secret list`, names only).

- No `x-bot.env`: append nothing, change nothing, report the owner's one ask (the block above) with the cost warning, and stop.
- Already on when `wrangler secret list` holds all six `X_BOT_*` secrets, `wrangler.jsonc` on `main` has the cron uncommented, and `POST /api/v1/bots/x/poll` without a token answers 401: then only run task 6's check and report.

## What is known (re-verify)

Checked 2026-12-18:

- Code: `packages/bots/src/x.ts` (the bot), `packages/bots/src/http.ts` (`POST /bots/x/poll`, mounted under `/api/v1`, Bearer `X_BOT_POLL_SECRET`; answers 404 when the bot is not configured, 401 on a wrong secret, and `{ checked, replied, skipped, errors }` otherwise), `packages/server/src/workers.ts` (`scheduled` handler posts to `https://vid2context.com/api/v1/bots/x/poll` with the poll secret). It finds the video in the mention, or in the post it replies to or quotes, checks vid2context can read it, and replies with a `/read` link; a mention without a video gets a one-line how-to.
- Env (`.env.example` lines for `X_BOT_*`): `X_BOT_CONSUMER_KEY`, `X_BOT_CONSUMER_SECRET`, `X_BOT_ACCESS_TOKEN`, `X_BOT_ACCESS_SECRET`, `X_BOT_USER_ID`, `X_BOT_POLL_SECRET` (secrets); `X_BOT_READ_ORIGIN` (default `https://vid2context.com`), `X_BOT_MODE` (default `captions`), `X_BOT_DAILY_MAX` (default 200, read in `x.ts` with a range of 0 to 100,000), `X_BOT_PER_POLL` (default 10), `X_BOT_TAG_GROK` (default 0).
- The cursor and the daily count live in KV. Without a KV binding the bot keeps its cursor in memory per isolate and logs a warning, so isolates re-read mentions (`http.ts`). The KV binding is `KV` with namespace title `vid2context`, shared with order 002: whichever runs first creates it, the other reuses it.
- `wrangler.jsonc` has the cron commented: `// "triggers": { "crons": ["*/2 * * * *"] }`, after the `ratelimits` entry (add a comma after the line before it).
- The first run only records the newest mention, so old mentions are never answered.
- `packages/bots/test/x.test.ts` uses X answers written from X's documented shapes, not recordings; the checklist asks for real responses to be recorded once the bot runs.

## Tasks

1. **Credentials.** As order 002 task 1. No Cloudflare token: owner step, batched with anything else, stop.
2. **KV (reuse first).** Exactly order 002 task 2: use the `KV` binding on `main` if it has a real id; else the namespace titled `vid2context` from `wrangler kv namespace list`; else `npx wrangler kv namespace create vid2context`. Uncomment the `kv_namespaces` block and `"VID2CONTEXT_KV": "KV"` with valid commas, dry run (`npx wrangler deploy --dry-run --outdir /tmp/v2c-003-dist`), commit by path, push.
3. **Secrets.** Pipe each value from the file, never printing it, and generate the poll secret:
   ```bash
   ( set -a; . ~/.config/vid2context/x-bot.env; set +a
     for k in X_BOT_CONSUMER_KEY X_BOT_CONSUMER_SECRET X_BOT_ACCESS_TOKEN X_BOT_ACCESS_SECRET X_BOT_USER_ID; do printf '%s' "${!k}" | npx wrangler secret put "$k"; done )
   P=$(openssl rand -hex 32); printf '%s' "$P" | npx wrangler secret put X_BOT_POLL_SECRET
   umask 077; grep -v '^X_BOT_POLL_SECRET=' ~/.config/vid2context/x-bot.env > /tmp/x-bot.env.new && echo "X_BOT_POLL_SECRET=$P" >> /tmp/x-bot.env.new && mv /tmp/x-bot.env.new ~/.config/vid2context/x-bot.env && chmod 600 ~/.config/vid2context/x-bot.env; unset P
   ```
   (The poll secret is kept in the owner's file so task 6 and any manual poll can authenticate.)
4. **Cap and cron.** In `wrangler.jsonc` `vars`, add `"X_BOT_DAILY_MAX": "20"` (and nothing else of the bot's options), and uncomment the `triggers` line. Dry run again. As in order 002, do not push this commit until the deploy in task 5 works.
5. **Test, deploy.** `npm ci --cache /tmp/npm-cache`, then `npx vitest run packages/bots packages/server` (or `npm run check`). Record the active version (`npx wrangler deployments list | head -15`), then `npm run gen && npm run build:site && npm run build:assets -- --strict && npx wrangler deploy`. Commit the cron and cap (`feat(bots): turn on the X reply bot every 2 minutes, at most 20 replies a day to start`) and push.
6. **First run and checks.**
   ```bash
   curl -s -o /dev/null -w 'no token %{http_code}\n' -X POST https://vid2context.com/api/v1/bots/x/poll        # 401
   ( . ~/.config/vid2context/x-bot.env; curl -s -X POST https://vid2context.com/api/v1/bots/x/poll -H "Authorization: Bearer $X_BOT_POLL_SECRET" ); echo   # {checked, replied:0, skipped, errors:0}: records the newest mention only
   ```
   Then `npx wrangler tail --format pretty` across two cron runs (about 5 minutes): each `scheduled` event calls the poll without errors, and `replied` stays 0 until someone mentions the bot. A 401 or 403 from X in the log means the keys or the app's Read and write permission are wrong: an owner step (regenerate the access token after setting the permission).
7. **One real reply.** The owner mentions the bot from their own account under a post with a YouTube link (owner step inside the run; ask once and wait up to 30 minutes, checking the tail). The next poll must reply with `"<title>" (<length>): the full transcript with timestamps ...` and a `https://vid2context.com/read?url=...` link that opens (`curl -s <link> | head -3`). Record the poll output and the reply's URL.
8. **Record the real X responses.** With the owner's test mention, capture the mentions response and the create-post response the bot saw (from the tail or by replaying the two calls the bot makes with the same credentials, read-only for mentions), strip personal data as the operating clause says, save them under `packages/bots/test/fixtures/` (for example `x-mentions.json`, `x-create-post.json`), document them in `packages/bots/test/fixtures/README.md`, and point `packages/bots/test/x.test.ts` at them where it now uses written shapes. Tests must pass. Commit by path, push.
9. **Record it.** In `integrations/grok/README.md`, Owner checklist D: mark steps 2 to 5 done with the date and version id, note `X_BOT_DAILY_MAX=20`, leave step 6 options as owner decisions. Commit by path, push.

## Rollback

Fast stop without a deploy: `npx wrangler secret delete X_BOT_POLL_SECRET` makes the bot unconfigured (the poll answers 404 and the cron does nothing), which also stops all X API spend. Full: `npx wrangler rollback <version id from task 5>`, then a new commit re-commenting the `triggers` line, pushed.

## Definition of done

- [ ] Step 0 found `x-bot.env`, or the order stopped there and the report carries the owner's ask with the cost warning.
- [ ] `wrangler secret list` shows the six `X_BOT_*` names; `wrangler.jsonc` on `main` has `KV`, the cron and `X_BOT_DAILY_MAX` `20`.
- [ ] The unauthenticated poll answers 401; the authenticated first poll's JSON is recorded with `errors: 0`.
- [ ] One real reply posted by the bot to the owner's test mention, its URL recorded, the `/read` link in it answering 200; or the exact X error recorded.
- [ ] Redacted fixtures committed with `packages/bots` tests passing; README checklist update pushed: `git log origin/main --oneline -5`.

## Never blocked

| Blocker | Answer |
| --- | --- |
| No `x-bot.env` | Stop after Step 0 with the owner's ask and the cost warning. |
| No Cloudflare token for the account | Owner step, batched. |
| X answers 401/403 | Keys or permission wrong: owner regenerates the access token after setting Read and write. Turn the bot off with the fast stop until then. |
| X answers 429 or a billing error | Fast stop (delete the poll secret), record the response: a plan or billing decision for the owner. |
| Order 002 edited `wrangler.jsonc` at the same time | `git pull --rebase`, re-read, keep both edits, dry run, push. |
| Owner does not mention the bot within 30 minutes | Leave the bot on, record everything else, list the test mention as the one owner step left. |
| Push rejected | `git pull --rebase`, push again; never force. |

## Report

- Step 0 output (key names only), the KV id, deployed and rollback version ids.
- The poll outputs, the tail summary, the reply URL.
- Commits pushed. What is live now and what it costs per day at the current settings (polls per day, replies capped at 20).
- Owner steps in one list (keys if missing, the test mention, `X_BOT_TAG_GROK` and `X_BOT_MODE` decisions).
- Found, not fixed.
