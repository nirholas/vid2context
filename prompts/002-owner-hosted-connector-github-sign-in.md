# Owner runbook: turn on the hosted connector for everyone (GitHub sign-in, KV, session secret, hosted vars), deploy, and test a connection

**How to run:** paste this whole file into a fresh Claude Code chat opened at the root of `nirholas/vid2context` (or say "run prompts/002-owner-hosted-connector-github-sign-in.md"). **Pasting this file is the owner's approval for exactly the action named in its title, and nothing else:** creating the KV namespace, setting the three hosted-mode secrets, committing the hosted vars and the KV binding to `wrangler.jsonc`, and one production deploy of `main` with them. It is self-contained, depends on no other order, and is safe to run alone, in any order and in parallel with every other order. Its path in the repo is `prompts/002-owner-hosted-connector-github-sign-in.md`.

**One thing only the owner can do, asked once:** create the GitHub OAuth app in a browser (GitHub, Settings, Developer settings, OAuth Apps, New OAuth App; homepage `https://vid2context.com`; callback `https://vid2context.com/api/v1/auth/github/callback`) and save its client id and secret to `~/.config/vid2context/github-oauth.env` (mode 600) as `GITHUB_OAUTH_CLIENT_ID=...` and `GITHUB_OAUTH_CLIENT_SECRET=...`. The order does everything else; without that file it stops before turning hosted mode on (hosted mode applies to the whole API, so it is all or nothing).

**Priority:** P2. **Area:** connector / accounts. **Written:** 2026-12-18. **Source:** `integrations/grok/README.md`, "Owner checklist", B (steps 1 to 6).

## Operating clause (binding)

- Read `AGENTS.md` (loaded by `CLAUDE.md`) first. It overrides this file where they disagree, except the push rule below, which is the owner's direct instruction.
- **Approval scope:** as in the title. It does NOT approve: the X bot, `VID2CONTEXT_READ_STT`, plan changes (`VID2CONTEXT_PLANS`), Turnstile, D1 or R2 bindings, or announcing anything.
- Finish 100% in this session. Never end with a question or a plan you did not execute. One task; bugs outside it go under "Found, not fixed".
- **Commit and push to `main` after every verified piece** (owner instruction 2026-12-18; see `prompts/README.md`). `git pull --rebase`, then `git push origin main`. Never force-push, never a branch or a PR. Identity: `nirholas` with `22895867+nirholas@users.noreply.github.com` (check before each commit); end each message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Stage explicit paths only. Re-read `wrangler.jsonc` right before editing it (another order may edit it at the same time). Never stash, reset or revert files you did not change.
- Never write the em-dash or en-dash characters. No emojis. Never print or commit a secret; pipe them into `wrangler secret put`.
- Disk: `/home` is usually full. Work in `/tmp/v2c-002`, `--cache /tmp/npm-cache`.

## Step 0: re-derive the current state

```bash
df -h /home /tmp
git clone https://github.com/nirholas/vid2context /tmp/v2c-002 2>/dev/null || git -C /tmp/v2c-002 pull --rebase
cd /tmp/v2c-002 && git log origin/main --oneline -5
grep -n -E '^\s*"?(kv_namespaces|"VID2CONTEXT_(KV|HOSTED|ANONYMOUS|MCP_PUBLIC_URL)")' wrangler.jsonc   # uncommented lines only
grep -n -E '^\s*//\s*"(VID2CONTEXT_(KV|HOSTED|ANONYMOUS|MCP_PUBLIC_URL))"|^\s*//\s*"kv_namespaces"' wrangler.jsonc   # still commented
test -f ~/.config/vid2context/github-oauth.env && stat -c '%a' ~/.config/vid2context/github-oauth.env || echo "no GitHub OAuth file yet"
curl -s -o /dev/null -w 'mcp %{http_code}\n' -X POST https://vid2context.com/mcp -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'
curl -s https://vid2context.com/.well-known/oauth-authorization-server | head -c 300; echo
curl -s -o /dev/null -w 'login %{http_code} -> %{redirect_url}\n' https://vid2context.com/api/v1/auth/github/login
```

Then find the credentials exactly as `prompts/001-owner-deploy-read-and-grok-links.md` Step 0 does (a token file under `~/.config/` that reaches the vid2context.com zone, or `npx wrangler whoami`), and with them: `npx wrangler kv namespace list` (look for the title `vid2context`) and `npx wrangler secret list` (names only).

Done already when `/api/v1/auth/github/login` redirects to `github.com/login/oauth/authorize`, the secret list holds `VID2CONTEXT_SESSION_SECRET`, `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET`, and `wrangler.jsonc` on `main` has the KV binding and the hosted vars uncommented: then run task 7 (connect test) and report.

## What is known (re-verify)

Checked 2026-12-18:

- `wrangler.jsonc` on `main` has the hosted vars commented out (`"VID2CONTEXT_HOSTED": "1"`, `"VID2CONTEXT_ANONYMOUS": "1"`, `"VID2CONTEXT_MCP_PUBLIC_URL": "https://vid2context.com"`, and `"VID2CONTEXT_KV": "KV"`), and the optional `kv_namespaces` block commented out (`{ "binding": "KV", "id": "<from wrangler kv namespace create>" }`). Its comments say to add a comma after the line before an uncommented one: the file is JSONC and must stay valid (`npx wrangler deploy --dry-run` parses it).
- The checklist's order: B1 KV (required: without it every isolate keeps its own sign-ins and tokens, so connections break), B2 GitHub OAuth app plus `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET` secrets, B3 `VID2CONTEXT_SESSION_SECRET` (`openssl rand -base64 48`, 32 or more characters), B4 the vars (`VID2CONTEXT_ANONYMOUS=1` keeps the web app and API open to visitors without sign-in, captions only for them unless Turnstile is set up), B5 deploy and connect from grok.com, B6 Grok Bot and Grok Build.
- Code: `packages/accounts/src/http.ts` serves `/api/v1/auth/github/login` and `/api/v1/auth/github/callback` (the redirect URI defaults to the request origin plus that path); `packages/accounts/src/mcp.ts` and `packages/mcp-http` serve `/mcp` and `/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`. `VID2CONTEXT_OAUTH_ALLOWED_REDIRECTS` is empty by default, which allows any https or loopback redirect (`packages/mcp-http/src/config.ts`). Free plan per account by default: 500 requests, 60 speech-to-text minutes, 100 LLM calls a day (`VID2CONTEXT_PLANS`); over the limit `/mcp` answers 429 with `Retry-After`.
- No saved Cloudflare token reached the vid2context.com account on 2026-12-18 (see order 001). KV on the Workers Free plan has daily read and write caps (`docs/deploy/cloudflare.md` lists 100,000 reads a day; Cloudflare publishes a much smaller daily write cap on Free): hosted mode keeps sessions, API keys, webhooks and caches in KV, so watch the KV metrics after turning it on.
- The other order that needs KV is `prompts/003-owner-x-reply-bot.md`; it uses the same binding name `KV` and namespace title `vid2context`, so whichever runs first creates it and the other reuses it.

## Tasks

1. **Credentials.** As order 001 task 1. No token: stop with that owner step (and the OAuth app ask, batched in one message).
2. **KV (B1), reuse first.** If `wrangler.jsonc` on `main` already binds `KV` with a real id, use it. Else if `npx wrangler kv namespace list` shows a namespace titled `vid2context`, use its id. Else `npx wrangler kv namespace create vid2context` and take the id it prints. Edit `wrangler.jsonc` minimally: uncomment the `kv_namespaces` block with that id and the `"VID2CONTEXT_KV": "KV"` var, adding the commas the file's comments call for. Validate with `npx wrangler deploy --dry-run --outdir /tmp/v2c-002-dist`. Commit `feat(deploy): bind the vid2context KV namespace so sign-ins and tokens are shared across isolates` by path and push. (A KV id is not a secret.)
3. **Session secret (B3).** If `wrangler secret list` lacks it: `openssl rand -base64 48 | npx wrangler secret put VID2CONTEXT_SESSION_SECRET`. Never echo it, never store it elsewhere.
4. **GitHub OAuth (B2).** If `~/.config/vid2context/github-oauth.env` is missing, stop here: the Worker still runs with hosted mode off, KV bound and the session secret set, which is harmless. Report the one owner ask from the top of this file. If it exists (mode 600), pipe each value without printing it:
   ```bash
   ( set -a; . ~/.config/vid2context/github-oauth.env; set +a
     printf '%s' "$GITHUB_OAUTH_CLIENT_ID" | npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
     printf '%s' "$GITHUB_OAUTH_CLIENT_SECRET" | npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET )
   ```
5. **Vars (B4).** Uncomment `"VID2CONTEXT_HOSTED": "1"`, `"VID2CONTEXT_ANONYMOUS": "1"` and `"VID2CONTEXT_MCP_PUBLIC_URL": "https://vid2context.com"` in `wrangler.jsonc` (keep `VID2CONTEXT_READ_STT` commented). Dry run again. Do not push this commit until the deploy in task 6 succeeds, so `main` never says hosted mode is on while the Worker cannot sign anyone in: build, test, deploy, then commit and push.
6. **Build, test, deploy (B5).** `npm ci --cache /tmp/npm-cache`, then `npx vitest run packages/accounts packages/mcp-http integrations/grok` (or `npm run check` when the machine allows). Record the active version (`npx wrangler deployments list | head -15`), then `npm run gen && npm run build:site && npm run build:assets -- --strict && npx wrangler deploy`. Commit the vars (`feat(deploy): turn on hosted mode so anyone can connect a Grok, ChatGPT or Claude connector with GitHub sign-in`) and push.
7. **Verify and connect test.**
   ```bash
   curl -s -o /dev/null -w 'login %{http_code} -> %{redirect_url}\n' https://vid2context.com/api/v1/auth/github/login   # 302 to github.com/login/oauth/authorize
   curl -s https://vid2context.com/.well-known/oauth-authorization-server | python3 -m json.tool | head -20
   curl -s -X POST https://vid2context.com/oauth/register -H 'content-type: application/json' -d '{"client_name":"v2c-002 check","redirect_uris":["http://127.0.0.1:8976/callback"],"token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"],"response_types":["code"]}' | head -c 300; echo
   curl -s -o /dev/null -w 'mcp unauth %{http_code}\n' -X POST https://vid2context.com/mcp -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'   # 401 with a WWW-Authenticate pointing at the metadata
   curl -s "https://vid2context.com/api/v1/transcript?url=https://youtu.be/jNQXAC9IVRw" | head -c 200; echo   # still open to anonymous visitors
   ```
   Then a real connection from an MCP client on this machine: `npx -y @modelcontextprotocol/inspector --cli https://vid2context.com/mcp --transport http --method tools/list` (or any MCP client that does OAuth). The GitHub sign-in it opens needs the owner's browser: that is an owner step inside the run, not a failure. With the owner present, finish the flow and record the tool count. Watch `npx wrangler tail --format pretty` during it; any `/oauth/*` error goes in the report with the redirect URI it names.
8. **Record it.** In `integrations/grok/README.md`, Owner checklist B: mark steps 1 to 5 done with the date and version id; leave "record Grok's callback URL" and step 6 (Grok Bot, Grok Build) open as owner steps. Commit by path, push.

## Rollback

`npx wrangler rollback <version id from task 6>` restores the Worker without hosted mode. Then revert your own vars commit with a new commit that re-comments the three hosted vars (never rewrite history), and push. Secrets and KV can stay: with hosted mode off they are unused.

## Definition of done

- [ ] `wrangler.jsonc` on `main` binds `KV` and has the three hosted vars on (`git -C /tmp/v2c-002 log origin/main --oneline -5` shows the commits), or the report says the order stopped at task 4 waiting for the OAuth file.
- [ ] `wrangler secret list` shows `VID2CONTEXT_SESSION_SECRET`, `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` (names only in the report).
- [ ] `/api/v1/auth/github/login` redirects to GitHub; `/oauth/register` registers a client; unauthenticated `/mcp` answers 401; anonymous `/api/v1/transcript` still answers.
- [ ] The connect test result is recorded (tool count, or the exact OAuth error and redirect URI).
- [ ] README checklist update pushed.

## Never blocked

| Blocker | Answer |
| --- | --- |
| No Cloudflare token for the account | Owner step, batched with the OAuth app ask. |
| No OAuth file | Do tasks 1 to 3, stop before hosted mode, report the one ask. |
| `wrangler.jsonc` invalid after uncommenting | A missing or extra comma; the dry run names the line. Fix before committing. |
| Order 003 edited `wrangler.jsonc` at the same time | `git pull --rebase`, re-read the file, keep both edits, dry run, push. |
| KV quota warnings after the deploy | Record the metrics; raising the plan is an owner decision. |
| Connect test needs a browser | Owner step inside the run; everything before it is verified by curl. |
| Push rejected | `git pull --rebase`, push again; never force. |

## Report

- Step 0 output, the KV id (not secret), secret names, deployed and rollback version ids.
- Every verification line, the connect test result.
- Commits pushed. What is live now.
- Owner steps in one list: the OAuth app (if missing), finishing the GitHub sign-in in the connect test, connecting from grok.com (New Connector, Custom, `https://vid2context.com/mcp`) and recording Grok's callback URL, Grok Bot and Grok Build (B6).
- Found, not fixed.
