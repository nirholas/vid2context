/**
 * Hosted accounts: anyone connects a connector by signing in (GitHub, through
 * the accounts adapter), personal v2c_ keys work as bearer tokens, and tool
 * calls are metered per account. The adapter here is a fake with the same
 * shape as @vid2context/accounts' mcpAccounts; packages/server tests the real one.
 */
import type { Registry } from '@vid2context/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostedAccounts } from '../src/auth.ts';
import { base64url, randomToken, sha256 } from '../src/crypto.ts';
import { connectClient, type Running, readConsent, start, textOf, ZOO } from './helpers.ts';

let running: Running | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

const REDIRECT = 'https://grok.com/connectors/oauth/callback';
const KEY = `v2c_${'k'.repeat(43)}`;

interface Fake extends HostedAccounts {
  metered: { accountId: string; toolCall: boolean }[];
  refuse: boolean;
  on: boolean;
}

function fakeAccounts(): Fake {
  const fake: Fake = {
    metered: [],
    refuse: false,
    on: true,
    enabled: () => fake.on,
    sessionAccount: async (req) =>
      (req.headers.get('cookie') ?? '').includes('session=alice') ? { id: 'acc_alice', login: 'alice' } : null,
    apiKeyAccount: async (token) => (token === KEY ? { id: 'acc_bob', login: 'bob' } : null),
    loginUrl: (returnTo) => `/api/v1/auth/github/login?return_to=${encodeURIComponent(returnTo)}`,
    meter: async (accountId, _ctx, opts) => {
      fake.metered.push({ accountId, toolCall: opts.toolCall });
      if (fake.refuse && opts.toolCall) {
        return {
          ok: false,
          message: 'This request would exceed the daily request limit.',
          hint: 'Resets at 00:00 UTC.',
          retryAfterSec: 42,
        };
      }
      return { ok: true, registry: (inner: Registry) => inner };
    },
  };
  return fake;
}

async function hostedServer(fake: Fake) {
  running = await start({}, { mode: 'stateless', accounts: fake });
  return running;
}

async function pkce() {
  const verifier = randomToken(48);
  return { verifier, challenge: base64url(await sha256(verifier)) };
}

async function register(r: Running): Promise<string> {
  const res = await fetch(`${r.origin}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Grok', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeUrl(r: Running, clientId: string, challenge: string): string {
  const u = new URL(`${r.origin}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 's1',
    scope: 'mcp',
    resource: r.url,
  }))
    u.searchParams.set(k, v);
  return u.toString();
}

describe('hosted accounts on the remote MCP server', () => {
  it('turns OAuth on without an owner password and advertises it', async () => {
    const r = await hostedServer(fakeAccounts());
    const meta = await fetch(`${r.origin}/.well-known/oauth-authorization-server`);
    expect(meta.status).toBe(200);
    const unauth = await fetch(r.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('sends a visitor to sign in, then asks the signed-in account to approve, and meters its tool calls', async () => {
    const fake = fakeAccounts();
    const r = await hostedServer(fake);
    const clientId = await register(r);
    const { verifier, challenge } = await pkce();

    // Not signed in: a sign-in page whose link returns to the stored request.
    const first = await fetch(authorizeUrl(r, clientId, challenge));
    expect(first.status).toBe(200);
    const html = await first.text();
    expect(html).toContain('Sign in with GitHub');
    expect(html).not.toContain('Owner password');
    const login = /href="([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, '&') ?? '';
    const returnTo = new URL(login, r.origin).searchParams.get('return_to') ?? '';
    expect(returnTo).toMatch(/^\/oauth\/authorize\?request_id=/);

    // Back from sign-in with a session: the consent page names the account and has no password field.
    const back = await fetch(`${r.origin}${returnTo}`, { headers: { cookie: 'session=alice' } });
    expect(back.status).toBe(200);
    const form = await readConsent(back);
    expect(form.html).toContain('@alice');
    expect(form.html).not.toContain('type="password"');

    // Approving without the session is refused back to the sign-in page.
    const post = (cookie: string) =>
      fetch(`${r.origin}/oauth/authorize`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie, origin: r.origin },
        body: new URLSearchParams({ request_id: form.requestId, csrf: form.csrf, decision: 'approve' }).toString(),
      });
    const noSession = await post(form.cookie);
    expect(noSession.status).toBe(200);
    expect(await noSession.text()).toContain('Sign in with GitHub');

    const consentAgain = await readConsent(await fetch(`${r.origin}${returnTo}`, { headers: { cookie: 'session=alice' } }));
    const done = await fetch(`${r.origin}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `${consentAgain.cookie}; session=alice`,
        origin: r.origin,
      },
      body: new URLSearchParams({ request_id: consentAgain.requestId, csrf: consentAgain.csrf, decision: 'approve' }).toString(),
    });
    expect(done.status).toBe(302);
    const loc = new URL(done.headers.get('location') as string);
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    const code = loc.searchParams.get('code') as string;

    const tok = await fetch(`${r.origin}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
      }).toString(),
    });
    expect(tok.status).toBe(200);
    const tokens = (await tok.json()) as { access_token: string; refresh_token: string };

    const { client } = await connectClient(r.url, { authorization: `Bearer ${tokens.access_token}` });
    const meta = await client.callTool({ name: 'get_metadata', arguments: { url: ZOO } });
    expect(JSON.parse(textOf(meta)).title).toBe('Me at the zoo');
    await client.close();
    expect(fake.metered.filter((m) => m.toolCall)).toEqual([{ accountId: 'acc_alice', toolCall: true }]);
    expect(fake.metered.every((m) => m.accountId === 'acc_alice')).toBe(true);

    // A refreshed token still acts for the same account.
    const refreshed = await fetch(`${r.origin}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      }).toString(),
    });
    const t2 = (await refreshed.json()) as { access_token: string };
    const { client: c2 } = await connectClient(r.url, { authorization: `Bearer ${t2.access_token}` });
    await c2.callTool({ name: 'get_metadata', arguments: { url: ZOO } });
    await c2.close();
    expect(fake.metered.filter((m) => m.toolCall).at(-1)).toEqual({ accountId: 'acc_alice', toolCall: true });

    // Account tokens stop working when hosted sign-in is turned off.
    fake.on = false;
    const off = await fetch(r.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${t2.access_token}` },
      body: '{}',
    });
    expect(off.status).toBe(401);
  });

  it('accepts a personal v2c_ API key as a bearer token and refuses an unknown one', async () => {
    const fake = fakeAccounts();
    const r = await hostedServer(fake);
    const { client } = await connectClient(r.url, { authorization: `Bearer ${KEY}` });
    expect((await client.listTools()).tools.length).toBeGreaterThan(1);
    await client.close();
    expect(fake.metered.length).toBeGreaterThan(0);
    expect(fake.metered.every((m) => m.accountId === 'acc_bob' && !m.toolCall)).toBe(true);
    const bad = await fetch(r.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer v2c_${'x'.repeat(43)}` },
      body: '{}',
    });
    expect(bad.status).toBe(401);
  });

  it('answers 429 with Retry-After when the account is out of requests for the day', async () => {
    const fake = fakeAccounts();
    fake.refuse = true;
    const r = await hostedServer(fake);
    const res = await fetch(r.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${KEY}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_metadata', arguments: { url: ZOO } },
      }),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('42');
    expect(JSON.stringify(await res.json())).toContain('daily request limit');
  });
});
