import test from 'node:test';
import assert from 'node:assert/strict';
import { handler } from './index.ts';

const user = { id: '11111111-1111-4111-8111-111111111111', email: 'approved@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' };
const config = { ACCESS_MODE: 'invite', ALLOWED_ORIGINS: 'https://example.com', SUPABASE_URL: 'https://project.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture-service', OPENAI_API_KEY: 'fixture-unused' };
const request = () => new Request('https://project.supabase.co/functions/v1/coach/config', { headers: { Origin: 'https://example.com', Authorization: 'Bearer fixture-caller' } });

async function withApproval({ approved, account = user, legacy, unavailable = false }, inspect) {
  const previousFetch = globalThis.fetch, previousDeno = globalThis.Deno, calls = [];
  globalThis.Deno = { env: { get: name => name === 'ALLOWED_EMAILS' ? legacy : config[name] } };
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname; calls.push(path);
    if (path === '/auth/v1/user') return Response.json(account);
    assert.equal(path, '/rest/v1/rpc/is_approved_user', 'approval must finish before any data or model request');
    assert.equal(options.headers.Authorization, 'Bearer fixture-caller', 'approval uses the caller identity, never service-role authorization');
    assert.equal(options.headers.apikey, config.SUPABASE_SERVICE_ROLE_KEY);
    assert.equal(options.method, 'POST'); assert.equal(options.body, '{}');
    return unavailable ? new Response('provider details withheld', { status: 500 }) : Response.json(approved);
  };
  try { await inspect(await handler(request()), calls); }
  finally { globalThis.fetch = previousFetch; globalThis.Deno = previousDeno; }
}

test('invite access follows current database approval even with a missing or stale email secret', async () => {
  for (const legacy of [undefined, 'another@example.com']) {
    await withApproval({ approved: true, legacy }, async (result, calls) => {
      assert.equal(result.status, 200);
      assert.deepEqual(calls, ['/auth/v1/user', '/rest/v1/rpc/is_approved_user']);
    });
  }
});

test('revoked and unapproved callers cannot use an old matching allowlist', async () => {
  await withApproval({ approved: false, legacy: user.email }, async (result, calls) => {
    assert.equal(result.status, 403); assert.equal((await result.json()).error.code, 'ACCOUNT_NOT_ALLOWED');
    assert.deepEqual(calls, ['/auth/v1/user', '/rest/v1/rpc/is_approved_user']);
  });
});

test('approval failures and malformed responses fail closed without leaking provider details', async () => {
  for (const input of [{ unavailable: true }, { approved: null }, { approved: [] }, { approved: 'true' }, { approved: { approved: true } }]) {
    await withApproval(input, async (result, calls) => {
      assert.equal(result.status, 503); const body = await result.json();
      assert.equal(body.error.code, 'APPROVAL_UNAVAILABLE');
      assert(!JSON.stringify(body).includes('provider details'));
      assert.equal(calls.length, 2);
    });
  }
});

test('an unverified account cannot even query the approval list', async () => {
  await withApproval({ approved: true, account: { ...user, email_confirmed_at: null } }, async (result, calls) => {
    assert.equal(result.status, 403); assert.deepEqual(calls, ['/auth/v1/user']);
  });
});
