// Pure gateway helpers: the gateway URL rule, Retry-After, and glow schedule validation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_RETRY_AFTER_MS } from '../src/constants.ts';
import { postScan, resolveGatewayUrl, validateGlow } from '../src/transport/gateway.ts';
import type { GatewayConfig, SentScan } from '../src/transport/gateway.ts';

test('resolveGatewayUrl: same origin by default, a path, or https without credentials or query', () => {
  assert.equal(resolveGatewayUrl(undefined), '');
  assert.equal(resolveGatewayUrl(''), '');
  assert.equal(resolveGatewayUrl('/gateway/'), '/gateway');
  assert.equal(resolveGatewayUrl('https://id.example.com'), 'https://id.example.com');
  assert.equal(resolveGatewayUrl('https://id.example.com/face//'), 'https://id.example.com/face');
  assert.equal(resolveGatewayUrl('HTTPS://ID.example.com:8443/x'), 'https://id.example.com:8443/x');
  // Plain http only for a local development gateway.
  assert.equal(resolveGatewayUrl('http://localhost:8080/'), 'http://localhost:8080');
  assert.equal(resolveGatewayUrl('http://127.0.0.1:9000'), 'http://127.0.0.1:9000');
  assert.equal(resolveGatewayUrl('http://[::1]:9000'), 'http://[::1]:9000');
});

test('resolveGatewayUrl: refuses anything else', () => {
  const refused: [string, RegExp][] = [
    ['http://id.example.com', /localhost only/],
    ['http://localhost.example.com', /localhost only/],
    ['ftp://id.example.com', /must be https/],
    ['javascript:alert(1)', /must be https/],
    ['ws://localhost', /must be https/],
    ['https://user:pass@id.example.com', /credentials/],
    ['https://user@id.example.com', /credentials/],
    ['https://id.example.com/?a=1', /query or fragment/],
    ['https://id.example.com/#x', /query or fragment/],
    ['/gateway?a=1', /query or fragment/],
    ['/gateway#x', /query or fragment/],
    ['//evil.example.com', /protocol-relative/],
    ['id.example.com', /not a URL/],
  ];
  for (const [raw, why] of refused) assert.throws(() => resolveGatewayUrl(raw), why, raw);
});

// One scan POST through a fake fetch that answers with these headers.
async function retryAfterOf(headers: Record<string, string>): Promise<number | null> {
  const cfg: GatewayConfig = {
    base: '', csrfToken: 'csrf',
    env: {
      fetch: (async () => new Response(JSON.stringify({ error: 'BUSY' }), { status: 429, headers })) as typeof fetch,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    },
  };
  const scan: SentScan = { op: 'verify', subjectId: 'user-1', bytes: new Uint8Array([1]), idempotencyKey: 'k'.repeat(32), precheck: null };
  const r = await postScan(cfg, scan, 5000, new AbortController().signal);
  assert.ok(r.ok);
  return r.value.retryAfterMs;
}

test('Retry-After: delay seconds in ms, capped; anything else is ignored', async () => {
  assert.equal(await retryAfterOf({}), null);
  assert.equal(await retryAfterOf({ 'Retry-After': '30' }), 30_000);
  assert.equal(await retryAfterOf({ 'Retry-After': ' 7 ' }), 7000);
  assert.equal(await retryAfterOf({ 'Retry-After': '0' }), 0);
  assert.equal(await retryAfterOf({ 'Retry-After': '1.25' }), 1250);
  assert.equal(await retryAfterOf({ 'Retry-After': '600' }), MAX_RETRY_AFTER_MS);
  assert.equal(await retryAfterOf({ 'Retry-After': '1e9' }), MAX_RETRY_AFTER_MS);
  for (const v of ['', '-1', 'soon', 'Wed, 21 Oct 2015 07:28:00 GMT', 'Infinity']) {
    assert.equal(await retryAfterOf({ 'Retry-After': v }), null, JSON.stringify(v));
  }
});

const GLOW = () => ({
  version: 'glow-v2',
  neutral: [128, 128, 128],
  fade_ms: 120,
  steps: [
    { colour: 'red', rgb: [255, 0, 0], start_ms: 1000 },
    { colour: 'blue', rgb: [0, 0, 255], start_ms: 2500 },
  ],
  end_ms: 4000,
});

test('validateGlow: a frozen deep copy of a valid schedule, unknown keys kept', () => {
  const sent = { ...GLOW(), extra: { note: 'kept' } };
  const g = validateGlow(sent);
  assert.ok(g);
  assert.deepEqual(g, sent);
  assert.notEqual(g, sent);
  assert.notEqual(g.steps, sent.steps);
  assert.ok(Object.isFrozen(g) && Object.isFrozen(g.steps) && Object.isFrozen(g.steps[0]) && Object.isFrozen(g.neutral));
  sent.steps[0]!.start_ms = 5;
  assert.equal(g.steps[0]!.start_ms, 1000, 'the copy does not follow the input');
  // Limits are inclusive.
  assert.ok(validateGlow({ ...GLOW(), fade_ms: 0, end_ms: 60_000 }));
  assert.ok(validateGlow({ ...GLOW(), steps: Array.from({ length: 8 }, (_, i) => ({ colour: 'c', rgb: [0, 0, 0], start_ms: i })) }));
});

test('validateGlow: null for anything malformed', () => {
  const step = (patch: Record<string, unknown>) => ({ ...GLOW(), steps: [{ ...GLOW().steps[0], ...patch }] });
  const bad: [string, unknown][] = [
    ['not a map', 'glow'],
    ['array', [GLOW()]],
    ['null', null],
    ['no version', { ...GLOW(), version: undefined }],
    ['version not a string', { ...GLOW(), version: 2 }],
    ['neutral of two', { ...GLOW(), neutral: [1, 2] }],
    ['neutral over 255', { ...GLOW(), neutral: [1, 2, 256] }],
    ['neutral fraction', { ...GLOW(), neutral: [1, 2, 3.5] }],
    ['negative fade', { ...GLOW(), fade_ms: -1 }],
    ['fractional fade', { ...GLOW(), fade_ms: 1.5 }],
    ['end past the cap', { ...GLOW(), end_ms: 60_001 }],
    ['no steps', { ...GLOW(), steps: [] }],
    ['nine steps', { ...GLOW(), steps: Array.from({ length: 9 }, (_, i) => ({ colour: 'c', rgb: [0, 0, 0], start_ms: i })) }],
    ['steps not a list', { ...GLOW(), steps: {} }],
    ['colour missing', step({ colour: undefined })],
    ['rgb negative', step({ rgb: [-1, 0, 0] })],
    ['start not a number', step({ start_ms: '1000' })],
    ['steps out of order', { ...GLOW(), steps: [...GLOW().steps].reverse() }],
    ['two steps at once', { ...GLOW(), steps: [GLOW().steps[0], { ...GLOW().steps[1], start_ms: 1000 }] }],
    ['end before the last step', { ...GLOW(), end_ms: 2500 }],
    ['a non-finite value anywhere', { ...GLOW(), extra: Number.NaN }],
    ['a non-JSON value anywhere', { ...GLOW(), extra: () => 1 }],
  ];
  for (const [why, v] of bad) assert.equal(validateGlow(v), null, why);
});
