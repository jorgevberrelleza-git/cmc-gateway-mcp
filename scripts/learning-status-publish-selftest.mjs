import assert from 'node:assert/strict';
import { publishStatus } from '../src/learning/status-publish-v01.mjs';

const now = new Date('2026-11-29T12:15:00Z'), summary = { at: now.toISOString(), realOrders: 0 };
const mkFetch = ({ priv = true, existing = true, failPut = false } = {}) => { const calls = [];
  const f = async (url, o) => { calls.push({ url, method: o.method, body: o.body ? JSON.parse(o.body) : null, auth: o.headers.Authorization });
    const path = url.replace('https://api.github.com', '');
    if (o.method === 'GET' && path === '/repos/me/shadow-status') return { status: 200, json: async () => ({ private: priv }) };
    if (o.method === 'GET') return existing ? { status: 200, json: async () => ({ sha: 'abc' }) } : { status: 404, json: async () => ({}) };
    if (o.method === 'PUT') return { status: failPut ? 409 : 200, json: async () => ({}) };
    throw new Error('unexpected'); };
  f.calls = calls; return f; };
const env = { SHADOW_STATUS_REPO: 'me/shadow-status', SHADOW_STATUS_GITHUB_TOKEN: 'ghp_secret' };

assert.deepEqual(await publishStatus({ summary, env: {}, fetchImpl: mkFetch(), now }), { ok: true, skipped: 'not_configured' });
assert.equal((await publishStatus({ summary, env: { SHADOW_STATUS_REPO: 'me/x' }, fetchImpl: mkFetch(), now })).error, 'status_config_incomplete');
assert.equal((await publishStatus({ summary, env: { ...env, SHADOW_STATUS_REPO: '../evil' }, fetchImpl: mkFetch(), now })).error, 'status_config_incomplete');

let f = mkFetch({ priv: false });
assert.equal((await publishStatus({ summary, env, fetchImpl: f, now })).error, 'status_repo_must_be_private');
assert.equal(f.calls.filter(c => c.method === 'PUT').length, 0, 'never writes to a public repo');

f = mkFetch();
const r = await publishStatus({ summary, env, fetchImpl: f, now });
assert.equal(r.ok, true); assert.deepEqual(r.files, ['status/latest.json', 'status/daily/2026-11-29.json']);
const puts = f.calls.filter(c => c.method === 'PUT');
assert.equal(puts.length, 2); assert.equal(puts[0].body.sha, 'abc');
assert.deepEqual(JSON.parse(Buffer.from(puts[0].body.content, 'base64').toString()).summary, summary);
assert.ok(f.calls.every(c => c.auth === 'Bearer ghp_secret'));

f = mkFetch({ existing: false });
await publishStatus({ summary, env, fetchImpl: f, now });
assert.equal(f.calls.filter(c => c.method === 'PUT')[0].body.sha, undefined, 'new file has no sha');

const bad = await publishStatus({ summary, env, fetchImpl: mkFetch({ failPut: true }), now });
assert.deepEqual(bad, { ok: false, error: 'status_put_http_409' });
const thrower = async () => { throw new Error('boom ghp_secret'); };
const t = await publishStatus({ summary, env, fetchImpl: thrower, now });
assert.equal(t.ok, false); assert.equal(t.error.includes('ghp_secret'), false, 'token never leaks into errors');
console.log('SHADOW_STATUS_PUBLISH_SELFTEST=' + JSON.stringify({ ok: true }));
