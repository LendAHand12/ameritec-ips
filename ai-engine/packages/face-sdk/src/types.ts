export type Operation = 'enroll' | 'verify';

export const CHALLENGE_ACTIONS = ['MOVE_CLOSER', 'LOOK_LEFT', 'LOOK_RIGHT', 'HEAD_SEQUENCE'] as const;
export type ChallengeAction = (typeof CHALLENGE_ACTIONS)[number];

export type Rgb = readonly [number, number, number];

export interface GlowStep {
  readonly colour: string;
  readonly rgb: Rgb;
  /** Offset from frame 0's capture time (the `capture-start` event's frame0Ts). */
  readonly start_ms: number;
}

/**
 * The colour schedule of a glow challenge (engine checks/glow.py), as the gateway sent it
 * in `params.glow`. The scan echoes it back unchanged. Each `*_ms` is an offset from
 * frame 0's capture time. The page only displays it; the engine does the judging.
 */
export interface GlowSchedule {
  readonly version: string;
  readonly neutral: Rgb;
  readonly fade_ms: number;
  readonly steps: readonly GlowStep[];
  readonly end_ms: number;
}

export interface Challenge {
  readonly nonce: string;
  readonly action: ChallengeAction;
  /** The numeric parameters. A glow schedule arrives as `glow`, not in here. */
  readonly params: Readonly<Record<string, number>> | null;
  /** `params.glow` under CHALLENGE_POLICY=single-turn-glow-v2, else null. */
  readonly glow?: GlowSchedule | null;
  readonly lifeMs: number;
}

export interface DeviceInfo {
  readonly user_agent: string;
  readonly screen: { readonly w: number; readonly h: number };
  readonly tz_offset: number;
}

export interface EncodedFrame { readonly bytes: Uint8Array; readonly ts: number }

export type FailureCode =
  | 'INVALID_SUBJECT_ID'
  | 'CAMERA_DENIED'
  | 'CAMERA_UNAVAILABLE'
  | 'CAMERA_ENDED'
  | 'CANCELLED'
  | 'FACE_LOST'
  | 'CHALLENGE_UNAVAILABLE'
  | 'CHALLENGE_EXPIRED'
  | 'SCAN_TOO_LARGE'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'BAD_RESPONSE'
  | 'ENGINE_REJECTED'
  /** This browser lacks something the SDK needs (a secure random source, a document, the camera API). */
  | 'UNSUPPORTED'
  /** An unexpected error inside the SDK; `sent` still says whether the scan reached the network. */
  | 'INTERNAL';

/** The gateway's reply to a scan POST, as received. */
export interface ServerReply {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfterMs: number | null;
  readonly requestId: string | null;
}

export interface Failure {
  readonly ok: false;
  readonly op: Operation;
  readonly code: FailureCode;
  /** True once the scan reached the network, in which case the server may have decided it. */
  readonly sent: boolean;
  /** The scan POST's reply, when one arrived. */
  readonly reply: ServerReply | null;
  readonly message: string;
  readonly retryable: boolean;
  readonly countsAsAttempt: boolean;
  readonly engineCode: string | null;
  /** Server capture advice (`HINTS`) for a refused scan, else null. */
  readonly hint: string | null;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;
  readonly requestId: string | null;
  readonly reason: string | null;
}

export type LivenessVerdict = 'passed' | 'failed' | 'not-enforced' | 'unknown';

interface SuccessBase {
  readonly ok: true;
  readonly subjectId: string;
  readonly liveness: LivenessVerdict;
  readonly requestId: string | null;
  readonly operationId: string;
  /** The gateway answered from its saved decision for this Idempotency-Key. */
  readonly replayed: boolean;
  readonly sent: true;
  readonly reply: ServerReply;
  readonly elapsedMs: number;
}
export interface EnrollSuccess extends SuccessBase {
  readonly op: 'enroll';
  readonly templateId: string;
}
export interface VerifySuccess extends SuccessBase {
  readonly op: 'verify';
  /**
   * Grant access on this field alone. It is true when the face matched and the server
   * enforced liveness and presentation-attack detection, and both passed.
   */
  readonly authenticated: boolean;
  readonly match: boolean;
}
export type EnrollResult = EnrollSuccess | Failure;
export type VerifyResult = VerifySuccess | Failure;

export interface Instruction {
  readonly action: ChallengeAction;
  readonly settleMs: number;
  readonly target: number | null;
  readonly oval: { readonly from: number; readonly to: number };
  /** The glow schedule to show during capture, or null (no glow). */
  readonly glow: GlowSchedule | null;
}

export type CapturePhase = 'hold' | 'move' | 'landing';

/** What an `action` sentence asks for, so a page can show it without matching the English. */
export type ActionCue = 'forward' | 'left' | 'right';

export type SessionEvent =
  | { readonly type: 'action'; readonly text: string; readonly cue: ActionCue }
  | { readonly type: 'camera'; readonly state: 'opening' | 'ready' | 'stopped' }
  | { readonly type: 'instruction'; readonly instruction: Instruction }
  | { readonly type: 'phase'; readonly phase: CapturePhase }
  /** `ts` is the frame's capture time from env.now(), as sent in ts_ms. */
  | { readonly type: 'frame'; readonly index: number; readonly total: number; readonly ts: number }
  /**
   * Frame 0 was just captured at `frame0Ts`, on the same clock as the frames
   * (performance.now() unless env.now is replaced). Glow `*_ms` offsets start here.
   */
  | { readonly type: 'capture-start'; readonly frame0Ts: number; readonly glow: GlowSchedule | null }
  | { readonly type: 'guide'; readonly phase: 'hold' | 'move' | 'done'; readonly progress: number | null }
  | { readonly type: 'uploading'; readonly bytes: number }
  | { readonly type: 'result'; readonly result: EnrollResult | VerifyResult };

export interface FaceProbe {
  readonly height: number | null;
  readonly lost: boolean;
}

export interface FaceSessionOptions {
  readonly gatewayUrl?: string;
  /** The signed-in session's CSRF token (`csrf_token` from GET /auth/session). */
  readonly csrfToken: string;
  readonly videoElement: HTMLVideoElement;
  readonly onEvent?: (event: SessionEvent) => void;
  readonly onInstruction?: (instruction: Instruction) => void | Promise<void>;
  readonly faceProbe?: () => FaceProbe | null;
  readonly cancelOnHide?: boolean;
  readonly env?: Partial<Environment>;
}

export interface ScanOptions {
  /**
   * Advisory pre-check reading. The server records it in its decision trace but does not
   * decide on it. The SDK adds `camera`, the video track's label (up to 64 characters).
   */
  readonly precheck?: Readonly<Record<string, unknown>> | null;
}

export interface FaceSession {
  enroll(subjectId: string, options?: ScanOptions): Promise<EnrollResult>;
  verify(subjectId: string, options?: ScanOptions): Promise<VerifyResult>;
  /**
   * Resends the last scan with the same bytes and Idempotency-Key, so the server answers
   * from its saved decision instead of running it again. Resolves null if no scan is kept.
   */
  recheck(): Promise<EnrollResult | VerifyResult | null>;
  /** Drops the kept scan from memory. */
  forget(): void;
  cancel(reason?: string): void;
  dispose(): void;
  readonly busy: boolean;
}

export interface Environment {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  fetch: typeof fetch;
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  createCanvas(): HTMLCanvasElement;
  deviceInfo(): DeviceInfo;
  randomId(): string;
  document: Pick<Document, 'addEventListener' | 'removeEventListener' | 'hidden'> | null;
  window: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
}

export interface CodedError extends Error {
  readonly sdkCode: FailureCode;
}
export function codedError(code: FailureCode, message: string): CodedError {
  const e = new Error(message) as Error & { sdkCode: FailureCode };
  e.name = 'FaceSdkError';
  e.sdkCode = code;
  return e;
}
export function isCodedError(e: unknown): e is CodedError {
  return e instanceof Error && typeof (e as { sdkCode?: unknown }).sdkCode === 'string';
}
