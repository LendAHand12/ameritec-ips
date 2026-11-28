import {
  CAPTURE_MS, CUE_FORWARD, cueTurn, EXPIRY_MARGIN_MS, FACE_LOST_MS, HEAD_SEQUENCE_CAPTURE_MS,
  HEAD_SEQUENCE_FALLBACK, LANDING_MS, READY_TIMEOUT_MS,
  RECHECK_TIMEOUT_MS, SCAN_TIMEOUT_MS, SINGLE_TURN_CAPTURE_MS,
} from '../constants.ts';
import { createGuide, guideStep, instructionOf } from '../challenge/guide.ts';
import { captureSpanMs, captureFrames, encodeFrames, releaseFrames } from '../camera/capture.ts';
import type { RawFrame } from '../camera/capture.ts';
import { openCamera } from '../camera/camera.ts';
import { packScan } from '../encoding/scan.ts';
import {
  badShape, getChallenge, isValidSubjectId, postScan,
  precheckWithCamera, record, rejected, resolveGatewayUrl,
} from '../transport/gateway.ts';
import type { GatewayConfig, RawReply, SentScan, TransportErr, Transported } from '../transport/gateway.ts';
import { codedError, isCodedError } from '../types.ts';
import type {
  CapturePhase, DeviceInfo, EnrollResult, Environment, Failure, FailureCode, FaceProbe,
  FaceSession, FaceSessionOptions, Operation, ScanOptions, ServerReply, SessionEvent, VerifyResult,
} from '../types.ts';
import {
  assertLive, bindLifecycle, createRunController, isCancelled, sleep, withCap,
} from './run.ts';
import type { Run } from './run.ts';
import { replyVerdict } from './verdict.ts';

export function createFaceSession(options: FaceSessionOptions): FaceSession {
  const env = resolveEnvironment(options.env);
  if (typeof options.csrfToken !== 'string' || options.csrfToken === '') {
    throw new Error("csrfToken: the signed-in session's CSRF token is required");
  }
  const cfg: GatewayConfig = {
    base: resolveGatewayUrl(options.gatewayUrl), env, csrfToken: options.csrfToken,
  };
  const video = options.videoElement;
  let disposed = false;

  // Last scan sent, kept for recheck(). A new run, forget() or dispose() drops it.
  let kept: { readonly scan: SentScan; readonly firstFrameAt: number } | null = null;

  // Keyed by run id so a superseded run keeps its own stop reason and its replacement starts clean.
  const stops = new Map<number, Stop>();
  // The recheck in flight, so a second call joins it and dispose() can abort it.
  let rechecking: { readonly promise: Promise<EnrollResult | VerifyResult | null>; readonly ac: AbortController } | null = null;

  const ctl = createRunController({
    onCancel: (run, reason) => { const s = stops.get(run.id); if (s) s.reason ??= reason; },
  });
  const unbind = options.cancelOnHide === false || !env.document || !env.window
    ? null
    : bindLifecycle(env.document, env.window, (reason) => {
      const run = ctl.current();
      if (!run) return;
      // After the upload starts the server may already be deciding. Aborting would only
      // lose its answer, so just release the camera.
      const s = stops.get(run.id);
      if (s?.sent) s.stopCamera?.();
      else ctl.cancel(reason);
    });

  function emit(event: SessionEvent): void {
    try { options.onEvent?.(event); } catch { /* a faulty listener can't break the run */ }
  }

  async function run<T>(op: Operation, rawId: string, scan: ScanOptions | undefined): Promise<T> {
    const result = await runScan(op, rawId, scan);
    emit({ type: 'result', result });
    return result as T;
  }

  async function runScan(
    op: Operation,
    rawId: string,
    scan: ScanOptions | undefined,
  ): Promise<EnrollResult | VerifyResult> {
    if (disposed) return fail(op, 'CANCELLED', 'the session has been disposed', { reason: 'disposed' });
    const subjectId = String(rawId);

    if (!isValidSubjectId(subjectId)) {
      return fail(op, 'INVALID_SUBJECT_ID', 'subject id must match [A-Za-z0-9_-]{1,128}');
    }
    const token = ctl.start(op, subjectId);
    kept = null;
    const stop: Stop = { code: null, reason: null, sent: false, stopCamera: null };
    stops.set(token.id, stop);
    const ac = new AbortController();

    ctl.own(token, () => ac.abort());
    try {
      return await ctl.guard(token, (r) => attempt(r, stop, ac.signal, scan));
    } catch (e) {
      return fail(op, 'INTERNAL', 'unexpected SDK error: ' + (e instanceof Error ? e.name : 'unknown'),
        { sent: stop.sent });
    } finally {
      stops.delete(token.id);
    }
  }

  async function attempt(
    token: Run,
    stop: Stop,
    signal: AbortSignal,
    scan: ScanOptions | undefined,
  ): Promise<EnrollResult | VerifyResult> {
    const op = token.op;
    let frames: RawFrame[] | null = null;
    try {
      emit({ type: 'camera', state: 'opening' });
      const cam = await openCamera(env, video, () => {
        if (!ctl.live(token)) return;
        stop.code = 'CAMERA_ENDED';
        ctl.cancel('camera-ended');
      }, () => ctl.live(token), signal);

      let camStopped = false;
      stop.stopCamera = () => {
        if (camStopped) return;
        camStopped = true;
        cam.stop();
        emit({ type: 'camera', state: 'stopped' });
      };
      if (!ctl.own(token, stop.stopCamera)) {
        assertLive(ctl, token);
      }
      assertLive(ctl, token);
      emit({ type: 'camera', state: 'ready' });
      const cameraLabel = trackLabel(cam.stream);

      const got = await getChallenge(cfg, signal, token.op, token.userId);
      assertLive(ctl, token);
      if (!got.ok) return fromTransport(op, got, 'CHALLENGE_UNAVAILABLE');
      const challenge = got.value;

      const receivedAt = env.now();
      const remaining = (): number => challenge.lifeMs - (env.now() - receivedAt);

      const instruction = instructionOf(challenge);
      emit({ type: 'instruction', instruction });
      await withCap(env, READY_TIMEOUT_MS, () => options.onInstruction?.(instruction));
      assertLive(ctl, token);

      const sequence = challenge.action === 'HEAD_SEQUENCE';
      const singleTurn = challenge.action === 'LOOK_LEFT' || challenge.action === 'LOOK_RIGHT';
      const intervalMs = sequence ? HEAD_SEQUENCE_CAPTURE_MS : singleTurn ? SINGLE_TURN_CAPTURE_MS : CAPTURE_MS;
      if (remaining() < captureSpanMs(intervalMs) + LANDING_MS + EXPIRY_MARGIN_MS) {
        return fail(op, 'CHALLENGE_EXPIRED', 'too little of the challenge window left to record a scan');
      }

      const readProbe = (): FaceProbe | null => {
        try { return options.faceProbe?.() ?? null; } catch { return null; }
      };

      const guide = createGuide(challenge);
      let phase: CapturePhase = 'hold';
      emit({ type: 'phase', phase });
      let faceLostSince = 0;
      let lastCue = '';

      frames = await captureFrames({
        env, video,
        intervalMs,
        onFrame: (index, total, ts) => {
          // Glow offsets are measured from frame 0's capture time.
          if (index === 1) emit({ type: 'capture-start', frame0Ts: ts, glow: instruction.glow });
          emit({ type: 'frame', index, total, ts });
        },
        onTick: (elapsed) => {
          const probe = readProbe();
          if (sequence) {
            const settle = challenge.params?.['settle_ms'] ?? HEAD_SEQUENCE_FALLBACK.settle_ms;
            const change = challenge.params?.['switch_ms'] ?? HEAD_SEQUENCE_FALLBACK.switch_ms;
            const sign = challenge.params?.['first_sign'] ?? HEAD_SEQUENCE_FALLBACK.first_sign;
            const direction = (elapsed < change ? sign : -sign) > 0 ? 'LEFT' : 'RIGHT';
            const text = elapsed <= settle ? CUE_FORWARD : cueTurn(direction);
            if (text !== lastCue) {
              emit({ type: 'action', text, cue: elapsed <= settle ? 'forward' : direction === 'LEFT' ? 'left' : 'right' });
              lastCue = text;
            }
            if (probe?.lost === true) { if (!faceLostSince) faceLostSince = env.now(); } else faceLostSince = 0;
            return;
          }
          if (!singleTurn) guideStep(guide, elapsed, probe?.height ?? null);
          const next: CapturePhase = elapsed < guide.settle ? 'hold' : 'move';
          if (next !== phase) { phase = next; emit({ type: 'phase', phase }); }
          if (!singleTurn) emit({ type: 'guide', phase: guide.phase, progress: guide.progress });

          if (probe?.lost === true) { if (!faceLostSince) faceLostSince = env.now(); } else faceLostSince = 0;
        },
        shouldAbort: () => {
          if (!ctl.live(token)) return stop.code ?? 'CANCELLED';
          if (faceLostSince && env.now() - faceLostSince > FACE_LOST_MS) return 'FACE_LOST';
          return null;
        },
      });
      assertLive(ctl, token);
      const firstFrameAt = frames[0]!.ts;

      emit({ type: 'phase', phase: 'landing' });
      await sleep(env, LANDING_MS, signal);
      assertLive(ctl, token);

      if (remaining() < EXPIRY_MARGIN_MS) {
        return fail(op, 'CHALLENGE_EXPIRED', 'the challenge would expire before the scan arrived');
      }

      const captured = frames;
      const packed = await packScan(
        (quality, longEdge, step) => encodeFrames(env, captured, quality, longEdge, step === 0),
        env.deviceInfo(), env.randomId(), challenge,
      );

      releaseFrames(frames);
      frames = null;
      assertLive(ctl, token);

      const outgoing: SentScan = {
        op, subjectId: token.userId, bytes: packed.bytes,
        idempotencyKey: newIdempotencyKey(env), precheck: precheckWithCamera(scan?.precheck, cameraLabel),
      };
      kept = { scan: outgoing, firstFrameAt };
      stop.sent = true;
      emit({ type: 'uploading', bytes: packed.size });
      const reply = await postScan(cfg, outgoing, SCAN_TIMEOUT_MS, signal);
      assertLive(ctl, token);
      return interpret(outgoing, reply, Math.round(env.now() - firstFrameAt));
    } catch (e) {
      const sent = stop.sent;
      if (isCancelled(e)) {
        return fail(op, stop.code ?? 'CANCELLED', 'the attempt was stopped before it finished',
          { reason: stop.reason ?? 'cancelled', sent });
      }
      if (isCodedError(e)) {
        return fail(op, e.sdkCode, e.message, {
          sent,
          ...(stop.reason !== null ? { reason: stop.reason } : e.sdkCode === 'CANCELLED' ? { reason: 'cancelled' } : {}),
        });
      }
      return fail(op, 'INTERNAL', 'unexpected SDK error: ' + (e instanceof Error ? e.name : 'unknown'), { sent });
    } finally {
      if (frames) releaseFrames(frames);
      frames = null;
    }
  }

  function recheck(): Promise<EnrollResult | VerifyResult | null> {
    if (rechecking) return rechecking.promise;
    const last = kept;
    if (!last || disposed) return Promise.resolve(null);
    const ac = new AbortController();
    const promise = (async () => {
      try {
        const reply = await postScan(cfg, last.scan, RECHECK_TIMEOUT_MS, ac.signal);
        if (disposed) return null;
        return interpret(last.scan, reply, Math.round(env.now() - last.firstFrameAt));
      } finally {
        if ((rechecking as { ac: AbortController } | null)?.ac === ac) rechecking = null;
      }
    })();
    rechecking = { promise, ac };
    return promise;
  }

  return {
    enroll(subjectId, scan) { return run<EnrollResult>('enroll', subjectId, scan); },
    verify(subjectId, scan) { return run<VerifyResult>('verify', subjectId, scan); },
    recheck,
    forget() { kept = null; },
    cancel(reason) { ctl.cancel(reason ?? 'cancelled'); },
    dispose() {
      disposed = true;
      kept = null;
      rechecking?.ac.abort();
      rechecking = null;
      ctl.cancel('disposed');
      unbind?.();
    },
    get busy() { return ctl.current() !== null; },
  };
}

/** One run's stop record: why it ended early and whether its scan reached the network. */
interface Stop {
  code: FailureCode | null;
  reason: string | null;
  sent: boolean;
  /** Releases this run's camera (once), without ending the run. */
  stopCamera: (() => void) | null;
}

const ENGINE_RETRYABLE = new Set([
  'NO_FACE', 'MULTI_FACE', 'LIVENESS_FAIL', 'CHALLENGE_FAIL', 'LOW_QUALITY', 'BUSY',
  'RATE_LIMITED', 'DEPENDENCY_UNAVAILABLE',
]);
const ENGINE_COUNTS_AS_ATTEMPT = new Set([
  'NO_FACE', 'MULTI_FACE', 'LIVENESS_FAIL', 'CHALLENGE_FAIL',
]);

const SDK_RETRYABLE: ReadonlySet<FailureCode> = new Set<FailureCode>([
  'CAMERA_ENDED', 'FACE_LOST', 'CHALLENGE_UNAVAILABLE', 'CHALLENGE_EXPIRED',
  'NETWORK', 'TIMEOUT', 'SCAN_TOO_LARGE',
]);

function fail(
  op: Operation,
  code: FailureCode,
  message: string,
  extra?: Partial<Pick<Failure,
    'engineCode' | 'hint' | 'httpStatus' | 'retryAfterMs' | 'requestId' | 'reason' | 'sent' | 'reply'>>,
): Failure {
  const engineCode = extra?.engineCode ?? null;
  return {
    ok: false, op, code, message,
    sent: extra?.sent ?? false,
    reply: extra?.reply ?? null,
    retryable: engineCode !== null ? ENGINE_RETRYABLE.has(engineCode) : SDK_RETRYABLE.has(code),
    countsAsAttempt: engineCode !== null && ENGINE_COUNTS_AS_ATTEMPT.has(engineCode),
    engineCode,
    hint: extra?.hint ?? null,
    httpStatus: extra?.httpStatus ?? null,
    retryAfterMs: extra?.retryAfterMs ?? null,
    requestId: extra?.requestId ?? null,
    reason: extra?.reason ?? null,
  };
}

function fromTransport(
  op: Operation,
  e: TransportErr,
  rejectedAs: FailureCode,
  sent = false,
  reply: ServerReply | null = null,
): Failure {
  const code: FailureCode = e.kind === 'TIMEOUT' ? 'TIMEOUT'
    : e.kind === 'NETWORK' ? 'NETWORK'
      : e.kind === 'CANCELLED' ? 'CANCELLED'
        : e.kind === 'BAD_RESPONSE' ? 'BAD_RESPONSE'
          : rejectedAs;
  return fail(op, code, e.message, {
    engineCode: e.engineCode, hint: e.hint, httpStatus: e.httpStatus,
    retryAfterMs: e.retryAfterMs, requestId: e.requestId, sent, reply,
  });
}

/**
 * Maps the scan reply to a result. A 200 carries `{ operation, operation_id, accepted,
 * decision, template_id?, replayed?, recording? }`. Errors carry `{ error, hint, request_id }`
 * and no scores, which the server keeps in its trace.
 */
function interpret(
  scan: SentScan,
  transported: Transported<RawReply>,
  elapsedMs: number,
): EnrollResult | VerifyResult {
  const op = scan.op;
  if (!transported.ok) return fromTransport(op, transported, 'ENGINE_REJECTED', true);
  const raw = transported.value;
  const reply: ServerReply = {
    status: raw.status, body: raw.body, retryAfterMs: raw.retryAfterMs, requestId: raw.requestId,
  };
  const refuse = (e: TransportErr): Failure => fromTransport(op, e, 'ENGINE_REJECTED', true, reply);
  if (raw.status !== 200) return refuse(rejected(raw));
  if (!raw.bodyIsJson) return refuse(badShape(raw, 'body is not valid JSON'));
  const body = record(raw.body);
  if (!body) return refuse(badShape(raw, 'body is not a map'));
  const operationId = body['operation_id'];
  const v = replyVerdict(op, body);
  if (!v || typeof operationId !== 'string') {
    return refuse(badShape(raw, 'operation, accepted or operation_id is missing'));
  }
  const base = {
    ok: true as const, subjectId: scan.subjectId, liveness: v.liveness,
    requestId: raw.requestId, operationId, replayed: body['replayed'] === true,
    sent: true as const, reply, elapsedMs,
  };

  if (op === 'enroll') {
    if (!v.accepted || v.refusedCode) {
      return fail(op, 'ENGINE_REJECTED', 'the enrolment was refused', {
        engineCode: v.refusedCode ?? 'ENROLL_REFUSED', hint: v.hint, httpStatus: raw.status,
        requestId: raw.requestId, sent: true, reply,
      });
    }
    if (v.templateId === null) return refuse(badShape(raw, 'template_id is not a non-empty string'));
    return { ...base, op: 'enroll', templateId: v.templateId };
  }

  // A refusal without a code is still a refusal.
  if (!v.accepted) {
    return fail(op, 'ENGINE_REJECTED', 'the verification was refused', {
      engineCode: v.refusedCode ?? 'VERIFY_REFUSED', hint: v.hint, httpStatus: raw.status,
      requestId: raw.requestId, sent: true, reply,
    });
  }
  if (v.match === null) return refuse(badShape(raw, 'decision.match is not a boolean'));
  return { ...base, op: 'verify', authenticated: v.authenticated, match: v.match };
}

/** The video track's label (e.g. the camera's name), '' when the browser hides it. */
function trackLabel(stream: MediaStream): string {
  try {
    const label = stream.getVideoTracks?.()[0]?.label;
    return typeof label === 'string' ? label : '';
  } catch {
    return '';
  }
}

function newIdempotencyKey(env: Environment): string {
  // The gateway takes [A-Za-z0-9_-]{16,128} and scopes the key to the signed-in actor.
  return env.randomId().replace(/[^A-Za-z0-9_-]/g, '');
}

function resolveEnvironment(over: Partial<Environment> | undefined): Environment {
  const g = globalThis as typeof globalThis & {
    navigator?: Navigator; document?: Document; window?: Window;
  };
  const base: Environment = {
    now: () => (typeof performance === 'undefined' ? Date.now() : performance.now()),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    fetch: (...args) => fetch(...args),
    getUserMedia: (constraints) => {
      const md = g.navigator?.mediaDevices;

      if (!md) return Promise.reject(codedError('UNSUPPORTED', 'navigator.mediaDevices is not available'));
      return md.getUserMedia(constraints);
    },
    createCanvas: () => {
      const doc = g.document;
      if (!doc) throw codedError('UNSUPPORTED', 'no document to create a canvas in');
      return doc.createElement('canvas');
    },
    deviceInfo: () => browserDeviceInfo(g),
    randomId: randomHex,
    document: g.document ?? null,
    window: g.window ?? null,
  };
  return over ? { ...base, ...definedOnly(over) } : base;
}

function randomHex(): string {
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw codedError('UNSUPPORTED', 'no secure random source in this browser');
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function definedOnly(over: Partial<Environment>): Partial<Environment> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(over)) if (v !== undefined) out[k] = v;
  return out as Partial<Environment>;
}

function browserDeviceInfo(g: { navigator?: Navigator; window?: Window }): DeviceInfo {
  return {
    user_agent: g.navigator?.userAgent ?? '',
    screen: {
      w: Math.round(g.window?.innerWidth ?? 0),
      h: Math.round(g.window?.innerHeight ?? 0),
    },
    tz_offset: new Date().getTimezoneOffset(),
  };
}
