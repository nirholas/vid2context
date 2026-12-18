/**
 * Hosted accounts for the remote MCP server (@vid2context/mcp-http): anyone can
 * connect a connector (Grok, ChatGPT, Claude.ai) by signing in with GitHub, and
 * MCP tool calls count against that account's plan, like the HTTP API.
 *
 * The object returned here matches mcp-http's `HostedAccounts` interface
 * structurally, so neither package imports the other. The server wires it:
 *
 *   mcpHttpRoutes({ ..., accounts: mcpAccounts(accountsDeps) })
 */
import type { Ctx, Env, Registry } from '@vid2context/core';
import { getAccount } from './accounts.ts';
import { looksLikeApiKey, resolveApiKey } from './apikeys.ts';
import { readHostedConfig } from './config.ts';
import { type AccountsDeps, accountsKv } from './http.ts';
import { planFor } from './plans.ts';
import { readSession, SESSION_COOKIE } from './sessions.ts';
import { UsageMeter } from './usage.ts';

export interface McpAccount {
  id: string;
  login: string;
}

export type McpMeterResult =
  { ok: true; registry(inner: Registry): Registry } | { ok: false; message: string; hint: string; retryAfterSec: number };

export interface McpAccountsAdapter {
  enabled(env: Env): boolean;
  sessionAccount(req: Request, ctx: Ctx): Promise<McpAccount | null>;
  apiKeyAccount(token: string, ctx: Ctx): Promise<McpAccount | null>;
  loginUrl(returnTo: string): string;
  meter(accountId: string, ctx: Ctx, opts: { toolCall: boolean }): Promise<McpMeterResult>;
}

function cookieValue(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function mcpAccounts(deps: AccountsDeps): McpAccountsAdapter {
  const base = deps.basePath ?? '/api/v1';
  const now = deps.now ?? Date.now;

  const account = async (ctx: Ctx, id: string): Promise<McpAccount | null> => {
    const a = await getAccount(await accountsKv(deps, ctx), id);
    return a ? { id: a.id, login: a.login } : null;
  };

  return {
    /** Sign-in needs hosted mode, a session secret and a GitHub OAuth app. */
    enabled(env) {
      const c = readHostedConfig(env);
      return c.hosted && Boolean(c.sessionSecret) && Boolean(c.github);
    },

    async sessionAccount(req, ctx) {
      const c = readHostedConfig(ctx.env);
      if (!c.sessionSecret) return null;
      const kv = await accountsKv(deps, ctx);
      const session = await readSession(kv, c.sessionSecret, cookieValue(req, SESSION_COOKIE), now());
      return session ? account(ctx, session.accountId) : null;
    },

    async apiKeyAccount(token, ctx) {
      if (!looksLikeApiKey(token)) return null;
      const rec = await resolveApiKey(await accountsKv(deps, ctx), token, now());
      return rec ? account(ctx, rec.accountId) : null;
    },

    loginUrl(returnTo) {
      return `${base}/auth/github/login?return_to=${encodeURIComponent(returnTo)}`;
    },

    async meter(accountId, ctx, opts) {
      const c = readHostedConfig(ctx.env);
      const kv = await accountsKv(deps, ctx);
      const a = await getAccount(kv, accountId);
      if (!a) {
        return {
          ok: false,
          message: 'The account behind this connector no longer exists.',
          hint: 'Remove the connector and connect it again.',
          retryAfterSec: 0,
        };
      }
      const { name, plan } = planFor(a.plan, c.plans, ctx.env);
      const meter = new UsageMeter(kv, a.id, name, plan, now);
      // Only tool calls count as requests: initialize, tools/list and pings are free.
      if (opts.toolCall) {
        const hit = await meter.chargeRequest();
        if (hit) return { ok: false, message: hit.message, hint: hit.hint, retryAfterSec: hit.retryAfterSec };
      }
      return { ok: true, registry: (inner) => meter.wrapRegistry(inner) };
    },
  };
}
