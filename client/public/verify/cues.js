// Head-movement cues from the SDK's 'action' events, and the demo's single-turn timeline.
//
// Events name their pose in `cue`. An event without one falls back to matching the SDK's own
// sentences, imported so they can't drift. Anything else maps to null and the head stays put.
import {
  CUE_FORWARD, cueTurn, SINGLE_TURN_CAPTURE_MS, SINGLE_TURN_HOLD_FRAMES, SINGLE_TURN_SETTLE_MS_MAX, SINGLE_TURN_SETTLE_MS_MIN,
} from '/sdk/index.js';

const CUES = new Set(['forward', 'left', 'right']);
const POSES = new Map([
  [CUE_FORWARD, 'forward'],
  [cueTurn('LEFT'), 'left'],
  [cueTurn('RIGHT'), 'right'],
]);

/** @returns {'forward'|'left'|'right'|null} the pose an SDK 'action' event asks for */
export function poseOf(event) {
  if (CUES.has(event?.cue)) return event.cue;
  return POSES.get(event?.text) ?? null;
}

// Demo practice buttons in page order. Sides are the participant's own, and since the preview
// is mirrored, "left" is also screen-left.
export const PRACTICE_SIDES = Object.freeze(['left', 'right']);

// On a single turn the SDK's 'instruction' event names the action, and that alone switches the
// page to the one-turn screen. LOOK_LEFT is taken as the participant's own left. If phones
// show it inverted, swap the two poses here.
const ACTION_POSE = { LOOK_LEFT: 'left', LOOK_RIGHT: 'right' };

/** @returns {'left'|'right'|null} */
export function poseOfAction(action) {
  return ACTION_POSE[action] ?? null;
}

// Page yaw (face-guide.js yawLogRatio) grows as the nose moves to image-right, the
// participant's left, matching the engine's LOOK_LEFT sign. The turn meter multiplies by this
// so turning towards the asked side is positive.
export const TURN_SIGN = { left: 1, right: -1 };

// The engine scores the best run of SINGLE_TURN_HOLD_FRAMES consecutive frames taken
// SINGLE_TURN_CAPTURE_MS apart (1.4 s). The demo and hold meter use this so neither shows a
// tick before the engine could see a held turn.
export const TURN_HOLD_MS = SINGLE_TURN_HOLD_FRAMES * SINGLE_TURN_CAPTURE_MS;
export const TURN_PACE_MS = 1500;
export const SETTLE_MS_MAX = SINGLE_TURN_SETTLE_MS_MAX;
const SETTLE_S = Math.round(SINGLE_TURN_SETTLE_MS_MIN / 1000);

// The single turn as five steps. This table feeds the demo's list and captions, the help
// dialog and the head's timeline.
//   ms      how long the demo shows the step. The hold uses the engine's shortest settle_ms
//           and the held turn TURN_HOLD_MS. The others are paced for reading.
//   pose    'forward', or 'side' for the side being practised
//   turnMs  how slowly the head reaches the pose, 0 if it's already there
//   list    the step as listed, with no side since the check picks one each time
//   say     the caption under the head for that side
export const DEMO_STEPS = Object.freeze([
  { key: 'frame', ms: 1800, pose: 'forward', turnMs: 0, list: 'Frame your face in the oval.', say: () => 'Frame your face in the oval.' },
  { key: 'still', ms: SINGLE_TURN_SETTLE_MS_MIN, pose: 'forward', turnMs: 0, list: `Hold still (about ${SETTLE_S} seconds).`, say: () => `Hold still for about ${SETTLE_S} seconds.` },
  { key: 'turn', ms: TURN_PACE_MS, pose: 'side', turnMs: TURN_PACE_MS, list: 'Gently turn the way the arrow shows and stop in the green: left or right, chosen each time.', say: (side) => `Now gently turn to your ${side}, the way the arrow shows.` },
  { key: 'hold', ms: TURN_HOLD_MS, pose: 'side', turnMs: 0, list: 'Hold until the tick.', say: () => 'Hold it there until the tick.' },
  { key: 'relax', ms: 2600, pose: 'forward', turnMs: 900, list: 'Relax while we check.', say: () => '✓ Done. Relax while we check.' },
].map(Object.freeze));
export const DEMO_TURN_STEP = DEMO_STEPS.findIndex((s) => s.key === 'turn');

/** The step after `step`; after the last one the demo starts again on the other side. */
export function nextDemoStep(step, side) {
  const next = (step + 1) % DEMO_STEPS.length;
  return { step: next, side: next === 0 ? (side === 'left' ? 'right' : 'left') : side };
}

/** The clay head's pose for a step: 'forward', 'left' or 'right'. */
export function demoPose(step, side) {
  return DEMO_STEPS[step]?.pose === 'side' ? side : 'forward';
}
