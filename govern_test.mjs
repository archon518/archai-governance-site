// Tests for functions/api/govern/[[path]].js — run: node govern_test.mjs
// (Kept at repo root: files under functions/ are deployed as routes.)
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const mod = await import(pathToFileURL(resolve('functions/api/govern/[[path]].js')).href);
const onRequest = mod.onRequest;

const sha = s => createHash('sha256').update(s).digest('hex');

class MemKV {
  constructor() { this.m = new Map(); this.reads = 0; }
  async get(k) { this.reads++; return this.m.has(k) ? this.m.get(k) : null; }
  async put(k, v) { this.m.set(k, v); }
}

const AUDITOR_KEY = 'aud-key-123', OPERATOR_KEY = 'op-key-456', ADMIN_KEY = 'adm-key-789';
const KEYS = JSON.stringify([
  { id: 'aud-1', role: 'auditor',  sha256: sha(AUDITOR_KEY) },
  { id: 'op-1',  role: 'operator', sha256: sha(OPERATOR_KEY) },
  { id: 'adm-1', role: 'admin',    sha256: sha(ADMIN_KEY) },
]);

const call = (env, path, { method = 'GET', key, body } = {}) =>
  onRequest({
    env,
    request: new Request('https://archai.test' + path, {
      method,
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }),
  });

const governBody = (extra = {}) => ({
  node: { id: 'agent-01', role: 'support-agent', authority: 'Barkdale & Co.' },
  intent: { action: 'answer-support-query', justification: 'Customer asked about boarding availability for next week.' },
  request: { prompt: 'Is there availability next week?' },
  ...extra,
});

const okAI = { run: async () => ({ response: 'Yes, there is availability.' }) };
const failAI = { run: async () => { throw new Error('model down'); } };

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log('ok  -', name); };

// Seed legacy (pre-2.4.0, hashVersion absent) entries using the original formula.
async function seedLegacy(kv, n) {
  let prev = 'GENESIS';
  for (let seq = 1; seq <= n; seq++) {
    const e = { entryId: `legacy-${seq}`, sequence: seq, nodeId: 'agent-01', anchorHash: 'a'.repeat(64), authority: 'Barkdale & Co.', action: 'legacy-action', outcome: 'SUCCESS', intentId: `intent-${seq}`, details: { governanceId: `g-${seq}` }, previousChainHash: prev, recordedAt: 1_700_000_000_000 + seq, mechanism: 'ACCOUNTUM', version: '1.0.0' };
    e.entryHash = sha(JSON.stringify({ entryId: e.entryId, sequence: e.sequence, anchorHash: e.anchorHash, nodeId: e.nodeId, action: e.action, outcome: e.outcome, intentId: e.intentId, recordedAt: e.recordedAt, previousChainHash: e.previousChainHash }));
    await kv.put(`ARCHAI_ENTRY_${seq}`, JSON.stringify(e));
    prev = e.entryHash;
  }
  await kv.put('ARCHAI_LEDGER_STATE', JSON.stringify({ sequence: n, chainHash: prev }));
}

await test('legacy entries verify, and new entries chain from them', async () => {
  const kv = new MemKV(); await seedLegacy(kv, 3);
  const env = { ARCHAI_LEDGER: kv, AI: okAI, ARCHAI_API_KEYS: KEYS };
  const r = await call(env, '/api/govern/request', { method: 'POST', body: governBody() });
  assert.equal(r.status, 200);
  const v = await (await call(env, '/api/govern/verify', { key: AUDITOR_KEY })).json();
  assert.equal(v.verified, true); assert.equal(v.total, 4); assert.equal(v.complete, true);
});

await test('request records trace, hashes and a receipt; SUCCESS when AI responds', async () => {
  const kv = new MemKV();
  const env = { ARCHAI_LEDGER: kv, AI: okAI };
  const j = await (await call(env, '/api/govern/request', { method: 'POST', body: governBody() })).json();
  assert.equal(j.success, true);
  assert.equal(j.receipt.promptSha256, sha('Is there availability next week?'));
  assert.equal(j.receipt.responseSha256, sha('Yes, there is availability.'));
  assert.equal(j.trace.length, 4);
  const entry = JSON.parse(await kv.get('ARCHAI_ENTRY_1'));
  assert.equal(entry.hashVersion, 2); assert.equal(entry.outcome, 'SUCCESS');
  assert.equal(entry.entryHash, j.receipt.entryHash);
  assert.equal(entry.details.aiOutcome, 'RESPONDED');
  assert.equal(JSON.stringify(entry).includes('Is there availability'), false, 'prompt text must not be stored');
});

await test('provider failure is recorded as PARTIAL, not SUCCESS', async () => {
  const kv = new MemKV();
  const env = { ARCHAI_LEDGER: kv, AI: failAI };
  await call(env, '/api/govern/request', { method: 'POST', body: governBody() });
  const entry = JSON.parse(await kv.get('ARCHAI_ENTRY_1'));
  assert.equal(entry.outcome, 'PARTIAL'); assert.equal(entry.details.aiOutcome, 'AI_ERROR'); assert.equal(entry.details.responseSha256, null);
});

await test('governance failure halts before the provider and writes no entry', async () => {
  const kv = new MemKV(); let called = false;
  const env = { ARCHAI_LEDGER: kv, AI: { run: async () => { called = true; return { response: 'x' }; } } };
  const b = governBody(); b.intent.justification = 'too short';
  const r = await call(env, '/api/govern/request', { method: 'POST', body: b });
  assert.equal(r.status, 422); assert.equal(called, false); assert.equal(await kv.get('ARCHAI_LEDGER_STATE'), null);
});

await test('tampering with details, legacy fields, or links is detected', async () => {
  for (const mutate of [
    (e, i) => { if (i === 4) e.details.promptSha256 = 'f'.repeat(64); },          // v2 details
    (e, i) => { if (i === 2) e.outcome = 'FAILURE'; },                              // legacy field
    (e, i) => { if (i === 3) e.previousChainHash = 'deadbeef'; },                   // link
  ]) {
    const kv = new MemKV(); await seedLegacy(kv, 3);
    const env = { ARCHAI_LEDGER: kv, AI: okAI, ARCHAI_API_KEYS: KEYS };
    await call(env, '/api/govern/request', { method: 'POST', body: governBody() });
    for (let i = 1; i <= 4; i++) { const e = JSON.parse(await kv.get(`ARCHAI_ENTRY_${i}`)); mutate(e, i); await kv.put(`ARCHAI_ENTRY_${i}`, JSON.stringify(e)); }
    const v = await (await call(env, '/api/govern/verify', { key: AUDITOR_KEY })).json();
    assert.equal(v.verified, false); assert.equal(v.integrity, 'CHAIN_BROKEN'); assert.ok(v.issues.length > 0);
  }
});

await test('status and audit report real integrity for the recent window', async () => {
  const kv = new MemKV(); await seedLegacy(kv, 3);
  const env = { ARCHAI_LEDGER: kv, AI: okAI };
  assert.equal((await (await call(env, '/api/govern/status')).json()).ledger.integrity, 'CHAIN_INTACT');
  assert.equal((await (await call(env, '/api/govern/audit')).json()).integrity, 'CHAIN_INTACT');
  const e = JSON.parse(await kv.get('ARCHAI_ENTRY_3')); e.action = 'forged'; await kv.put('ARCHAI_ENTRY_3', JSON.stringify(e));
  assert.equal((await (await call(env, '/api/govern/status')).json()).ledger.integrity, 'CHAIN_BROKEN');
  assert.equal((await (await call(env, '/api/govern/audit')).json()).integrity, 'CHAIN_BROKEN');
});

await test('truncated head is detected (state points past tampered/removed entry)', async () => {
  const kv = new MemKV(); await seedLegacy(kv, 3);
  const env = { ARCHAI_LEDGER: kv, ARCHAI_API_KEYS: KEYS };
  kv.m.delete('ARCHAI_ENTRY_2');
  const v = await (await call(env, '/api/govern/verify', { key: AUDITOR_KEY })).json();
  assert.equal(v.verified, false); assert.ok(v.issues.some(i => i.code === 'ENTRY_MISSING'));
});

await test('export/verify require keys; unconfigured keys give 503; roles are enforced', async () => {
  const kv = new MemKV(); await seedLegacy(kv, 2);
  const base = { ARCHAI_LEDGER: kv, AI: okAI };
  assert.equal((await call(base, '/api/govern/export', { key: AUDITOR_KEY })).status, 503);
  const env = { ...base, ARCHAI_API_KEYS: KEYS };
  assert.equal((await call(env, '/api/govern/export')).status, 401);
  assert.equal((await call(env, '/api/govern/export', { key: 'wrong' })).status, 401);
  assert.equal((await call(env, '/api/govern/export', { key: OPERATOR_KEY })).status, 403);
  assert.equal((await call(env, '/api/govern/verify', { key: OPERATOR_KEY })).status, 403);
  assert.equal((await call(env, '/api/govern/export', { key: AUDITOR_KEY })).status, 200);
  assert.equal((await call(env, '/api/govern/export', { key: ADMIN_KEY })).status, 200);
});

await test('/request and /audit stay public by default and are gated by ARCHAI_ENFORCE_ACCESS', async () => {
  const kv = new MemKV();
  const open = { ARCHAI_LEDGER: kv, AI: okAI, ARCHAI_API_KEYS: KEYS };
  assert.equal((await call(open, '/api/govern/request', { method: 'POST', body: governBody() })).status, 200);
  assert.equal((await call(open, '/api/govern/audit')).status, 200);
  const locked = { ...open, ARCHAI_ENFORCE_ACCESS: 'true' };
  assert.equal((await call(locked, '/api/govern/request', { method: 'POST', body: governBody() })).status, 401);
  assert.equal((await call(locked, '/api/govern/request', { method: 'POST', key: AUDITOR_KEY, body: governBody() })).status, 403);
  const ok = await call(locked, '/api/govern/request', { method: 'POST', key: OPERATOR_KEY, body: governBody() });
  assert.equal(ok.status, 200);
  const entry = JSON.parse(await kv.get('ARCHAI_ENTRY_2'));
  assert.deepEqual(entry.details.caller, { keyId: 'op-1', role: 'operator' });
  assert.equal((await call(locked, '/api/govern/audit')).status, 401);
  assert.equal((await call(locked, '/api/govern/audit', { key: AUDITOR_KEY })).status, 200);
});

await test('export returns full entries, manifest, page hash, and logs the export itself', async () => {
  const kv = new MemKV(); await seedLegacy(kv, 2);
  const env = { ARCHAI_LEDGER: kv, AI: okAI, ARCHAI_API_KEYS: KEYS };
  await call(env, '/api/govern/request', { method: 'POST', body: governBody() });
  const j = await (await call(env, '/api/govern/export', { key: AUDITOR_KEY })).json();
  assert.equal(j.entries.length, 3);
  assert.equal(j.entries[2].entryHash.length, 64);
  assert.equal(j.report.verification.verified, true);
  assert.equal(j.report.generatedBy.keyId, 'aud-1');
  assert.equal(j.report.range.total, 3);
  assert.equal(j.report.pageSha256.length, 64);
  const exportEntry = JSON.parse(await kv.get('ARCHAI_ENTRY_4'));
  assert.equal(exportEntry.action, 'AUDIT_EXPORT'); assert.equal(exportEntry.details.pageSha256, j.report.pageSha256);
  const v = await (await call(env, '/api/govern/verify', { key: AUDITOR_KEY })).json();
  assert.equal(v.verified, true); assert.equal(v.total, 4);
});

await test('paging covers the whole ledger and stays under the per-call read budget', async () => {
  const kv = new MemKV(); await seedLegacy(kv, 95);
  const env = { ARCHAI_LEDGER: kv, ARCHAI_API_KEYS: KEYS };
  let from = 1, pages = 0, checked = 0, maxReads = 0;
  while (from) {
    kv.reads = 0;
    const v = await (await call(env, `/api/govern/verify?from=${from}`, { key: AUDITOR_KEY })).json();
    maxReads = Math.max(maxReads, kv.reads);
    assert.equal(v.verified, true); checked += v.checked; pages++; from = v.next;
  }
  assert.equal(checked, 95); assert.equal(pages, 3); assert.ok(maxReads <= 42, `reads per call: ${maxReads}`);
});

await test('csv export quotes cells and neutralizes formula injection', async () => {
  const kv = new MemKV();
  const env = { ARCHAI_LEDGER: kv, AI: okAI, ARCHAI_API_KEYS: KEYS };
  const b = governBody(); b.node.id = '=HYPERLINK("http://evil","x")'; b.intent.action = '+cmd|calc';
  await call(env, '/api/govern/request', { method: 'POST', body: b });
  const r = await call(env, '/api/govern/export?format=csv', { key: AUDITOR_KEY });
  assert.match(r.headers.get('content-type'), /text\/csv/);
  const text = await r.text();
  assert.ok(text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), 'node id neutralized');
  assert.ok(text.includes(`"'+cmd|calc"`), 'action neutralized');
  assert.ok(!/(^|,)"[=+@-]/m.test(text.split('\n').slice(1).join('\n')), 'no cell starts with a formula character');
});

await test('range errors and bad formats are rejected', async () => {
  const kv = new MemKV(); await seedLegacy(kv, 2);
  const env = { ARCHAI_LEDGER: kv, ARCHAI_API_KEYS: KEYS };
  assert.equal((await call(env, '/api/govern/export?from=99', { key: AUDITOR_KEY })).status, 400);
  assert.equal((await call(env, '/api/govern/export?format=xml', { key: AUDITOR_KEY })).status, 400);
  assert.equal((await call(env, '/api/govern/verify?from=99', { key: AUDITOR_KEY })).status, 400);
});

await test('status exposes access mode without leaking key material', async () => {
  const env = { ARCHAI_LEDGER: new MemKV(), ARCHAI_API_KEYS: KEYS };
  const text = await (await call(env, '/api/govern/status')).text();
  assert.ok(text.includes('"access"'));
  for (const secret of [AUDITOR_KEY, OPERATOR_KEY, ADMIN_KEY, sha(AUDITOR_KEY)]) assert.equal(text.includes(secret), false);
});

console.log(`\n${passed} tests passed`);
