// Session tests against a fake Environment (clock, fetch, camera, canvas). No DOM or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFaceSession, CUE_FORWARD, cueTurn, replyVerdict } from '../src/index.ts';
import type { FaceSession, FaceSessionOptions, SessionEvent } from '../src/index.ts';

// JPEG SOI and EOI markers, the smallest frame buildFaceScan accepts.
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const NONCE = 'a'.repeat(32);

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

interface Harness {
  session: FaceSession;
  events: SessionEvent[];
  calls: { url: string; init: RequestInit }[];
  tracks: FakeTrack[];
  video: FakeVideo;
  run<T>(p: Promise<T>): Promise<T>;
}

interface FakeTrack {
  label: string;
  stopped: boolean;
  fire(): void;
  addEventListener(t: string, fn: () => void): void;
  removeEventListener(t: string, fn: () => void): void;
  stop(): void;
}

interface FakeVideo {
  srcObject: unknown;
  videoWidth: number;
  videoHeight: number;
  readonly currentTime: number;
  frozen: boolean;
  play(): Promise<void>;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const challenge = (): Response => json(200, { nonce: NONCE, action: 'LOOK_LEFT', params: { settle_ms: 1600 } });
const verified = (): Response => json(200, {
  operation: 'verify', operation_id: 'op-1', accepted: true,
  decision: { match: true, liveness: { live: true, enforced: true }, pad: { outcome: 'live' } },
});

/** Answers the challenge GET itself and hands scan POSTs to `scan`. */
function gateway(scan: Handler = () => verified()): Handler {
  return (url, init) => (url.includes('/challenge') ? challenge() : scan(url, init));
}

function harness(opts: {
  fetch?: Handler;
  play?: () => Promise<void>;
  frozen?: boolean;
  onEvent?: (e: SessionEvent, h: Harness) => void;
  probe?: FaceSessionOptions['faceProbe'];
  env?: FaceSessionOptions['env'];
} = {}): Harness {
  // Timers fire in time order whenever the program is otherwise idle.
  let now = 1000;
  let seq = 0;
  const timers: { id: number; at: number; fn: () => void }[] = [];
  const calls: Harness['calls'] = [];
  const tracks: FakeTrack[] = [];
  const events: SessionEvent[] = [];

  const video: FakeVideo = {
    srcObject: null, videoWidth: 640, videoHeight: 480, frozen: !!opts.frozen,
    get currentTime() { return this.frozen ? 0 : now / 1000; },
    play: opts.play ?? (() => Promise.resolve()),
  };

  function track(): FakeTrack {
    const listeners = new Set<() => void>();
    const t: FakeTrack = {
      label: 'Fake Camera', stopped: false,
      fire() { for (const fn of [...listeners]) fn(); },
      addEventListener(_t, fn) { listeners.add(fn); },
      removeEventListener(_t, fn) { listeners.delete(fn); },
      stop() { t.stopped = true; },
    };
    tracks.push(t);
    return t;
  }

  function canvas(): HTMLCanvasElement {
    return {
      width: 0, height: 0,
      getContext: () => ({ drawImage() { /* pixels are not needed */ } }),
      toBlob(cb: (b: Blob | null) => void) { setImmediate(() => cb(new Blob([JPEG]))); },
      toDataURL: () => 'data:image/jpeg;base64,/9j/2Q==',
    } as unknown as HTMLCanvasElement;
  }

  const handler = opts.fetch ?? gateway();
  const fetchFake = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const signal = init.signal;
    if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
    return new Promise<Response>((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      Promise.resolve(handler(url, init)).then(resolve, reject);
    });
  }) as typeof fetch;

  const h = {} as Harness;
  const session = createFaceSession({
    videoElement: video as unknown as HTMLVideoElement,
    csrfToken: 'csrf',
    ...(opts.probe ? { faceProbe: opts.probe } : {}),
    onEvent: (e) => { events.push(e); opts.onEvent?.(e, h); },
    env: {
      now: () => now,
      setTimeout: (fn, ms) => { const id = ++seq; timers.push({ id, at: now + Math.max(0, ms), fn }); return id; },
      clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
      fetch: fetchFake,
      getUserMedia: async () => {
        const t = track();
        return { getTracks: () => [t], getVideoTracks: () => [t] } as unknown as MediaStream;
      },
      createCanvas: canvas,
      deviceInfo: () => ({ user_agent: 'test', screen: { w: 1, h: 1 }, tz_offset: 0 }),
      randomId: () => (++seq).toString(16).padStart(32, '0'),
      document: null,
      window: null,
      ...opts.env,
    },
  });

  async function run<T>(p: Promise<T>): Promise<T> {
    let done = false;
    p.then(() => { done = true; }, () => { done = true; });
    for (let idle = 0; !done && idle < 50;) {
      await new Promise((r) => setImmediate(r));
      if (done) break;
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = timers.shift();
      if (!next) { idle++; continue; }
      idle = 0;
      now = Math.max(now, next.at);
      next.fn();
    }
    if (!done) throw new Error('the run never finished');
    return p;
  }

  Object.assign(h, { session, events, calls, tracks, video, run });
  return h;
}

const scanPosts = (h: Harness) => h.calls.filter((c) => c.init.method === 'POST');

test('success: a verified reply parses to an authenticated result', async () => {
  const h = harness();
  const r = await h.run(h.session.verify('user-1'));
  assert.equal(r.ok, true);
  assert.ok(r.ok && r.op === 'verify');
  if (!r.ok) return;
  assert.equal(r.authenticated, true);
  assert.equal(r.match, true);
  assert.equal(r.liveness, 'passed');
  assert.equal(r.operationId, 'op-1');
  assert.equal(scanPosts(h).length, 1);
  assert.ok(h.tracks.every((t) => t.stopped), 'the camera is released');
  const frames = h.events.filter((e) => e.type === 'frame');
  assert.equal(frames.length, 12);
});

test('refusal: an engine refusal in a 200 is ENGINE_REJECTED with its code and hint', async () => {
  const h = harness({
    fetch: gateway(() => json(200, {
      operation: 'verify', operation_id: 'op-2', accepted: false,
      decision: { error: 'LIVENESS_FAIL', hint: 'hold_still' },
    })),
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.code, 'ENGINE_REJECTED');
  assert.equal(r.engineCode, 'LIVENESS_FAIL');
  assert.equal(r.hint, 'hold_still');
  assert.equal(r.sent, true);
  assert.equal(r.countsAsAttempt, true);
});

test('refusal: a verify no-match (422 LIVENESS_FAIL, hint try_again) is a counted, retryable refusal', async () => {
  const h = harness({
    fetch: gateway(() => json(422, { error: 'LIVENESS_FAIL', hint: 'try_again', request_id: 'req-12345678' })),
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.code, 'ENGINE_REJECTED');
  assert.equal(r.engineCode, 'LIVENESS_FAIL');
  assert.equal(r.hint, 'try_again');
  assert.equal(r.httpStatus, 422);
  assert.equal(r.retryable, true);
  assert.equal(r.countsAsAttempt, true);
  assert.equal(r.sent, true);
  assert.equal(r.reply?.status, 422);
});

test('refusal: any non-200 error envelope is a generic refusal carrying its code', async () => {
  for (const [status, code] of [[429, 'TOO_MANY_ATTEMPTS'], [403, 'SOME_FUTURE_CODE'], [200, undefined]] as const) {
    const h = harness({
      fetch: gateway(() => (code
        ? json(status, { error: code, hint: null, request_id: 'req-12345678' }, { 'Retry-After': '30' })
        : json(200, { operation: 'verify', operation_id: 'op-3', accepted: false, decision: { match: false } }))),
    });
    const r = await h.run(h.session.verify('user-1'));
    if (code) {
      assert.equal(r.ok, false);
      if (r.ok) return;
      assert.equal(r.code, 'ENGINE_REJECTED');
      assert.equal(r.engineCode, code);
      assert.equal(r.httpStatus, status);
      assert.equal(r.retryAfterMs, 30_000);
      assert.equal(r.sent, true);
    } else {
      assert.equal(r.ok, false);
      assert.ok(!r.ok && r.code === 'ENGINE_REJECTED' && r.engineCode === 'VERIFY_REFUSED');
    }
  }
});

test('refusal: accepted:false with no code is ENGINE_REJECTED', async () => {
  for (const decision of [{ match: false }, { match: true, liveness: { live: true, enforced: true }, pad: { outcome: 'live' } }, {}]) {
    const h = harness({
      fetch: gateway(() => json(200, { operation: 'verify', operation_id: 'op-4', accepted: false, decision })),
    });
    const r = await h.run(h.session.verify('user-1'));
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.code, 'ENGINE_REJECTED');
    assert.equal(r.engineCode, 'VERIFY_REFUSED');
    assert.equal(r.retryable, false);
    assert.equal(r.countsAsAttempt, false);
    assert.equal(r.sent, true);
    assert.equal(r.reply?.status, 200);
  }
});

test('verdict: the session authenticates when replyVerdict does', async () => {
  const LIVE = { liveness: { live: true, enforced: true }, pad: { outcome: 'live' } };
  const decisions: Record<string, unknown>[] = [
    { ...LIVE, match: true },
    { ...LIVE, match: false },
    { ...LIVE, match: true, pad: { outcome: 'spoof' } },
    { ...LIVE, match: true, pad: null },
    { ...LIVE, match: true, liveness: { live: true, enforced: false } },
    { ...LIVE, match: true, liveness: { live: false, enforced: true } },
    { ...LIVE, match: true, liveness: { live: 'yes', enforced: true } },
    { match: true },
  ];
  for (const accepted of [true, false]) {
    for (const decision of decisions) {
      const body = { operation: 'verify', operation_id: 'op-5', accepted, decision };
      const h = harness({ fetch: gateway(() => json(200, body)) });
      const r = await h.run(h.session.verify('user-1'));
      const v = replyVerdict('verify', body);
      assert.ok(v);
      assert.equal(r.ok && r.op === 'verify' && r.authenticated, v.authenticated, JSON.stringify(body));
      assert.equal(r.ok, accepted, JSON.stringify(body));
    }
  }
});

test('cancel during capture: CANCELLED, nothing sent, camera stopped', async () => {
  const h = harness({
    onEvent: (e, hh) => { if (e.type === 'frame' && e.index === 3) hh.session.cancel('user-stop'); },
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.code, 'CANCELLED');
  assert.equal(r.reason, 'user-stop');
  assert.equal(r.sent, false);
  assert.equal(scanPosts(h).length, 0);
  assert.ok(h.tracks.every((t) => t.stopped));
  assert.equal(h.session.busy, false);
});

test('supersede: a second run cancels the first, which keeps its own reason', async () => {
  let second: Promise<unknown> | null = null;
  const h = harness({
    onEvent: (e, hh) => {
      if (!second && e.type === 'frame' && e.index === 2) second = hh.session.verify('user-2');
    },
  });
  const first = await h.run(h.session.verify('user-1'));
  assert.ok(second);
  const next = await h.run(second as Promise<Awaited<ReturnType<FaceSession['verify']>>>);
  assert.equal(first.ok, false);
  if (first.ok) return;
  assert.equal(first.code, 'CANCELLED');
  assert.equal(first.reason, 'superseded');
  assert.equal(next.ok, true);
  assert.equal(scanPosts(h).length, 1);
  assert.ok(scanPosts(h)[0]!.url.includes('/v2/subjects/user-2/verify'));
});

test('per-run stop code: CAMERA_ENDED on one run does not leak into the next', async () => {
  let ended = false;
  const h = harness({
    onEvent: (e, hh) => {
      if (!ended && e.type === 'frame' && e.index === 4) { ended = true; hh.tracks.at(-1)!.fire(); }
    },
  });
  const first = await h.run(h.session.verify('user-1'));
  assert.ok(!first.ok && first.code === 'CAMERA_ENDED' && first.reason === 'camera-ended', JSON.stringify(first));

  const h2cancel = h.session.verify('user-1');
  h.session.cancel('user-stop');
  const second = await h.run(h2cancel);
  assert.ok(!second.ok);
  if (second.ok) return;
  assert.equal(second.code, 'CANCELLED');
  assert.equal(second.reason, 'user-stop');
});

test('dispose during capture: CANCELLED (disposed), nothing sent, later runs refused', async () => {
  const h = harness({
    onEvent: (e, hh) => { if (e.type === 'frame' && e.index === 5) hh.session.dispose(); },
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok);
  if (r.ok) return;
  assert.equal(r.code, 'CANCELLED');
  assert.equal(r.reason, 'disposed');
  assert.equal(r.sent, false);
  assert.equal(scanPosts(h).length, 0);
  assert.ok(h.tracks.every((t) => t.stopped));
  const after = await h.run(h.session.verify('user-1'));
  assert.ok(!after.ok && after.code === 'CANCELLED');
});

test('recheck: one request in flight at a time, and dispose() aborts it', async () => {
  let posts = 0;
  let hang = false;
  const h = harness({
    fetch: gateway(() => {
      posts++;
      if (!hang) return json(503, { error: 'DEPENDENCY_UNAVAILABLE', hint: null });
      return new Promise<Response>(() => { /* hangs until aborted */ });
    }),
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok && r.sent === true);
  hang = true;
  const a = h.session.recheck();
  const b = h.session.recheck();
  assert.equal(a, b, 'a second call joins the first');
  await new Promise((res) => setImmediate(res));
  assert.equal(posts, 2);
  const [first, again] = scanPosts(h);
  assert.equal(
    (again!.init.headers as Record<string, string>)['Idempotency-Key'],
    (first!.init.headers as Record<string, string>)['Idempotency-Key'],
    'the same Idempotency-Key',
  );
  h.session.dispose();
  assert.equal(again!.init.signal?.aborted, true);
  assert.equal(await a, null);
  assert.equal(await h.session.recheck(), null);
});

test('play() rejected by autoplay policy: CAMERA_UNAVAILABLE, camera released', async () => {
  const h = harness({
    play: () => Promise.reject(Object.assign(new Error('autoplay'), { name: 'NotAllowedError' })),
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok);
  if (r.ok) return;
  assert.equal(r.code, 'CAMERA_UNAVAILABLE');
  assert.match(r.message, /blocked/);
  assert.ok(h.tracks.every((t) => t.stopped));
  assert.equal(h.calls.length, 0, 'no challenge is fetched without a picture');
});

test('frozen video (size but no new frames): CAMERA_UNAVAILABLE before capture', async () => {
  const h = harness({ frozen: true });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok);
  if (r.ok) return;
  assert.equal(r.code, 'CAMERA_UNAVAILABLE');
  assert.match(r.message, /advance/);
  assert.equal(h.events.filter((e) => e.type === 'frame').length, 0);
});

test('frames stop advancing mid-capture: CAMERA_ENDED, nothing sent', async () => {
  const h = harness({
    onEvent: (e, hh) => { if (e.type === 'frame' && e.index === 3) hh.video.frozen = true; },
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok && r.code === 'CAMERA_ENDED' && r.sent === false);
});

test('face probe: a face lost for longer than FACE_LOST_MS ends the capture with FACE_LOST', async () => {
  let lost = false;
  const h = harness({
    probe: () => ({ height: null, lost }),
    onEvent: (e) => { if (e.type === 'frame' && e.index === 2) lost = true; },
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok && r.code === 'FACE_LOST' && r.sent === false && r.retryable === true);
  assert.equal(scanPosts(h).length, 0);
});

test('unexpected errors are INTERNAL, and a missing platform piece is UNSUPPORTED', async () => {
  const boom = harness({ env: { deviceInfo: () => { throw new TypeError('boom'); } } });
  const r = await boom.run(boom.session.verify('user-1'));
  assert.ok(!r.ok && r.code === 'INTERNAL' && r.sent === false);

  // Node has a navigator but no mediaDevices.
  const noCamera = harness({ env: { getUserMedia: undefined as never } });
  const u = await noCamera.run(noCamera.session.verify('user-1'));
  assert.ok(!u.ok && u.code === 'UNSUPPORTED', JSON.stringify(u));
});

/** A fake document and window whose tab can be hidden or unloaded. */
function lifecycle() {
  const listeners = new Map<string, Set<() => void>>();
  const target = {
    addEventListener(t: string, fn: () => void) { (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(fn); },
    removeEventListener(t: string, fn: () => void) { listeners.get(t)?.delete(fn); },
  };
  const doc = { ...target, hidden: false };
  const fire = (t: string): void => { for (const fn of [...listeners.get(t) ?? []]) fn(); };
  return {
    env: { document: doc as unknown as Document, window: target as unknown as Window },
    hide() { doc.hidden = true; fire('visibilitychange'); },
    pagehide() { fire('pagehide'); },
  };
}

test('hidden tab before the scan is sent: CANCELLED (hidden), nothing sent', async () => {
  const tab = lifecycle();
  const h = harness({
    env: tab.env,
    onEvent: (e) => { if (e.type === 'frame' && e.index === 4) tab.hide(); },
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok && r.code === 'CANCELLED' && r.reason === 'hidden' && r.sent === false, JSON.stringify(r));
  assert.equal(scanPosts(h).length, 0);
  assert.ok(h.tracks.every((t) => t.stopped));
});

test('hidden tab or pagehide once the scan is sent: the request finishes, the camera stops', async () => {
  for (const interrupt of ['hide', 'pagehide'] as const) {
    const tab = lifecycle();
    let stoppedBeforeReply = false;
    let h: Harness | null = null;
    h = harness({
      env: tab.env,
      fetch: gateway((_url, init) => {
        tab[interrupt]();
        stoppedBeforeReply = h!.tracks.every((t) => t.stopped);
        assert.equal(init.signal?.aborted, false, 'the sent request is not aborted');
        return verified();
      }),
    });
    const r = await h.run(h.session.verify('user-1'));
    assert.ok(r.ok && r.op === 'verify' && r.authenticated, interrupt + ' ' + JSON.stringify(r));
    assert.equal(stoppedBeforeReply, true, 'the camera stops at once');
    assert.equal(h.events.filter((e) => e.type === 'camera' && e.state === 'stopped').length, 1);
    assert.equal(h.events.filter((e) => e.type === 'result').length, 1);
    assert.equal(scanPosts(h).length, 1);
    assert.equal(h.session.busy, false);
  }
});

test('hidden tab while a sent scan fails on the network: the failure still says sent', async () => {
  const tab = lifecycle();
  const h = harness({
    env: tab.env,
    fetch: gateway(() => { tab.hide(); return Promise.reject(new TypeError('offline')); }),
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok && r.code === 'NETWORK' && r.sent === true && r.reason === null, JSON.stringify(r));
  assert.equal(await h.run(h.session.recheck().then((x) => x?.ok ?? null)), false, 'the scan is kept for recheck');
});

test('HEAD_SEQUENCE action events carry a structured cue with their sentence', async () => {
  const h = harness({
    fetch: (url) => (url.includes('/challenge')
      ? json(200, { nonce: NONCE, action: 'HEAD_SEQUENCE', params: { settle_ms: 1500, switch_ms: 4500, first_sign: -1 } })
      : verified()),
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.equal(r.ok, true);
  const actions = h.events.flatMap((e) => (e.type === 'action' ? [e] : []));
  assert.deepEqual(actions.map((a) => a.cue), ['forward', 'right', 'left']);
  assert.deepEqual(actions.map((a) => a.text), [CUE_FORWARD, cueTurn('RIGHT'), cueTurn('LEFT')]);
  assert.equal(cueTurn('LEFT'), 'Turn your head to your left. Then hold.');
  assert.equal(cueTurn('RIGHT'), 'Turn your head to your right. Then hold.');
});

test('single turn: phase events mark the hold and the turn, and no height guide is sent', async () => {
  for (const action of ['LOOK_LEFT', 'LOOK_RIGHT'] as const) {
    let firstFrame = 0;
    const h = harness({
      fetch: (url) => (url.includes('/challenge')
        ? json(200, { nonce: NONCE, action, params: { settle_ms: 2500, target: 0.4 } })
        : verified()),
      probe: () => ({ height: 0.5, lost: false }),
      onEvent: (e) => { if (e.type === 'frame' && e.index === 1) firstFrame = e.ts; },
    });
    const r = await h.run(h.session.verify('user-1'));
    assert.equal(r.ok, true);
    assert.equal(h.events.filter((e) => e.type === 'guide').length, 0);
    const phases = h.events.flatMap((e) => (e.type === 'phase' ? [e.phase] : []));
    assert.deepEqual(phases, ['hold', 'move', 'landing']);
    const frames = h.events.flatMap((e) => (e.type === 'frame' ? [e.ts - firstFrame] : []));
    const moveAt = h.events.findIndex((e) => e.type === 'phase' && e.phase === 'move');
    const before = h.events.slice(0, moveAt).filter((e) => e.type === 'frame').length;
    assert.ok(before >= 4, 'frames 0-3 are taken in the hold');
    assert.ok(frames.slice(0, 4).every((t) => t <= 2500));
  }
});

test('MOVE_CLOSER keeps its height guide', async () => {
  const h = harness({
    fetch: (url) => (url.includes('/challenge')
      ? json(200, { nonce: NONCE, action: 'MOVE_CLOSER', params: { settle_ms: 1600, target: 0.3 } })
      : verified()),
    probe: () => ({ height: 0.5, lost: false }),
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.equal(r.ok, true);
  assert.ok(h.events.some((e) => e.type === 'guide'));
});

test('a locked-out verify refused at the challenge is TOO_MANY_ATTEMPTS with its wait, not a network error', async () => {
  for (const [header, waitMs] of [['30', 30_000], ['900', 900_000], ['86400', 900_000]] as const) {
    const h = harness({
      fetch: (url) => (url.includes('/challenge')
        ? json(429, { error: 'TOO_MANY_ATTEMPTS', retry_after: Number(header) }, { 'Retry-After': header })
        : verified()),
    });
    const r = await h.run(h.session.verify('user-1'));
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.code, 'CHALLENGE_UNAVAILABLE');
    assert.equal(r.engineCode, 'TOO_MANY_ATTEMPTS');
    assert.equal(r.httpStatus, 429);
    assert.equal(r.retryAfterMs, waitMs);
    assert.equal(r.retryable, false);
    assert.equal(r.sent, false);
    assert.equal(scanPosts(h).length, 0);
  }
});

test('a busy refusal at the challenge keeps the short Retry-After cap', async () => {
  const h = harness({
    fetch: (url) => (url.includes('/challenge')
      ? json(503, { error: 'BUSY' }, { 'Retry-After': '900' })
      : verified()),
  });
  const r = await h.run(h.session.verify('user-1'));
  assert.ok(!r.ok && r.engineCode === 'BUSY' && r.retryAfterMs === 60_000);
});
