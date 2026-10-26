import { CAPTURE_MS, FRAME_COUNT, GUIDE_TICK_MS, JPEG_STEPS, LONG_EDGE } from '../constants.ts';
import { codedError } from '../types.ts';
import type { EncodedFrame, Environment, FailureCode } from '../types.ts';
import { b64ToBytes } from '../encoding/msgpack.ts';

export interface RawFrame {
  readonly canvas: HTMLCanvasElement;
  readonly ts: number;
  jpeg0: Uint8Array | null;
  /** The first-step JPEG being encoded in the background (canvas.toBlob), if any. */
  pending: Promise<void> | null;
}

/** Consecutive frames with an unchanged video.currentTime before capture calls the camera dead. */
const STALL_FRAMES = 2;

export interface CaptureDeps {
  readonly intervalMs?: number | undefined;
  readonly env: Environment;
  readonly video: HTMLVideoElement;

  /** Called right after frame `index` (1-based) is grabbed, with its capture time `ts`. */
  readonly onFrame: (index: number, total: number, ts: number) => void;

  readonly onTick: (elapsedMs: number) => void;

  readonly shouldAbort: () => FailureCode | null;
}

export const captureSpanMs = (intervalMs: number = CAPTURE_MS): number => (FRAME_COUNT - 1) * intervalMs;
export const CAPTURE_SPAN_MS = captureSpanMs();

export async function captureFrames(deps: CaptureDeps): Promise<RawFrame[]> {
  const { env, video } = deps;
  const frames: RawFrame[] = [];

  const scratch = env.createCanvas();
  let firstTs = 0;
  let lastTime: number | null = null;
  let stalls = 0;
  try {
    for (let i = 0; i < FRAME_COUNT; i++) {
      abortIfAsked(deps);
      const t0 = env.now();
      // A stalled element keeps returning the same picture. Stop rather than send copies.
      const t = video.currentTime;
      if (Number.isFinite(t)) {
        stalls = lastTime !== null && t === lastTime ? stalls + 1 : 0;
        lastTime = t;
        if (stalls >= STALL_FRAMES) throw codedError('CAMERA_ENDED', 'camera frames stopped advancing');
      }
      const frame = grabFrame(env, video, scratch);
      frames.push(frame);
      if (i === 0) firstTs = frame.ts;
      deps.onFrame(i + 1, FRAME_COUNT, frame.ts);
      deps.onTick(env.now() - firstTs);

      // Start encoding the first ladder step in the background without holding up the loop.
      const [q0, edge0] = JPEG_STEPS[0]!;
      frame.pending = jpegOf(env, frame.canvas, q0, edge0)
        .then((bytes) => { if (frame.canvas.width) frame.jpeg0 = bytes; }, () => { /* re-encoded later */ });

      if (i === FRAME_COUNT - 1) break;
      await waitOutGap(deps, firstTs, t0);
    }
  } catch (e) {
    releaseFrames(frames);
    throw e;
  } finally {
    releaseCanvas(scratch);
  }
  return frames;
}

function abortIfAsked(deps: CaptureDeps): void {
  const code = deps.shouldAbort();
  if (code) throw codedError(code, 'capture stopped: ' + code);
}

async function waitOutGap(deps: CaptureDeps, firstTs: number, frameStart: number): Promise<void> {
  const { env } = deps;
  const until = frameStart + (deps.intervalMs ?? CAPTURE_MS);
  for (;;) {
    const left = until - env.now();
    if (left <= 0) return;
    await new Promise<void>((resolve) => { env.setTimeout(resolve, Math.min(left, GUIDE_TICK_MS)); });
    abortIfAsked(deps);
    deps.onTick(env.now() - firstTs);
  }
}

function grabFrame(env: Environment, video: HTMLVideoElement, scratch: HTMLCanvasElement): RawFrame {
  const vw = video.videoWidth || 640, vh = video.videoHeight || 480;
  const scale = Math.min(1, LONG_EDGE / Math.max(vw, vh));
  const w = Math.max(2, Math.round(vw * scale)), h = Math.max(2, Math.round(vh * scale));
  scratch.width = w; scratch.height = h;
  draw2d(scratch).drawImage(video, 0, 0, w, h);
  const keeper = env.createCanvas();
  keeper.width = w; keeper.height = h;
  draw2d(keeper).drawImage(scratch, 0, 0);
  return { canvas: keeper, ts: env.now(), jpeg0: null, pending: null };
}

function draw2d(cv: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = cv.getContext('2d');

  if (!ctx) throw codedError('CAMERA_UNAVAILABLE', 'no 2d canvas context');
  return ctx;
}

/**
 * JPEG bytes of a canvas. canvas.toBlob encodes off the main thread where the browser
 * can, so a capture's timers are not held up; toDataURL is the fallback.
 */
export async function jpegOf(
  env: Environment,
  source: HTMLCanvasElement,
  quality: number,
  longEdge: number,
): Promise<Uint8Array> {
  let cv = source;
  let scaled: HTMLCanvasElement | null = null;
  if (Math.max(cv.width, cv.height) > longEdge) {
    const s = longEdge / Math.max(cv.width, cv.height);
    scaled = env.createCanvas();
    scaled.width = Math.max(2, Math.round(cv.width * s));
    scaled.height = Math.max(2, Math.round(cv.height * s));
    draw2d(scaled).drawImage(cv, 0, 0, scaled.width, scaled.height);
    cv = scaled;
  }
  try {
    if (typeof cv.toBlob === 'function') {
      const target = cv;
      const blob = await new Promise<Blob | null>((resolve) => {
        try { target.toBlob(resolve, 'image/jpeg', quality); } catch { resolve(null); }
      });
      if (blob) return new Uint8Array(await blob.arrayBuffer());
    }
    const url = cv.toDataURL('image/jpeg', quality);
    const comma = url.indexOf(',');
    if (comma < 0) throw codedError('CAMERA_UNAVAILABLE', 'canvas produced no JPEG');
    return b64ToBytes(url.slice(comma + 1));
  } finally {
    if (scaled) releaseCanvas(scaled);
  }
}

export async function encodeFrames(
  env: Environment,
  frames: readonly RawFrame[],
  quality: number,
  longEdge: number,
  usePre: boolean,
): Promise<EncodedFrame[]> {
  const out: EncodedFrame[] = [];
  for (const f of frames) {
    if (usePre && f.pending) await f.pending;
    out.push(usePre && f.jpeg0
      ? { bytes: f.jpeg0, ts: f.ts }
      : { bytes: await jpegOf(env, f.canvas, quality, longEdge), ts: f.ts });
  }
  return out;
}

function releaseCanvas(cv: HTMLCanvasElement): void {
  try { cv.width = 0; cv.height = 0; } catch {                                    }
}

export function releaseFrames(frames: readonly RawFrame[]): void {
  for (const f of frames) { f.jpeg0 = null; f.pending = null; releaseCanvas(f.canvas); }
}
