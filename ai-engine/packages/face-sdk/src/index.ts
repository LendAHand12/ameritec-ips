export { createFaceSession } from './workflow/session.ts';

export type {
  ActionCue, Challenge, ChallengeAction, CapturePhase, DeviceInfo, EnrollResult, EnrollSuccess,
  Environment, Failure, FailureCode, FaceProbe, FaceSession, FaceSessionOptions, GlowSchedule, GlowStep,
  Instruction, LivenessVerdict, Operation, Rgb, ScanOptions, ServerReply, SessionEvent, VerifyResult,
  VerifySuccess,
} from './types.ts';
export { CHALLENGE_ACTIONS } from './types.ts';

// Shared with apps/verify so the page and the SDK read replies, hints and the camera request the same way.
export { replyVerdict } from './workflow/verdict.ts';
export type { ReplyVerdict } from './workflow/verdict.ts';
export { HINTS as CAPTURE_HINTS, knownHint } from './transport/gateway.ts';
export { CAMERA_CONSTRAINTS } from './camera/camera.ts';

// Other timing constants stay in internal.ts, outside the public API.
export { CUE_FORWARD, cueTurn, FRAME_COUNT } from './constants.ts';
export {
  SINGLE_TURN_ADVISED_TURN, SINGLE_TURN_CAPTURE_MS, SINGLE_TURN_HOLD_FRAMES, SINGLE_TURN_SETTLE_MS_MAX,
  SINGLE_TURN_SETTLE_MS_MIN, SINGLE_TURN_TOO_FAR,
} from './constants.ts';
