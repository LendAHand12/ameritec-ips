export const FRAME_COUNT = 12;

export const CAPTURE_MS = 500;

// LOOK_LEFT and LOOK_RIGHT capture every 700 ms (about 7.7 s in all) so the hold and the
// turn each get several seconds. Must match the engine's liveness.SINGLE_TURN_CADENCE_MS.
export const SINGLE_TURN_CAPTURE_MS = 700;
export const HEAD_SEQUENCE_CAPTURE_MS = 1400;
// Mirrors the engine's settle range (challenge.py SINGLE_TURN_SETTLE_MS_MIN/MAX) and
// liveness.TURN_HOLD_FRAMES, which is 1.4 s at this cadence. The real settle arrives in the
// challenge. Exported so the page's demo and hold meter share the capture's timings.
export const SINGLE_TURN_SETTLE_MS_MIN = 3000;
export const SINGLE_TURN_SETTLE_MS_MAX = 3900;
export const SINGLE_TURN_HOLD_FRAMES = 2;
export const SINGLE_TURN_ADVISED_TURN = 1.0;
export const SINGLE_TURN_TOO_FAR = 1.5;

// The gateway draws the real HEAD_SEQUENCE params (facetech_auth/operations.py
// head_sequence_parameters). These only fill in a param it left out.
export const HEAD_SEQUENCE_FALLBACK = { settle_ms: 3200, switch_ms: 9000, first_sign: 1 } as const;

// HEAD_SEQUENCE action sentences. Pages should read the event's `cue` rather than match the English.
export const CUE_FORWARD = 'Face forward. Hold still.';
export const cueTurn = (direction: 'LEFT' | 'RIGHT'): string =>
  `Turn your head to your ${direction.toLowerCase()}. Then hold.`;

export const LONG_EDGE = 480;

export const TARGET_BYTES = 330 * 1024;

export const ENGINE_MAX_BYTES = 350 * 1024;

export const LANDING_MS = 700;

export const JPEG_STEPS: readonly (readonly [quality: number, longEdge: number])[] = [
  [0.62, LONG_EDGE], [0.5, LONG_EDGE], [0.4, LONG_EDGE], [0.32, 360], [0.28, 288],
];

export const DEFAULT_SETTLE_MS = 1600;

export const DEFAULT_CHALLENGE_LIFE_MS = 30_000;

export const EXPIRY_MARGIN_MS = 1500;

export const READY_TIMEOUT_MS = 3000;

export const CHALLENGE_TIMEOUT_MS = 8000;
export const SCAN_TIMEOUT_MS = 20_000;

export const RECHECK_TIMEOUT_MS = 20_000;

// The gateway drops a longer X-Facetech-Precheck (facetech_auth/http.py PRECHECK_MAX).
export const PRECHECK_MAX_CHARS = 256;

export const GUIDE_TICK_MS = 100;

export const FACE_LOST_MS = 1500;

export const CAMERA_READY_MS = 3000;
export const CAMERA_READY_POLL_MS = 50;

export const MAX_RETRY_AFTER_MS = 60_000;
export const MAX_LOCKOUT_RETRY_AFTER_MS = 900_000;
