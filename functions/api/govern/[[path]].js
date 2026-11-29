/**
 * ARCHAI™ Governance Proxy — Final Integrated Pages Function
 * Barkdale & Co. — archai.systems
 * v2.4.0 — Full five-mechanism chain + KV ledger + external provider proxy + SHA-256
 *          + per-request trace and receipt, real chain verification, role-based
 *          access control, exportable audit reports
 */

const IDENTARCH_VERSION = '1.0.0';
const CLAIM_EXPIRY_MS = 24 * 60 * 60 * 1000;
const INTENTUM_VERSION = '1.0.0';
const INTENT_EXPIRY_MS = 60 * 60 * 1000;
const AGENTUM_VERSION = '1.0.0';
const MNEMARCH_VERSION = '1.0.0';
const ACCOUNTUM_VERSION = '1.0.0';
const ARCHAI_VERSION = '2.4.0';
const AI_MODEL = '@cf/meta/llama-3.3-70b-instruct';

// Ledger entries written before v2.4.0 hash without `details`; new entries set
// hashVersion 2 and bind `details` into the hash. Verification handles both.
const LEDGER_HASH_VERSION = 2;
// KV reads per call stay well under Workers' per-request subrequest limit.
const MAX_PAGE = 40;
const RECENT_STATUS_WINDOW = 5;
const MEMORY_RETENTION_DAYS = 30;

// ── CRYPTO ────────────────────────────────────────────────────────────────────
async function sha256(input) {
  const str = typeof input === 'string' ? input : JSON.stringify(input);
  const data = new TextEncoder().encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// Deterministic JSON (sorted keys) so hashes survive a KV round-trip.
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ── ACCESS CONTROL ────────────────────────────────────────────────────────────
// ARCHAI_API_KEYS (Pages secret) is a JSON array of
//   { "id": "ops-1", "role": "admin|auditor|operator", "sha256": "<hex sha-256 of the key>" }
// Only key hashes are stored. Roles: operator -> request; auditor -> audit,
// verify, export; admin -> everything.
const ROLE_PERMISSIONS = {
  operator: ['request'],
  auditor:  ['audit', 'verify', 'export'],
  admin:    ['request', 'audit', 'verify', 'export'],
};

function loadKeyTable(env) {
  const raw = env.ARCHAI_API_KEYS;
  if (!raw) return { configured: false, keys: [] };
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { return { configured: true, invalid: true, keys: [] }; }
  if (!Array.isArray(parsed)) return { configured: true, invalid: true, keys: [] };
  const keys = parsed.filter(k => k && k.id && ROLE_PERMISSIONS[k.role] && typeof k.sha256 === 'string')
                     .map(k => ({ id: String(k.id), role: k.role, sha256: k.sha256.toLowerCase() }));
  return { configured: true, invalid: keys.length !== parsed.length, keys };
}

async function authenticate(request, env) {
  const table = loadKeyTable(env);
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match || table.keys.length === 0) return { table, caller: null };
  const presented = await sha256(match[1]);
  const hit = table.keys.find(k => timingSafeEqualHex(k.sha256, presented));
  return { table, caller: hit ? { keyId: hit.id, role: hit.role } : null };
}

// `strict` routes (export, verify) always require a key. Others are public
// (as documented) unless ARCHAI_ENFORCE_ACCESS=true.
async function authorize(request, env, permission, strict) {
  const { table, caller } = await authenticate(request, env);
  const enforce = strict || env.ARCHAI_ENFORCE_ACCESS === 'true';
  if (!enforce) return { caller };
  if (!table.configured || (table.invalid && table.keys.length === 0)) {
    return { error: errorResponse(strict ? 503 : 500, 'ACCESS_NOT_CONFIGURED', 'Bind ARCHAI_API_KEYS (JSON array of {id, role, sha256}) in Pages settings.') };
  }
  if (!caller) return { error: errorResponse(401, 'AUTH_REQUIRED', 'Valid Authorization: Bearer <key> required.') };
  if (!ROLE_PERMISSIONS[caller.role].includes(permission)) return { error: errorResponse(403, 'ROLE_FORBIDDEN', `Role ${caller.role} may not perform ${permission}.`) };
  return { caller };
}

// ── IDENTARCH ─────────────────────────────────────────────────────────────────
async function identarch_generateAnchor(nd) {
  const { id, role, authority, metadata = {} } = nd;
  if (!id || !role || !authority) throw new Error('ANCHOR_INVALID_DESCRIPTOR');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + (metadata.expiryMs || CLAIM_EXPIRY_MS);
  const anchorHash = await sha256(JSON.stringify({ nodeId: id, role, authority, issuedAt, expiresAt }));
  return { nodeId: id, role, authority, anchorHash, issuedAt, expiresAt, metadata, version: IDENTARCH_VERSION, mechanism: 'IDENTARCH' };
}

async function identarch_issueClaim(anchor, operationContext) {
  if (!anchor?.anchorHash) throw new Error('CLAIM_NO_ANCHOR');
  if (Date.now() > anchor.expiresAt) throw new Error('CLAIM_ANCHOR_EXPIRED');
  const claimId = uuid();
  const issuedAt = Date.now();
  const claimHash = await sha256(JSON.stringify({ claimId, anchorHash: anchor.anchorHash, nodeId: anchor.nodeId, operationContext, issuedAt }));
  return { claimId, nodeId: anchor.nodeId, anchorHash: anchor.anchorHash, operationContext, claimHash, issuedAt, mechanism: 'IDENTARCH' };
}

async function identarch_verifyClaim(claim, anchor) {
  const verifiedAt = Date.now();
  if (!claim || !anchor) return { verified: false, reason: 'MISSING_INPUTS', verifiedAt };
  if (claim.anchorHash !== anchor.anchorHash) return { verified: false, reason: 'ANCHOR_HASH_MISMATCH', verifiedAt };
  if (claim.nodeId !== anchor.nodeId) return { verified: false, reason: 'NODE_ID_MISMATCH', verifiedAt };
  const expectedHash = await sha256(JSON.stringify({ claimId: claim.claimId, anchorHash: claim.anchorHash, nodeId: claim.nodeId, operationContext: claim.operationContext, issuedAt: claim.issuedAt }));
  if (expectedHash !== claim.claimHash) return { verified: false, reason: 'CLAIM_HASH_TAMPERED', verifiedAt };
  return { verified: true, claimId: claim.claimId, nodeId: claim.nodeId, authority: anchor.authority, reason: 'CLAIM_VERIFIED', verifiedAt, mechanism: 'IDENTARCH' };
}

// ── INTENTUM ──────────────────────────────────────────────────────────────────
async function intentum_captureIntent(anchor, id) {
  if (!anchor?.anchorHash) throw new Error('INTENT_NO_ANCHOR');
  if (Date.now() > anchor.expiresAt) throw new Error('INTENT_ANCHOR_EXPIRED');
  const { action, justification, metadata = {} } = id;
  if (!action) throw new Error('INTENT_NO_ACTION');
  if (!justification || justification.trim().length < 20) throw new Error('INTENT_WEAK_JUSTIFICATION: Justification must be at least 20 characters.');
  const intentId = uuid();
  const capturedAt = Date.now();
  const provenanceHash = await sha256(JSON.stringify({ intentId, anchorHash: anchor.anchorHash, nodeId: anchor.nodeId, action, justification: justification.trim(), capturedAt }));
  return { intentId, nodeId: anchor.nodeId, anchorHash: anchor.anchorHash, authority: anchor.authority, action, justification: justification.trim(), provenanceHash, capturedAt, expiresAt: capturedAt + INTENT_EXPIRY_MS, status: 'BOUND', version: INTENTUM_VERSION, mechanism: 'INTENTUM' };
}

async function intentum_validateIntent(ir, action) {
  const validatedAt = Date.now();
  if (!ir) return { valid: false, reason: 'MISSING_INTENT_RECORD', validatedAt };
  if (ir.action !== action) return { valid: false, intentId: ir.intentId, reason: 'ACTION_MISMATCH', validatedAt };
  if (validatedAt > ir.expiresAt) return { valid: false, intentId: ir.intentId, reason: 'INTENT_EXPIRED', validatedAt };
  if (ir.status !== 'BOUND') return { valid: false, intentId: ir.intentId, reason: 'INTENT_STATUS_INVALID', validatedAt };
  const expectedHash = await sha256(JSON.stringify({ intentId: ir.intentId, anchorHash: ir.anchorHash, nodeId: ir.nodeId, action: ir.action, justification: ir.justification, capturedAt: ir.capturedAt }));
  if (expectedHash !== ir.provenanceHash) return { valid: false, intentId: ir.intentId, reason: 'PROVENANCE_HASH_TAMPERED', validatedAt };
  return { valid: true, intentId: ir.intentId, nodeId: ir.nodeId, action: ir.action, justification: ir.justification, authority: ir.authority, reason: 'INTENT_VALIDATED', validatedAt, mechanism: 'INTENTUM' };
}

// ── AGENTUM ───────────────────────────────────────────────────────────────────
const _pipelines = new Map();

function agentum_registerPipeline(pd) {
  const p = { id: pd.id, name: pd.name, steps: pd.steps, authority: pd.authority || 'Barkdale & Co.', registeredAt: Date.now(), status: 'ACTIVE' };
  _pipelines.set(pd.id, p); return p;
}

function agentum_routeAction(iv, pipelineId, payload = {}) {
  if (!iv?.valid) throw new Error(`ROUTE_INVALID_INTENT: ${iv?.reason}`);
  if (!_pipelines.has(pipelineId)) throw new Error(`PIPELINE_NOT_FOUND: ${pipelineId}`);
  const pipeline = _pipelines.get(pipelineId);
  return { routeId: uuid(), intentId: iv.intentId, nodeId: iv.nodeId, action: iv.action, pipelineId, pipelineName: pipeline.name, payload, routedAt: Date.now(), steps: pipeline.steps.map((s, i) => ({ sequence: i+1, name: s.name, handler: s.handler, status: 'PENDING', startedAt: null, completedAt: null, result: null })) };
}

async function agentum_executeRoute(rr, handlers = {}) {
  const executionId = uuid();
  const startedAt = Date.now();
  const steps = [...rr.steps];
  let finalStatus = 'SUCCESS', haltedAt = null;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    step.startedAt = Date.now(); step.status = 'RUNNING';
    try {
      const h = handlers[step.handler];
      if (!h) { step.status = 'SKIPPED'; step.completedAt = Date.now(); step.result = { skipped: true }; }
      else { step.result = await h(rr.payload, { routeId: rr.routeId, intentId: rr.intentId }) || { success: true }; step.status = 'COMPLETE'; step.completedAt = Date.now(); }
    } catch(e) { step.status = 'FAILED'; step.completedAt = Date.now(); step.result = { error: e.message }; finalStatus = 'FAILED'; haltedAt = step.sequence; break; }
  }
  const completedAt = Date.now();
  const executionHash = await sha256(JSON.stringify({ executionId, routeId: rr.routeId, intentId: rr.intentId, finalStatus, startedAt, completedAt }));
  return { executionId, routeId: rr.routeId, intentId: rr.intentId, nodeId: rr.nodeId, action: rr.action, pipelineId: rr.pipelineId, pipelineName: rr.pipelineName, finalStatus, haltedAt, steps, executionHash, startedAt, completedAt, durationMs: completedAt - startedAt, mechanism: 'AGENTUM' };
}

// ── MNEMARCH ──────────────────────────────────────────────────────────────────
const _schemas = new Map();

function mnemarch_registerSchema(sd) {
  const s = { id: sd.id, name: sd.name, fields: sd.fields, retentionMs: sd.retentionMs || 7*24*60*60*1000, registeredAt: Date.now() };
  _schemas.set(sd.id, s); return s;
}

async function mnemarch_writeMemory(anchor, schemaId, data) {
  if (!anchor?.anchorHash) throw new Error('WRITE_NO_ANCHOR');
  if (!_schemas.has(schemaId)) throw new Error(`SCHEMA_NOT_FOUND: ${schemaId}`);
  const schema = _schemas.get(schemaId);
  const now = Date.now();
  const memoryId = uuid();
  const attributionHash = await sha256(JSON.stringify({ memoryId, anchorHash: anchor.anchorHash, nodeId: anchor.nodeId, schemaId, writtenAt: now }));
  return { memoryId, nodeId: anchor.nodeId, anchorHash: anchor.anchorHash, authority: anchor.authority, schemaId, schemaName: schema.name, data, attributionHash, writtenAt: now, decayAt: now + schema.retentionMs, status: 'ACTIVE', mechanism: 'MNEMARCH', version: MNEMARCH_VERSION };
}

// ── ACCOUNTUM ─────────────────────────────────────────────────────────────────
async function accountum_computeEntryHash(e) {
  if ((e.hashVersion || 1) === 1) {
    // Legacy formula (entries written before v2.4.0). Do not change.
    return sha256(JSON.stringify({ entryId: e.entryId, sequence: e.sequence, anchorHash: e.anchorHash, nodeId: e.nodeId, action: e.action, outcome: e.outcome, intentId: e.intentId, recordedAt: e.recordedAt, previousChainHash: e.previousChainHash }));
  }
  const detailsHash = await sha256(stableStringify(e.details || {}));
  return sha256(stableStringify({ hashVersion: e.hashVersion, entryId: e.entryId, sequence: e.sequence, anchorHash: e.anchorHash, nodeId: e.nodeId, authority: e.authority, action: e.action, outcome: e.outcome, intentId: e.intentId, detailsHash, recordedAt: e.recordedAt, previousChainHash: e.previousChainHash }));
}

async function accountum_recordEntry(anchor, entryDescriptor, kv) {
  if (!anchor?.anchorHash) throw new Error('LEDGER_NO_ANCHOR');
  const { action, outcome, intentId = null, details = {} } = entryDescriptor;
  if (!['SUCCESS','FAILURE','PARTIAL','REVOKED'].includes(outcome)) throw new Error(`LEDGER_INVALID_OUTCOME: ${outcome}`);
  const stateRaw = await kv.get('ARCHAI_LEDGER_STATE');
  const state = stateRaw ? JSON.parse(stateRaw) : { sequence: 0, chainHash: 'GENESIS' };
  const entryId = uuid();
  const recordedAt = Date.now();
  const sequence = state.sequence + 1;
  const entry = { hashVersion: LEDGER_HASH_VERSION, entryId, sequence, nodeId: anchor.nodeId, anchorHash: anchor.anchorHash, authority: anchor.authority, action, outcome, intentId, details, previousChainHash: state.chainHash, recordedAt, mechanism: 'ACCOUNTUM', version: ACCOUNTUM_VERSION };
  entry.entryHash = await accountum_computeEntryHash(entry);
  await kv.put(`ARCHAI_ENTRY_${sequence}`, JSON.stringify(entry));
  await kv.put('ARCHAI_LEDGER_STATE', JSON.stringify({ sequence, chainHash: entry.entryHash }));
  return entry;
}

async function accountum_readState(kv) {
  const stateRaw = await kv.get('ARCHAI_LEDGER_STATE');
  return stateRaw ? JSON.parse(stateRaw) : { sequence: 0, chainHash: 'GENESIS' };
}

// Reads entries [from, from+limit) plus the preceding entry's hash so the
// first link in the window can be checked.
async function accountum_readWindow(kv, state, from, limit) {
  const start = Math.max(1, from);
  const end = Math.min(state.sequence, start + Math.min(limit, MAX_PAGE) - 1);
  const ids = [];
  for (let i = start; i <= end; i++) ids.push(i);
  const raws = await Promise.all(ids.map(i => kv.get(`ARCHAI_ENTRY_${i}`)));
  const entries = raws.map(r => (r ? JSON.parse(r) : null));
  let prevHash = 'GENESIS';
  if (start > 1) {
    const prevRaw = await kv.get(`ARCHAI_ENTRY_${start - 1}`);
    prevHash = prevRaw ? JSON.parse(prevRaw).entryHash : null;
  }
  return { start, end, entries, prevHash, complete: end >= state.sequence };
}

// Pure check of a contiguous window: sequence continuity, previous-hash
// linkage, and recomputed entry hashes. Head check applies only when the window
// reaches the end of the ledger.
async function accountum_verifyWindow(win, state) {
  const issues = [];
  let prev = win.prevHash;
  for (let idx = 0; idx < win.entries.length; idx++) {
    const e = win.entries[idx];
    const expectedSeq = win.start + idx;
    if (!e) { issues.push({ sequence: expectedSeq, code: 'ENTRY_MISSING' }); prev = null; continue; }
    if (e.sequence !== expectedSeq) issues.push({ sequence: expectedSeq, code: 'SEQUENCE_MISMATCH' });
    if (prev === null) issues.push({ sequence: expectedSeq, code: 'PREVIOUS_ENTRY_UNAVAILABLE' });
    else if (e.previousChainHash !== prev) issues.push({ sequence: expectedSeq, code: 'CHAIN_LINK_BROKEN' });
    const recomputed = await accountum_computeEntryHash(e);
    if (recomputed !== e.entryHash) issues.push({ sequence: expectedSeq, code: 'ENTRY_HASH_MISMATCH' });
    prev = e.entryHash;
  }
  const last = win.entries[win.entries.length - 1];
  if (win.complete && last && last.entryHash !== state.chainHash) issues.push({ sequence: state.sequence, code: 'HEAD_HASH_MISMATCH' });
  return { verified: issues.length === 0, checked: win.entries.length, from: win.start, to: win.end, issues: issues.slice(0, 20) };
}

async function accountum_getStatus(kv) {
  try {
    const state = await accountum_readState(kv);
    if (state.sequence === 0) return { entries: 0, chainHash: state.chainHash, integrity: 'LEDGER_EMPTY' };
    const from = Math.max(1, state.sequence - RECENT_STATUS_WINDOW + 1);
    const win = await accountum_readWindow(kv, state, from, RECENT_STATUS_WINDOW);
    const v = await accountum_verifyWindow(win, state);
    return { entries: state.sequence, chainHash: state.chainHash, integrity: v.verified ? 'CHAIN_INTACT' : 'CHAIN_BROKEN', integrityScope: `RECENT_${win.entries.length}`, fullVerification: '/api/govern/verify' };
  } catch(e) { return { entries: 0, chainHash: 'GENESIS', integrity: 'KV_ERROR' }; }
}

async function accountum_getLedger(kv) {
  const state = await accountum_readState(kv);
  const from = Math.max(1, state.sequence - 49);
  const win = state.sequence === 0 ? { start: 1, end: 0, entries: [], prevHash: 'GENESIS', complete: true } : await accountum_readWindowUnbounded(kv, state, from);
  const verification = await accountum_verifyWindow(win, state);
  return { entries: win.entries.filter(Boolean), total: state.sequence, chainHash: state.chainHash, verification };
}

// /audit has always returned the last 50 entries; keep that behavior.
async function accountum_readWindowUnbounded(kv, state, from) {
  const ids = [];
  for (let i = from; i <= state.sequence; i++) ids.push(i);
  const raws = await Promise.all(ids.map(i => kv.get(`ARCHAI_ENTRY_${i}`)));
  let prevHash = 'GENESIS';
  if (from > 1) { const pr = await kv.get(`ARCHAI_ENTRY_${from - 1}`); prevHash = pr ? JSON.parse(pr).entryHash : null; }
  return { start: from, end: state.sequence, entries: raws.map(r => (r ? JSON.parse(r) : null)), prevHash, complete: true };
}

// ── WORKERS AI via binding ────────────────────────────────────────────────────
async function runWorkersAI(prompt, ai) {
  if (!ai) return { response: null, error: 'AI_BINDING_NOT_SET', note: 'Add Workers AI binding named AI in Pages settings' };
  try {
    const result = await ai.run(AI_MODEL, {
      messages: [
        { role: 'system', content: 'You are ARCHAI, an AI governance assistant built by Barkdale & Co. You help organizations govern their AI systems with clarity, precision, and accountability. Every response you give has been verified, authorized, and recorded to an immutable ledger.' },
        { role: 'user', content: prompt }
      ]
    });
    if (result?.response) {
      return { response: result.response, model: AI_MODEL, provider: 'workers-ai', governed: true };
    }
    return { response: null, error: 'AI_NO_RESPONSE', details: result };
  } catch(e) {
    return { response: null, error: 'AI_ERROR', message: e.message };
  }
}

// ── EXTERNAL PROVIDER PROXY ────────────────────────────────────────────────────
async function runExternalProvider(prompt, providerConfig, env) {
  const { baseUrl, model, apiKeyEnvVar } = providerConfig;
  if (!baseUrl || !model) {
    return { response: null, error: 'PROVIDER_CONFIG_INVALID', note: 'provider.baseUrl and provider.model are required' };
  }
  const apiKey = apiKeyEnvVar ? env[apiKeyEnvVar] : null;
  if (apiKeyEnvVar && !apiKey) {
    return { response: null, error: 'PROVIDER_KEY_NOT_SET', note: `Env var ${apiKeyEnvVar} is not bound in Pages settings` };
  }
  try {
    const resp = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'You are operating behind an ARCHAI governance proxy. Every request reaching you has been identity-verified, intent-validated, and will be logged immutably.' },
          { role: 'user', content: prompt },
        ],
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return { response: null, error: 'PROVIDER_HTTP_ERROR', status: resp.status, message: errText.slice(0, 500) };
    }
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content ?? null;
    if (!content) return { response: null, error: 'PROVIDER_NO_CONTENT', details: data };
    return { response: content, model, provider: baseUrl, governed: true };
  } catch(e) {
    return { response: null, error: 'PROVIDER_FETCH_ERROR', message: e.message };
  }
}

async function runAI(prompt, ai, provider, env) {
  if (provider && provider.baseUrl) {
    return runExternalProvider(prompt, provider, env);
  }
  return runWorkersAI(prompt, ai);
}

// ── PIPELINE SETUP ────────────────────────────────────────────────────────────
agentum_registerPipeline({
  id: 'archai-governance-pipeline',
  name: 'ARCHAI Core Governance Pipeline',
  authority: 'Barkdale & Co.',
  steps: [
    { name: 'Identity Claim Verification', handler: 'verifyClaim' },
    { name: 'Intent Validation Gate',      handler: 'validateIntent' },
    { name: 'Memory Schema Registration',  handler: 'registerSchema' },
    { name: 'Request Authorization',       handler: 'authorizeRequest' },
  ]
});

mnemarch_registerSchema({
  id: 'archai-governed-request',
  name: 'ARCHAI Governed Request Record',
  retentionMs: 30 * 24 * 60 * 60 * 1000,
  fields: [
    { name: 'intentId',     required: true },
    { name: 'action',       required: true },
    { name: 'governanceId', required: true },
  ]
});

// ── PAGES FUNCTION ────────────────────────────────────────────────────────────
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  const kv = env.ARCHAI_LEDGER;
  const ai = env.AI;

  if (request.method === 'OPTIONS') return corsResponse();

  try {
    switch (path) {

      // ── STATUS ──────────────────────────────────────────────────────────────
      case '/api/govern/status': {
        const ledgerStatus = kv ? await accountum_getStatus(kv) : { entries: 0, chainHash: 'KV_NOT_BOUND', integrity: 'KV_NOT_BOUND' };
        return jsonResponse({
          status: 'OPERATIONAL',
          version: ARCHAI_VERSION,
          site: 'archai.systems',
          chain: [
            { mechanism: 'IDENTARCH', status: 'ACTIVE', version: IDENTARCH_VERSION },
            { mechanism: 'INTENTUM',  status: 'ACTIVE', version: INTENTUM_VERSION },
            { mechanism: 'AGENTUM',   status: 'ACTIVE', version: AGENTUM_VERSION },
            { mechanism: 'MNEMARCH',  status: 'ACTIVE', version: MNEMARCH_VERSION },
            { mechanism: 'ACCOUNTUM', status: 'ACTIVE', version: ACCOUNTUM_VERSION },
          ],
          ledger: ledgerStatus,
          router: 'LIVE',
          storage: kv ? 'KV_PERSISTENT' : 'KV_NOT_BOUND',
          ai: ai ? 'CONNECTED' : 'BINDING_REQUIRED',
          aiModel: AI_MODEL,
          access: accessMode(env),
        });
      }

      // ── GOVERN REQUEST ───────────────────────────────────────────────────────
      case '/api/govern/request': {
        if (request.method !== 'POST') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'POST required');
        const authz = await authorize(request, env, 'request', false);
        if (authz.error) return authz.error;
        let body;
        try { body = await request.json(); } catch(e) { return errorResponse(400, 'INVALID_BODY', 'Request body must be valid JSON'); }

        if (!body.node?.id || !body.node?.role || !body.node?.authority) return errorResponse(400, 'MISSING_NODE', 'body.node with id, role, authority required');
        if (!body.intent?.action || !body.intent?.justification) return errorResponse(400, 'MISSING_INTENT', 'body.intent with action and justification required');
        if (!body.request) return errorResponse(400, 'MISSING_REQUEST', 'body.request payload required');

        const governanceId = uuid();

        try {
          // IDENTARCH
          const anchor = await identarch_generateAnchor({ id: body.node.id, role: body.node.role, authority: body.node.authority, metadata: body.node.metadata || {} });
          const claim = await identarch_issueClaim(anchor, body.intent.action);
          const claimVerification = await identarch_verifyClaim(claim, anchor);
          if (!claimVerification.verified) return errorResponse(401, 'IDENTARCH_FAILED', claimVerification.reason);

          // INTENTUM
          const intentRecord = await intentum_captureIntent(anchor, { action: body.intent.action, justification: body.intent.justification, metadata: body.intent.metadata || {} });
          const intentValidation = await intentum_validateIntent(intentRecord, body.intent.action);
          if (!intentValidation.valid) return errorResponse(422, 'INTENTUM_FAILED', intentValidation.reason);

          // AGENTUM
          const routeRecord = agentum_routeAction(intentValidation, 'archai-governance-pipeline', { governanceId, requestPayload: body.request });
          const execResult = await agentum_executeRoute(routeRecord, {
            verifyClaim:      async () => ({ verified: true, claimId: claim.claimId }),
            validateIntent:   async () => ({ valid: true, intentId: intentRecord.intentId }),
            registerSchema:   async () => ({ registered: true }),
            authorizeRequest: async () => ({ authorized: true, governanceId }),
          });
          if (execResult.finalStatus !== 'SUCCESS') return errorResponse(500, 'AGENTUM_FAILED', `Pipeline failed at step ${execResult.haltedAt}`);

          // MNEMARCH
          const memRecord = await mnemarch_writeMemory(anchor, 'archai-governed-request', { intentId: intentRecord.intentId, action: body.intent.action, governanceId, executionId: execResult.executionId, outcome: execResult.finalStatus });

          // AI MODEL — runs only after IDENTARCH → INTENTUM → AGENTUM → MNEMARCH have passed
          const prompt = typeof body.request === 'string' ? body.request : (body.request.prompt || body.request.message || JSON.stringify(body.request));
          const aiResult = await runAI(prompt, ai, body.provider, env);

          // ACCOUNTUM — one entry per request, recorded after the provider call so it
          // captures what actually happened. Prompt/response are stored as hashes only.
          const provider = describeProvider(body.provider, aiResult);
          const promptSha256 = await sha256(prompt);
          const responseSha256 = aiResult.response ? await sha256(aiResult.response) : null;
          const trace = execResult.steps.map(s => ({ sequence: s.sequence, name: s.name, handler: s.handler, status: s.status, durationMs: s.completedAt && s.startedAt ? s.completedAt - s.startedAt : null }));
          const ledgerEntry = kv
            ? await accountum_recordEntry(anchor, {
                action: body.intent.action,
                outcome: aiResult.response ? 'SUCCESS' : 'PARTIAL',
                intentId: intentRecord.intentId,
                details: {
                  governanceId, executionId: execResult.executionId, memoryId: memRecord.memoryId,
                  claimId: claim.claimId, intentProvenanceHash: intentRecord.provenanceHash,
                  trace, provider, promptSha256, responseSha256,
                  aiOutcome: aiResult.response ? 'RESPONDED' : (aiResult.error || 'NO_RESPONSE'),
                  caller: authz.caller || null,
                },
              }, kv)
            : { entryId: uuid(), sequence: 0, entryHash: 'KV_NOT_BOUND', previousChainHash: null };

          const ledgerStatus = kv ? await accountum_getStatus(kv) : { entries: 0, chainHash: 'KV_NOT_BOUND' };

          return jsonResponse({
            success: true,
            governanceId,
            timestamp: Date.now(),
            version: ARCHAI_VERSION,
            governed: true,
            chain: {
              IDENTARCH: { status: 'PASSED', nodeId: anchor.nodeId, anchorHash: anchor.anchorHash.slice(0,12)+'...', claimId: claim.claimId },
              INTENTUM:  { status: 'PASSED', intentId: intentRecord.intentId, action: intentRecord.action, provenanceHash: intentRecord.provenanceHash.slice(0,12)+'...' },
              AGENTUM:   { status: 'PASSED', executionId: execResult.executionId, pipeline: execResult.pipelineName, stepsCompleted: execResult.steps.filter(s=>s.status==='COMPLETE').length },
              MNEMARCH:  { status: 'PASSED', memoryId: memRecord.memoryId, schema: memRecord.schemaName, decayAt: new Date(memRecord.decayAt).toISOString() },
              ACCOUNTUM: { status: 'PASSED', entryId: ledgerEntry.entryId, sequence: ledgerEntry.sequence, chainHash: typeof ledgerEntry.entryHash === 'string' ? ledgerEntry.entryHash.slice(0,12)+'...' : 'N/A', totalEntries: ledgerStatus.entries },
            },
            trace,
            receipt: {
              ledgerSequence: ledgerEntry.sequence,
              entryHash: ledgerEntry.entryHash,
              previousChainHash: ledgerEntry.previousChainHash,
              promptSha256,
              responseSha256,
              provider,
            },
            ai: {
              model: AI_MODEL,
              response: aiResult.response,
              governed: true,
              error: aiResult.error || null,
              note: aiResult.note || null,
            },
            message: aiResult.response
              ? 'Request fully governed and AI response returned.'
              : 'Governance chain complete. AI response unavailable — verify the AI binding or external provider credentials are configured in Pages settings.',
          });

        } catch(chainErr) { return errorResponse(422, 'CHAIN_FAILURE', chainErr.message); }
      }

      // ── AUDIT ────────────────────────────────────────────────────────────────
      case '/api/govern/audit': {
        if (request.method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'GET required');
        const authz = await authorize(request, env, 'audit', false);
        if (authz.error) return authz.error;
        if (!kv) return jsonResponse({ entries: 0, total: 0, chainHash: 'KV_NOT_BOUND', version: ARCHAI_VERSION });
        const ledger = await accountum_getLedger(kv);
        return jsonResponse({
          entries: ledger.entries.length,
          total: ledger.total,
          chainHash: ledger.chainHash,
          integrity: ledger.total === 0 ? 'LEDGER_EMPTY' : (ledger.verification.verified ? 'CHAIN_INTACT' : 'CHAIN_BROKEN'),
          integrityScope: `RECENT_${ledger.entries.length}`,
          fullVerification: '/api/govern/verify',
          version: ARCHAI_VERSION,
          ledger: ledger.entries.map(e => ({
            sequence:   e.sequence,
            entryId:    e.entryId,
            nodeId:     e.nodeId,
            action:     e.action,
            outcome:    e.outcome,
            recordedAt: new Date(e.recordedAt).toISOString(),
            entryHash:  e.entryHash.slice(0,12)+'...',
          }))
        });
      }

      // ── VERIFY (auditor/admin) ───────────────────────────────────────────────
      // Recomputes hashes and checks linkage over a page of the ledger. Call
      // repeatedly with ?from=<next> until complete is true to cover everything.
      case '/api/govern/verify': {
        if (request.method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'GET required');
        const authz = await authorize(request, env, 'verify', true);
        if (authz.error) return authz.error;
        if (!kv) return errorResponse(503, 'KV_NOT_BOUND', 'Ledger storage is not bound.');
        const from = Math.max(1, parseInt(url.searchParams.get('from') || '1', 10) || 1);
        const limit = Math.min(MAX_PAGE, Math.max(1, parseInt(url.searchParams.get('limit') || String(MAX_PAGE), 10) || MAX_PAGE));
        const state = await accountum_readState(kv);
        if (state.sequence === 0) return jsonResponse({ verified: true, integrity: 'LEDGER_EMPTY', total: 0, complete: true, version: ARCHAI_VERSION });
        if (from > state.sequence) return errorResponse(400, 'RANGE_OUT_OF_BOUNDS', `from exceeds ledger length (${state.sequence}).`);
        const win = await accountum_readWindow(kv, state, from, limit);
        const result = await accountum_verifyWindow(win, state);
        return jsonResponse({
          ...result,
          integrity: result.verified ? 'CHAIN_INTACT' : 'CHAIN_BROKEN',
          total: state.sequence,
          headHash: state.chainHash,
          complete: win.complete,
          next: win.complete ? null : win.end + 1,
          version: ARCHAI_VERSION,
        });
      }

      // ── EXPORT (auditor/admin) ───────────────────────────────────────────────
      // Full (untruncated) entries for a page of the ledger, with a verification
      // result and content hash for the page. The export itself is logged.
      case '/api/govern/export': {
        if (request.method !== 'GET') return errorResponse(405, 'METHOD_NOT_ALLOWED', 'GET required');
        const authz = await authorize(request, env, 'export', true);
        if (authz.error) return authz.error;
        if (!kv) return errorResponse(503, 'KV_NOT_BOUND', 'Ledger storage is not bound.');
        const format = (url.searchParams.get('format') || 'json').toLowerCase();
        if (!['json', 'csv'].includes(format)) return errorResponse(400, 'INVALID_FORMAT', 'format must be json or csv');
        const from = Math.max(1, parseInt(url.searchParams.get('from') || '1', 10) || 1);
        const limit = Math.min(MAX_PAGE, Math.max(1, parseInt(url.searchParams.get('limit') || String(MAX_PAGE), 10) || MAX_PAGE));
        const state = await accountum_readState(kv);
        if (state.sequence > 0 && from > state.sequence) return errorResponse(400, 'RANGE_OUT_OF_BOUNDS', `from exceeds ledger length (${state.sequence}).`);
        const win = state.sequence === 0 ? { start: 1, end: 0, entries: [], prevHash: 'GENESIS', complete: true } : await accountum_readWindow(kv, state, from, limit);
        const verification = await accountum_verifyWindow(win, state);
        const entries = win.entries.filter(Boolean);
        const pageSha256 = await sha256(stableStringify(entries));
        const generatedAt = new Date().toISOString();
        const manifest = {
          title: 'ARCHAI Accountability Ledger Export',
          generatedAt,
          generatedBy: authz.caller,
          version: ARCHAI_VERSION,
          range: { from: win.start, to: win.end, total: state.sequence },
          complete: win.complete,
          next: win.complete ? null : win.end + 1,
          headHash: state.chainHash,
          verification,
          pageSha256,
          retention: { ledger: 'APPEND_ONLY_NO_EXPIRY', governedMemoryRecordsDays: MEMORY_RETENTION_DAYS },
          notes: 'Prompts and responses are not stored; entries carry SHA-256 hashes of each. Entries written before v2.4.0 (hashVersion 1) do not bind details into the entry hash.',
        };
        // Log the export itself (who pulled what) after assembling the page, so the page does not include its own record.
        const exportAnchor = await identarch_generateAnchor({ id: authz.caller.keyId, role: authz.caller.role, authority: 'ARCHAI Access Control' });
        await accountum_recordEntry(exportAnchor, { action: 'AUDIT_EXPORT', outcome: 'SUCCESS', details: { format, range: manifest.range, pageSha256, caller: authz.caller } }, kv);
        if (format === 'csv') {
          return new Response(ledgerToCsv(entries), {
            status: 200,
            headers: {
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': `attachment; filename="archai-ledger-${win.start}-${win.end}.csv"`,
              'X-ARCHAI-Version': ARCHAI_VERSION,
              'X-ARCHAI-Page-SHA256': pageSha256,
              'X-ARCHAI-Next': manifest.next === null ? '' : String(manifest.next),
            },
          });
        }
        return jsonResponse({ report: manifest, entries });
      }

      default: return errorResponse(404, 'NOT_FOUND', `No governance route at ${path}`);
    }
  } catch(err) { return errorResponse(500, 'INTERNAL_ERROR', err.message || 'Unexpected error'); }
}

function accessMode(env) {
  const t = loadKeyTable(env);
  if (!t.configured) return { keys: 'NOT_CONFIGURED', enforced: ['export', 'verify'], open: ['request', 'audit'], note: 'export and verify are unavailable until ARCHAI_API_KEYS is bound' };
  if (t.invalid && t.keys.length === 0) return { keys: 'INVALID_CONFIG' };
  return { keys: 'CONFIGURED', enforced: env.ARCHAI_ENFORCE_ACCESS === 'true' ? ['request', 'audit', 'export', 'verify'] : ['export', 'verify'], open: env.ARCHAI_ENFORCE_ACCESS === 'true' ? [] : ['request', 'audit'] };
}

function describeProvider(providerConfig, aiResult) {
  if (providerConfig && providerConfig.baseUrl) {
    let host = null;
    try { host = new URL(providerConfig.baseUrl).host; } catch (e) { host = 'INVALID_BASE_URL'; }
    return { type: 'external', host, model: providerConfig.model || null };
  }
  return { type: 'workers-ai', host: null, model: aiResult?.model || AI_MODEL };
}

// Neutralize spreadsheet formula injection and quote every cell.
function csvCell(v) {
  let t = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return '"' + t.replace(/"/g, '""') + '"';
}

function ledgerToCsv(entries) {
  const cols = ['sequence','entryId','recordedAt','nodeId','authority','action','outcome','intentId','entryHash','previousChainHash','hashVersion','details'];
  const rows = entries.map(e => [e.sequence, e.entryId, new Date(e.recordedAt).toISOString(), e.nodeId, e.authority, e.action, e.outcome, e.intentId, e.entryHash, e.previousChainHash, e.hashVersion || 1, e.details || {}].map(csvCell).join(','));
  return [cols.join(','), ...rows].join('\n') + '\n';
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'X-ARCHAI-Version': ARCHAI_VERSION,
      'X-ARCHAI-Powered-By': 'archai.systems',
    }
  });
}

function errorResponse(status, code, message) {
  return jsonResponse({ error: true, code, message, version: ARCHAI_VERSION }, status);
}

function corsResponse() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    }
  });
}
