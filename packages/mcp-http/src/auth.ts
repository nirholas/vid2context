/**
 * Bearer authentication for /mcp: a static token from VID2CONTEXT_MCP_TOKENS
 * (compared by SHA-256 in constant time) or an OAuth access token issued by
 * this server for this resource. A 401 carries `WWW-Authenticate` with
 * `resource_metadata`, which is how ChatGPT and Claude discover the
 * authorization server.
 */
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { type Ctx, type Env, type Registry, Vid2ContextError } from '@vid2context/core';
import type { McpHttpConfig } from './config.ts';
import { sha256, sha256Hex, timingSafeEqual } from './crypto.ts';
import { errorResponse } from './errors.ts';
import type { OAuthStore } from './store.ts';
import { SCOPE, sameResource, type Urls } from './urls.ts';

export interface Principal {
  /** Stable id for rate limits and session binding; never the token itself. */
  id: string;
  kind: 'static' | 'oauth' | 'api-key';
  authInfo: AuthInfo;
  /** Hosted accounts: the account this request acts for (quotas apply). */
  accountId?: string;
}

/** A signed-in hosted account, as the OAuth page shows it. */
export interface HostedAccount {
  id: string;
  login: string;
}

/**
 * Hosted accounts for a public server (implemented by @vid2context/accounts'
 * `mcpAccounts`): GitHub sign-in on the OAuth page, personal `v2c_` API keys
 * as bearer tokens, and per-account daily quotas on tool calls.
 */
export interface HostedAccounts {
  /** True when this env turns hosted sign-in on (hosted mode, session secret and GitHub app set). */
  enabled(env: Env): boolean;
  /** The account signed in on this browser request (session cookie), or null. */
  sessionAccount(req: Request, ctx: Ctx): Promise<HostedAccount | null>;
  /** The account behind a personal API key, or null when the token is not one. */
  apiKeyAccount(token: string, ctx: Ctx): Promise<HostedAccount | null>;
  /** A local path that signs the browser in and comes back to `returnTo`. */
  loginUrl(returnTo: string): string;
  /** Count one MCP request against the account (only tool calls are charged) and wrap the registry with its meters. */
  meter(
    accountId: string,
    ctx: Ctx,
    opts: { toolCall: boolean },
  ): Promise<
    { ok: true; registry(inner: Registry): Registry } | { ok: false; message: string; hint: string; retryAfterSec: number }
  >;
}

export function oauthEnabled(cfg: McpHttpConfig): boolean {
  return cfg.ownerPasswordHash !== undefined || cfg.accountsSignIn === true;
}

export function authConfigured(cfg: McpHttpConfig): boolean {
  return cfg.tokenHashes.length > 0 || oauthEnabled(cfg);
}

function challenge(cfg: McpHttpConfig, urls: Urls, error?: { code: string; description: string }): string {
  const parts = ['Bearer realm="vid2context"'];
  if (error) parts.push(`error="${error.code}"`, `error_description="${error.description.replace(/"/g, "'")}"`);
  if (oauthEnabled(cfg)) parts.push(`resource_metadata="${urls.resourceMetadata}"`, `scope="${SCOPE}"`);
  return parts.join(', ');
}

function unauthorized(cfg: McpHttpConfig, urls: Urls, message: string, hint: string, invalidToken: boolean): Response {
  return errorResponse(new Vid2ContextError('auth', message, { hint }), 401, {
    'www-authenticate': challenge(cfg, urls, invalidToken ? { code: 'invalid_token', description: message } : undefined),
  });
}

const HOW_TO =
  'Send "Authorization: Bearer <token>" with a token from VID2CONTEXT_MCP_TOKENS or a personal v2c_ API key, or connect through OAuth.';

export async function authenticate(
  req: Request,
  cfg: McpHttpConfig,
  store: OAuthStore,
  urls: Urls,
  hosted?: { accounts: HostedAccounts; ctx: Ctx },
): Promise<{ ok: true; principal: Principal } | { ok: false; response: Response }> {
  if (!authConfigured(cfg)) {
    return {
      ok: false,
      response: unauthorized(
        cfg,
        urls,
        'This MCP server has no credentials configured, so it refuses every request.',
        'Set VID2CONTEXT_MCP_TOKENS (static bearer tokens) or VID2CONTEXT_OWNER_PASSWORD_HASH (OAuth for connectors) and restart.',
        false,
      ),
    };
  }
  const header = req.headers.get('authorization') ?? '';
  const m = /^Bearer\s+([A-Za-z0-9\-._~+/]+=*)\s*$/i.exec(header);
  if (!m) {
    return { ok: false, response: unauthorized(cfg, urls, 'Missing bearer token.', HOW_TO, false) };
  }
  const token = m[1] as string;

  if (cfg.tokenHashes.length > 0) {
    const presented = await sha256(token);
    let match = false;
    // Compare against every configured hash, without stopping at the first match.
    for (const h of cfg.tokenHashes) match = timingSafeEqual(presented, h) || match;
    if (match) {
      const id = `static:${(await sha256Hex(token)).slice(0, 16)}`;
      return { ok: true, principal: { id, kind: 'static', authInfo: { token, clientId: id, scopes: [SCOPE] } } };
    }
  }

  if (cfg.accountsSignIn && hosted && token.startsWith('v2c_')) {
    const account = await hosted.accounts.apiKeyAccount(token, hosted.ctx);
    if (account) {
      const id = `account:${account.id}`;
      return {
        ok: true,
        principal: { id, kind: 'api-key', accountId: account.id, authInfo: { token, clientId: id, scopes: [SCOPE] } },
      };
    }
  }

  if (oauthEnabled(cfg)) {
    const rec = await store.verifyAccess(token);
    if (rec && sameResource(rec.resource, urls.resource) && (!rec.subject || (cfg.accountsSignIn && hosted))) {
      return {
        ok: true,
        principal: {
          id: rec.subject ? `account:${rec.subject}` : `oauth:${rec.familyId}`,
          kind: 'oauth',
          ...(rec.subject ? { accountId: rec.subject } : {}),
          authInfo: {
            token,
            clientId: rec.clientId,
            scopes: rec.scope.split(' ').filter(Boolean),
            expiresAt: Math.floor(rec.expiresAt / 1000),
            resource: new URL(rec.resource),
          },
        },
      };
    }
  }
  return {
    ok: false,
    response: unauthorized(
      cfg,
      urls,
      'The bearer token is invalid, expired or was issued for another server.',
      'Reconnect the connector to get a new token, or check the token against VID2CONTEXT_MCP_TOKENS.',
      true,
    ),
  };
}
