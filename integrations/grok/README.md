# vid2context for Grok

Grok can read web pages but cannot watch a video. vid2context gives Grok users four ways to hand it a video's real transcript, from no setup at all to a full connector.

| Way | Setup for the user | Works on | What Grok gets |
|---|---|---|---|
| [1. Readable link](#1-readable-link) | none | every Grok: grok.com, apps, Grok on X, free accounts | one video's transcript, chapters and description as a page |
| [2. Custom instructions](#2-custom-instructions) | paste one paragraph once | same | the same, for every video link they share, automatically |
| [3. Connector](#3-connector-mcp) | add a URL, sign in with GitHub | grok.com connectors, Grok Bot, Grok Build | every vid2context tool: outlines, sections, search, playlists, comments, context packs |
| [4. Skill](#4-skill) | upload `SKILL.md` | Grok skills | instructions that make Grok use 3 when connected and 1 when not |

The landing page for users is [vid2context.com/grok](https://vid2context.com/grok). It builds links and has every snippet below with copy buttons.

What Grok supports was checked on 2026-12-18 against xAI's connectors page (docs.grok.com/grok/connectors) and third-party setup guides; xAI documents custom connectors (any public MCP server URL, at grok.com/connectors, New Connector, Custom) and Skills (built-in, plus custom ones by upload or conversation), but not the OAuth redirect URI Grok uses or the Skill file format. Those two are on the owner's test list below.

## 1. Readable link

```
https://vid2context.com/read?url=<video URL, URL-encoded>
https://vid2context.com/read/<video URL>
```

The user pastes it into Grok ("Read https://vid2context.com/read/https://youtu.be/dQw4w9WgXcQ and summarize it"). Grok opens it with its browsing tool and gets plain text:

- title, channel, length, date, the video URL and how the transcript was made (creator captions or automatic captions)
- a line telling the assistant to answer from the transcript and cite `[m:ss]`, and the deep-link pattern (`&t=<seconds>s` for YouTube)
- the description (first 1,500 characters) and chapters, on part 1
- the transcript, caption segments joined into lines of up to 30 seconds, each with its timestamp
- for long videos, parts of about 30,000 characters (about 7.5k tokens), each listing the links to the others

Options: `part=2` (or `part=all`), `lang=de`. Errors come back as plain text that tells Grok to report the problem instead of guessing from the title.

How it is served (code: [packages/server/src/routes/read.ts](../../packages/server/src/routes/read.ts)):

- **Captions only.** Nothing on `/read` spends speech-to-text unless the owner sets `VID2CONTEXT_READ_STT=1`; then `mode=auto` or `mode=stt` is honoured.
- **Cached.** On Workers, finished pages go into the edge cache for 6 hours; the library storage caches the context too.
- **Limited per client** like `/api` (the `RATE_LIMITER` binding, 60 per minute per key). Grok fetches pages from xAI's own addresses, so all Grok users share those addresses' budget; watch the Worker's 429s after launch and raise the binding's `limit` in wrangler.jsonc if they show up.
- `X-Robots-Tag: noindex`, so search engines do not index transcripts; it does not stop Grok from opening the page.
- `VID2CONTEXT_READ_PART_CHARS` changes the part size.

## 2. Custom instructions

See [custom-instructions.md](custom-instructions.md). One paragraph in Grok's Settings, Customize, and every video link the user shares is read first.

## 3. Connector (MCP)

For users:

1. Open [grok.com/connectors](https://grok.com/connectors), choose **New Connector**, then **Custom**.
2. Server URL: `https://vid2context.com/mcp`
3. Sign in with GitHub when the vid2context page opens, then choose **Allow**.

Grok Bot: Connect apps, Add a custom connector, same URL. Grok Build: `grok mcp add --transport http vid2context https://vid2context.com/mcp`. Clients that take a header instead of OAuth can send a personal key: `Authorization: Bearer v2c_...` (created at `/api/v1/me/keys` while signed in).

How it works (code: [packages/mcp-http](../../packages/mcp-http), [packages/accounts/src/mcp.ts](../../packages/accounts/src/mcp.ts)):

- With hosted mode on, the OAuth page at `/oauth/authorize` signs people in with GitHub instead of asking for the owner password. A visitor who is not signed in sees "Sign in with GitHub", goes through `/api/v1/auth/github/login`, and comes back to the same authorization request (`/oauth/authorize?request_id=...`). A signed-in visitor sees the app's name, where it returns to, and Allow or Deny.
- Tokens are bound to the account. Refreshes keep the account. If hosted sign-in is turned off later, account tokens stop working.
- Personal `v2c_` keys are accepted as bearer tokens.
- Tool calls count against the account's daily plan (`VID2CONTEXT_PLANS`, default free plan: 500 requests, 60 speech-to-text minutes and 100 LLM calls a day). `initialize`, `tools/list` and pings are free. Over the limit, `/mcp` answers 429 with `Retry-After` until 00:00 UTC.
- Static tokens (`VID2CONTEXT_MCP_TOKENS`) still work and are not metered, for the owner's own clients.

## 4. Skill

[skills/vid2context/SKILL.md](skills/vid2context/SKILL.md): upload it as a custom skill in Grok (or paste it into Grok's Skill Creator). It tells Grok to read every video it is given, to use the connector tools when they are there (outline first, then only the sections it needs), and to open the `/read` link when they are not. It uses the same front matter as Agent Skills (`name`, `description`); if Grok's upload asks for another format, keep the body and adapt the header.

Raw link for users: `https://raw.githubusercontent.com/nirholas/vid2context/main/integrations/grok/skills/vid2context/SKILL.md`

## Owner checklist

Nothing below has been done yet. Each step needs the owner's Cloudflare, GitHub or Grok account.

### A. Ship the readable link (ways 1, 2 and 4 without the connector)

1. Deploy: `npm run deploy` (needs `CLOUDFLARE_API_TOKEN` for the account that owns vid2context.com). This also ships the undeployed 2026-12-16 work (watch mode, cross-check).
2. Check it: `curl -s 'https://vid2context.com/read/https://youtu.be/jNQXAC9IVRw' | head` should print `# Me at the zoo`, and `https://vid2context.com/grok` should show the landing page.
3. Make sure Cloudflare lets Grok's fetcher in. In the dashboard for vid2context.com, Security, Bots: if Bot Fight Mode or Super Bot Fight Mode is on, it can challenge Grok. Add a WAF custom rule that skips bot protection for `starts_with(http.request.uri.path, "/read")`. Then ask Grok on grok.com: "Read https://vid2context.com/read/https://youtu.be/jNQXAC9IVRw and tell me the first line". If Grok says it could not open the page, look in Security, Events for the blocked request.
4. Try the custom instructions from [custom-instructions.md](custom-instructions.md) on a free Grok account and on Grok in X.

### B. Turn on the connector for everyone (way 3)

Hosted mode applies to the whole API, so do all of these together:

1. **KV namespace** (required: without it every Worker isolate keeps its own sign-ins and tokens, and connections break): `npx wrangler kv namespace create vid2context`, then uncomment the `kv_namespaces` block in [wrangler.jsonc](../../wrangler.jsonc), paste the id, and uncomment `"VID2CONTEXT_KV": "KV"` in `vars`.
2. **GitHub OAuth app** (GitHub, Settings, Developer settings, OAuth Apps, New): homepage `https://vid2context.com`, callback `https://vid2context.com/api/v1/auth/github/callback`. Then `npx wrangler secret put GITHUB_OAUTH_CLIENT_ID` and `npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET`.
3. **Session secret**: `openssl rand -base64 48 | npx wrangler secret put VID2CONTEXT_SESSION_SECRET`.
4. **Vars** in wrangler.jsonc (commented lines are there): `"VID2CONTEXT_HOSTED": "1"`, `"VID2CONTEXT_MCP_PUBLIC_URL": "https://vid2context.com"`, and `"VID2CONTEXT_ANONYMOUS": "1"` to keep the web app and API open to visitors who do not sign in (captions only for them unless Turnstile is set up: `npx wrangler secret put TURNSTILE_SECRET` and the widget on the app). Without `VID2CONTEXT_ANONYMOUS`, every API call needs sign-in.
5. Deploy, then connect from grok.com (New Connector, Custom, `https://vid2context.com/mcp`). Note what happens:
   - If Grok shows an OAuth error, check `npx wrangler tail` for the `/oauth/register` or `/oauth/authorize` request and its redirect URI. If `VID2CONTEXT_OAUTH_ALLOWED_REDIRECTS` is set, Grok's callback must be in it (it is empty by default, which allows any https redirect).
   - Record Grok's callback URL in this file, so it can be added to the allow-list and the tests.
6. Also try Grok Bot (Connect apps) and Grok Build (`grok mcp add`).

### C. Decisions only the owner can make

- **Who pays for speech-to-text and video watching.** Defaults: `/read` is captions only; connector users get the free plan's 60 speech-to-text minutes a day through the instance's own speech-to-text providers. Options: keep that, lower it in `VID2CONTEXT_PLANS`, set `VID2CONTEXT_READ_STT=1` to let `/read` transcribe too, or add a paid plan (`setAccountPlan` in packages/accounts sets a plan per account; there is no billing yet).
- **YouTube blocking.** Today the Worker reads YouTube captions fine (checked 2026-12-18). YouTube refuses many datacenter addresses when traffic grows; if `/read` starts answering `blocked`, run the server at home behind a Cloudflare Tunnel ([docs/guides/cloudflare-tunnel.md](../../docs/guides/cloudflare-tunnel.md)) and point the domain at it.
- **Announcing it.** The landing page and this guide are ready; nothing has been posted.

## Files

```
integrations/grok/
  README.md                    this guide and the owner checklist
  custom-instructions.md       the paragraph users paste into Grok
  skills/vid2context/SKILL.md  the Grok skill
  test/grok.test.ts            keeps the skill, the instructions and the server in step
```
