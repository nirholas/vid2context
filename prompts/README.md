# prompts/

Work orders for vid2context. Each file is one task. Paste a whole file into a fresh Claude Code chat opened at the root of this repo (or say "run prompts/<file>") and the agent runs it to the end.

## Rules every order follows

- **Independent.** No order depends on another. Each runs on its own, in any order, at any time, in parallel with any other. When an order needs something another order might also create (for example the KV namespace), its Step 0 checks `main` and the Cloudflare account for it, reuses it when it is there, and otherwise creates it under the same name and in the same place, so whichever order runs second reuses it.
- **Re-measure first.** Every order starts with Step 0, which measures what is already on `main` and live on vid2context.com. Status lines rot; the measurement wins.
- **Push after every verified piece.** The owner's instruction of 2026-12-18: an order commits and pushes to `main` as each piece passes (`git pull --rebase`, then `git push origin main`), because the workspace can be wiped at any moment. Pasting an order is the owner asking for those commits and pushes, which is what `AGENTS.md` ("Commit and push only when the owner asks") requires. Never force-push, never open a branch or a PR. Identity and commit message rules are in `AGENTS.md` (nirholas noreply only, the `Co-Authored-By` trailer).
- **Owner runbooks** (`NNN-owner-*.md`) are for steps only the owner may approve: a production deploy, turning on a public service, spending on a paid API. Pasting one is the owner's approval for exactly the action in its title, and nothing else. Steps that need a human with a browser (creating an OAuth app, an X developer account, trying something in Grok) are not orders: the runbook does everything around them and lists them in one batched ask.
- `AGENTS.md` (loaded by `CLAUDE.md`) overrides an order where they disagree, except the push rule above.

## Index

| File | What it does | Kind | Source |
| --- | --- | --- | --- |
| [001-owner-deploy-read-and-grok-links.md](001-owner-deploy-read-and-grok-links.md) | Deploy `main` to vid2context.com, verify `/read` and `/grok`, add the WAF skip rule for `/read` | owner runbook | `integrations/grok/README.md`, Owner checklist A |
| [002-owner-hosted-connector-github-sign-in.md](002-owner-hosted-connector-github-sign-in.md) | Turn on hosted mode: KV, session secret, GitHub OAuth secrets, vars, deploy, connector test | owner runbook | Owner checklist B |
| [003-owner-x-reply-bot.md](003-owner-x-reply-bot.md) | Turn on the X reply bot: secrets, KV, cron, first run (paid X API) | owner runbook | Owner checklist D |

Owner checklist C in `integrations/grok/README.md` (who pays for speech-to-text, YouTube blocking, announcing) is decisions, not orders.
