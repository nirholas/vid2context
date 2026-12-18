import { createContext, type Env, MemoryKv, Registry } from '@vid2context/core';
import { describe, expect, it } from 'vitest';
import { upsertGithubAccount } from '../src/accounts.ts';
import { createApiKey } from '../src/apikeys.ts';
import { mcpAccounts } from '../src/mcp.ts';
import { createSession, SESSION_COOKIE } from '../src/sessions.ts';

const SECRET = 'test-session-secret-0123456789-abcdefghijklmnop';

function setup(extra: Env = {}) {
  const env: Env = {
    VID2CONTEXT_HOSTED: '1',
    VID2CONTEXT_SESSION_SECRET: SECRET,
    GITHUB_OAUTH_CLIENT_ID: 'Ov23li0000000000000000',
    GITHUB_OAUTH_CLIENT_SECRET: '0000000000000000000000000000000000000000',
    ...extra,
  };
  const kv = new MemoryKv();
  const ctx = createContext({ runtime: 'node', env });
  const adapter = mcpAccounts({ makeCtx: () => ctx, kv });
  return { env, kv, ctx, adapter };
}

describe('mcpAccounts (hosted accounts for the remote MCP server)', () => {
  it('is on only with hosted mode, a session secret and a GitHub app', () => {
    expect(setup().adapter.enabled(setup().env)).toBe(true);
    const off = setup({ VID2CONTEXT_HOSTED: '0' });
    expect(off.adapter.enabled(off.env)).toBe(false);
    const noGithub = setup({ GITHUB_OAUTH_CLIENT_ID: '' });
    expect(noGithub.adapter.enabled(noGithub.env)).toBe(false);
  });

  it('finds the account behind a session cookie and behind a personal API key', async () => {
    const { kv, ctx, adapter } = setup();
    const account = await upsertGithubAccount(kv, { id: 583231, login: 'octocat' }, { plan: 'free' });
    const { cookie } = await createSession(kv, SECRET, account.id, { ttlSec: 3600 });
    const req = new Request('https://vid2context.com/oauth/authorize', {
      headers: { cookie: `other=1; ${SESSION_COOKIE}=${encodeURIComponent(cookie)}` },
    });
    expect(await adapter.sessionAccount(req, ctx)).toEqual({ id: account.id, login: 'octocat' });
    expect(await adapter.sessionAccount(new Request('https://vid2context.com/'), ctx)).toBeNull();

    const { key } = await createApiKey(kv, account.id, 'grok');
    expect(await adapter.apiKeyAccount(key, ctx)).toEqual({ id: account.id, login: 'octocat' });
    expect(await adapter.apiKeyAccount(`v2c_${'x'.repeat(43)}`, ctx)).toBeNull();
    expect(await adapter.apiKeyAccount('not-a-key', ctx)).toBeNull();
  });

  it('builds a sign-in link that returns to a local path', () => {
    const { adapter } = setup();
    expect(adapter.loginUrl('/oauth/authorize?request_id=abc')).toBe(
      '/api/v1/auth/github/login?return_to=%2Foauth%2Fauthorize%3Frequest_id%3Dabc',
    );
  });

  it('charges tool calls only, and refuses once the daily request limit is used up', async () => {
    const { kv, ctx, adapter } = setup({ VID2CONTEXT_PLANS: JSON.stringify({ free: { requestsPerDay: 2 } }) });
    const account = await upsertGithubAccount(kv, { id: 1, login: 'a' }, { plan: 'free' });
    const registry = new Registry([], 'node');
    for (let i = 0; i < 5; i++) expect((await adapter.meter(account.id, ctx, { toolCall: false })).ok).toBe(true);
    const first = await adapter.meter(account.id, ctx, { toolCall: true });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.registry(registry)).not.toBe(registry);
    expect((await adapter.meter(account.id, ctx, { toolCall: true })).ok).toBe(true);
    const third = await adapter.meter(account.id, ctx, { toolCall: true });
    expect(third).toMatchObject({ ok: false, message: expect.stringContaining('2 requests per day') });
    expect((await adapter.meter('acc_missing', ctx, { toolCall: true })).ok).toBe(false);
  });
});
