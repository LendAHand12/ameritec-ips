import {
  CHALLENGE_TIMEOUT_MS, DEFAULT_CHALLENGE_LIFE_MS, MAX_LOCKOUT_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS,
  PRECHECK_MAX_CHARS,
} from '../constants.ts';
import { CHALLENGE_ACTIONS } from '../types.ts';
import type {
  Challenge, ChallengeAction, Environment, GlowSchedule, LivenessVerdict, Operation, ServerReply,
} from '../types.ts';

const NONCE_RE = /^[0-9a-f]{32}$/;

const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

// The gateway's path-segment rule (facetech_auth/http.py route_pattern).
const SUBJECT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const CODE_RE = /^[A-Z][A-Z0-9_]{2,39}$/;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function resolveGatewayUrl(raw: string | undefined): string {
  if (raw === undefined || raw === '') return '';
  if (raw.startsWith('/')) {
    if (raw.startsWith('//')) throw new Error('gatewayUrl: protocol-relative URLs are not allowed');
    if (raw.includes('?') || raw.includes('#')) throw new Error('gatewayUrl: no query or fragment');
    return raw.replace(/\/+$/, '');
  }
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('gatewayUrl: not a URL'); }
  if (url.username || url.password) throw new Error('gatewayUrl: no credentials in the URL');
  if (url.search || url.hash) throw new Error('gatewayUrl: no query or fragment');
  if (url.protocol === 'http:') {
    if (!LOCAL_HOSTS.has(url.hostname)) throw new Error('gatewayUrl: http is allowed for localhost only');
  } else if (url.protocol !== 'https:') {
    throw new Error('gatewayUrl: must be https (or http on localhost)');
  }
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

export function isValidSubjectId(id: string): boolean {
  return SUBJECT_ID_RE.test(id);
}

export interface TransportOk<T> {
  readonly ok: true;
  readonly value: T;
  readonly requestId: string | null;
}

export interface TransportErr {
  readonly ok: false;
  readonly kind: 'NETWORK' | 'TIMEOUT' | 'CANCELLED' | 'BAD_RESPONSE' | 'REJECTED';
  readonly message: string;
  readonly engineCode: string | null;
  /** Capture advice from HINTS. It does not reveal which check refused. */
  readonly hint: string | null;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;
  readonly requestId: string | null;
}
export type Transported<T> = TransportOk<T> | TransportErr;

export interface GatewayConfig {
  readonly base: string;
  readonly env: TransportEnv;
  readonly csrfToken: string;
}

export interface RawReply extends ServerReply {
  readonly bodyIsJson: boolean;
}

export type TransportEnv = Pick<Environment, 'fetch' | 'setTimeout' | 'clearTimeout'>;

async function request(
  cfg: { readonly base: string; readonly env: TransportEnv },
  path: string,
  timeoutMs: number,
  runSignal: AbortSignal,
  init: RequestInit,
): Promise<Transported<RawReply>> {
  const ac = new AbortController();
  let timedOut = false;
  const onAbort = (): void => ac.abort();
  const timer = cfg.env.setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
  runSignal.addEventListener('abort', onAbort, { once: true });
  if (runSignal.aborted) ac.abort();

  let requestId: string | null = null;
  try {
    const res = await cfg.env.fetch(cfg.base + path, {
      ...init,
      signal: ac.signal,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    requestId = headerId(res);
    let body: unknown = null;
    let bodyIsJson = true;
    try {
      body = await res.json();
    } catch (e) {
      if (timedOut || runSignal.aborted || !(e instanceof SyntaxError)) throw e;
      bodyIsJson = false;
    }
    return {
      ok: true,
      value: { status: res.status, requestId, retryAfterMs: retryAfter(res, body), body, bodyIsJson },
      requestId,
    };
  } catch (e) {
    if (timedOut) return err('TIMEOUT', 'request timed out after ' + timeoutMs + 'ms', { requestId });
    if (runSignal.aborted) return err('CANCELLED', 'request aborted', { requestId });
    return err('NETWORK', 'request failed: ' + (e instanceof Error ? e.name : 'unknown'), { requestId });
  } finally {
    cfg.env.clearTimeout(timer);
    runSignal.removeEventListener('abort', onAbort);
  }
}

function err(
  kind: TransportErr['kind'],
  message: string,
  extra?: Partial<Omit<TransportErr, 'ok' | 'kind' | 'message'>>,
): TransportErr {
  return {
    ok: false, kind, message,
    engineCode: extra?.engineCode ?? null,
    hint: extra?.hint ?? null,
    httpStatus: extra?.httpStatus ?? null,
    retryAfterMs: extra?.retryAfterMs ?? null,
    requestId: extra?.requestId ?? null,
  };
}

function headerId(res: { headers: Headers }): string | null {
  const v = res.headers.get('X-Request-Id');
  return v !== null && REQUEST_ID_RE.test(v) ? v : null;
}

function retryAfter(res: { headers: Headers }, body: unknown): number | null {
  const v = res.headers.get('Retry-After');
  if (v === null) return null;
  const text = v.trim();
  if (text === '') return null;
  const secs = Number(text);
  if (!Number.isFinite(secs) || secs < 0) return null;
  const cap = errorCode(body) === 'TOO_MANY_ATTEMPTS' ? MAX_LOCKOUT_RETRY_AFTER_MS : MAX_RETRY_AFTER_MS;
  return Math.min(Math.round(secs * 1000), cap);
}

export function record(v: unknown): Record<string, unknown> | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}
export function finite(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** The gateway's error envelope is `{ error: CODE, hint: HINT | null, request_id }`. */
export function errorCode(body: unknown): string | null {
  const code = record(body)?.['error'];
  return typeof code === 'string' && CODE_RE.test(code) ? code : null;
}

/** User-actionable capture advice the server may send (the facetech_auth whitelist). */
export const HINTS: readonly string[] = Object.freeze([
  'turn_further', 'turn_smaller', 'hold_still', 'more_light', 'face_in_frame',
  'one_face_only', 'device_camera', 'try_again',
]);

/** The hint as sent, or null when absent or not on the whitelist. */
export function knownHint(h: unknown): string | null {
  return typeof h === 'string' && HINTS.includes(h) ? h : null;
}

export function errorHint(body: unknown): string | null {
  return knownHint(record(body)?.['hint']);
}

export function rejected(reply: RawReply): TransportErr {
  const code = errorCode(reply.body);
  const hint = code ? errorHint(reply.body) : null;
  return err('REJECTED', 'gateway returned ' + reply.status + (code ? ' ' + code : ''), {
    engineCode: code, hint, httpStatus: reply.status,
    retryAfterMs: reply.retryAfterMs, requestId: reply.requestId,
  });
}
export function badShape(reply: RawReply, what: string): TransportErr {
  return err('BAD_RESPONSE', 'response does not match the contract: ' + what,
    { httpStatus: reply.status, requestId: reply.requestId });
}

const ACTIONS: ReadonlySet<string> = new Set<string>(CHALLENGE_ACTIONS);

interface Params {
  readonly params: Record<string, number> | null;
  readonly glow: GlowSchedule | null;
}

/** `params`: finite numbers, plus the one nested key `glow` (a glow schedule). */
function validateParams(v: unknown): Params | 'bad' {
  if (v === undefined || v === null) return { params: null, glow: null };
  const map = record(v);
  if (!map) return 'bad';
  const out: Record<string, number> = {};
  let glow: GlowSchedule | null = null;
  for (const [k, raw] of Object.entries(map)) {
    if (k === 'glow') {
      glow = validateGlow(raw);
      if (!glow) return 'bad';
      continue;
    }
    const n = finite(raw);
    if (n === null) return 'bad';
    out[k] = n;
  }
  return { params: out, glow };
}

const GLOW_STEPS_MAX = 8;
const GLOW_MS_MAX = 60_000;
const msOk = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= GLOW_MS_MAX;
const rgbOk = (v: unknown): boolean => Array.isArray(v) && v.length === 3
  && v.every((c) => Number.isSafeInteger(c) && c >= 0 && c <= 255);

/** Deep copy of a JSON value (plain maps, arrays, strings, finite numbers, booleans, null), else undefined. */
function jsonCopy(v: unknown, depth = 0): unknown {
  if (depth > 8) return undefined;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (Array.isArray(v)) {
    const out = v.map((x) => jsonCopy(x, depth + 1));
    return out.includes(undefined) ? undefined : out;
  }
  const map = record(v);
  if (!map) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(map)) {
    const c = jsonCopy(x, depth + 1);
    if (c === undefined) return undefined;
    out[k] = c;
  }
  return out;
}

/**
 * A glow schedule as sent, or null when malformed. Returns a frozen deep copy of the
 * whole object, unknown keys included, because the scan has to echo it back unchanged
 * for the engine's params_match.
 */
export function validateGlow(v: unknown): GlowSchedule | null {
  const g = record(jsonCopy(v));
  if (!g || typeof g['version'] !== 'string' || !rgbOk(g['neutral'])) return null;
  if (!msOk(g['fade_ms']) || !msOk(g['end_ms'])) return null;
  const steps = g['steps'];
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > GLOW_STEPS_MAX) return null;
  let last = -1;
  for (const raw of steps) {
    const s = record(raw);
    if (!s || typeof s['colour'] !== 'string' || !rgbOk(s['rgb']) || !msOk(s['start_ms'])) return null;
    if ((s['start_ms'] as number) <= last) return null;
    last = s['start_ms'] as number;
  }
  if ((g['end_ms'] as number) <= last) return null;
  return deepFreeze(g) as unknown as GlowSchedule;
}

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object') {
    for (const x of Object.values(v as object)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

function challengeLifeMs(body: Record<string, unknown>): number {
  const issued = finite(body['issued_ms']), expires = finite(body['expires_ms']);
  if (issued === null || expires === null) return DEFAULT_CHALLENGE_LIFE_MS;
  const life = expires - issued;
  return life > 0 ? Math.min(life, DEFAULT_CHALLENGE_LIFE_MS) : DEFAULT_CHALLENGE_LIFE_MS;
}

function subjectPath(subjectId: string): string {
  return '/v2/subjects/' + encodeURIComponent(subjectId);
}

export async function getChallenge(
  cfg: GatewayConfig,
  runSignal: AbortSignal,
  operation: Operation,
  subjectId: string,
): Promise<Transported<Challenge>> {
  const reply = await request(cfg,
    subjectPath(subjectId) + '/challenge?operation=' + encodeURIComponent(operation),
    CHALLENGE_TIMEOUT_MS, runSignal,
    { method: 'GET', headers: { Accept: 'application/json', 'X-CSRF-Token': cfg.csrfToken } });
  if (!reply.ok) return reply;
  const raw = reply.value;
  if (raw.status !== 200) return rejected(raw);
  const body = record(raw.body);
  if (!raw.bodyIsJson) return badShape(raw, 'body is not valid JSON');
  if (!body) return badShape(raw, 'challenge body is not a map');
  const nonce = body['nonce'];
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return badShape(raw, 'nonce is not 32 lowercase hex');
  const action = body['action'];
  if (typeof action !== 'string' || !ACTIONS.has(action)) return badShape(raw, 'action is not in the contract vocabulary');
  const checked = validateParams(body['params']);
  if (checked === 'bad') return badShape(raw, 'params is not a map of finite numbers (and a valid glow)');
  return {
    ok: true, requestId: raw.requestId,
    value: {
      nonce, action: action as ChallengeAction, params: checked.params, glow: checked.glow,
      lifeMs: challengeLifeMs(body),
    },
  };
}

/** One scan as sent: kept so a lost reply can be asked for again without re-running it. */
export interface SentScan {
  readonly op: Operation;
  readonly subjectId: string;
  readonly bytes: Uint8Array;
  readonly idempotencyKey: string;
  readonly precheck: string | null;
}

/**
 * POSTs the msgpack FaceScan. Sending the same bytes with the same Idempotency-Key
 * returns the saved decision (or OPERATION_IN_PROGRESS) rather than running the scan
 * again. HTTP replies come back as-is. Only transport failures are errors here.
 */
export function postScan(
  cfg: GatewayConfig,
  scan: SentScan,
  timeoutMs: number,
  runSignal: AbortSignal,
): Promise<Transported<RawReply>> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/msgpack',
    'Idempotency-Key': scan.idempotencyKey,
    'X-CSRF-Token': cfg.csrfToken,
  };
  if (scan.precheck !== null) headers['X-Facetech-Precheck'] = scan.precheck;
  return request(cfg, subjectPath(scan.subjectId) + '/' + scan.op, timeoutMs, runSignal, {
    method: 'POST', headers, body: scan.bytes as BodyInit,
  });
}

/** Bounded, printable-ASCII JSON for the advisory pre-check header, or null. */
export function precheckHeader(value: Readonly<Record<string, unknown>> | null | undefined): string | null {
  if (!value) return null;
  let text: string;
  try { text = JSON.stringify(value); } catch { return null; }
  text = text.replace(/[^\x20-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return text.length <= PRECHECK_MAX_CHARS ? text : null;
}

export const CAMERA_LABEL_MAX = 64;

/**
 * The page's pre-check plus `camera`, the video track's label (up to CAMERA_LABEL_MAX
 * characters, '' when unknown). A label that would push the header past its limit is
 * shortened or dropped, so it can't crowd out the page's own reading.
 */
export function precheckWithCamera(
  value: Readonly<Record<string, unknown>> | null | undefined,
  label: string,
): string | null {
  const base = value ?? {};
  let camera = Array.from(label.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()).slice(0, CAMERA_LABEL_MAX).join('');
  for (;;) {
    const text = precheckHeader({ ...base, camera });
    if (text !== null || camera === '') return text ?? precheckHeader(value);
    camera = camera.length > 16 ? Array.from(camera).slice(0, Math.floor(camera.length / 2)).join('') : '';
  }
}

export function livenessVerdict(v: unknown): LivenessVerdict {
  const l = record(v);
  if (!l || typeof l['live'] !== 'boolean') return 'unknown';
  if (l['enforced'] !== true) return 'not-enforced';
  return l['live'] === true ? 'passed' : 'failed';
}
