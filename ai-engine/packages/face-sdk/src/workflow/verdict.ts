import { errorCode, errorHint, livenessVerdict, record } from '../transport/gateway.ts';
import type { LivenessVerdict, Operation } from '../types.ts';

/** What a 200 scan reply decided. The SDK and the page both read it through this. */
export interface ReplyVerdict {
  readonly accepted: boolean;
  /** The engine's refusal code inside `decision` (CODE-shaped), else null. */
  readonly refusedCode: string | null;
  /** `decision.hint` when on the capture-hint whitelist, else null. */
  readonly hint: string | null;
  readonly liveness: LivenessVerdict;
  readonly padLive: boolean;
  /** `decision.match` when a boolean, else null. */
  readonly match: boolean | null;
  /** `template_id` when a non-empty string, else null. */
  readonly templateId: string | null;
  /**
   * Requires `accepted`, liveness enforced and passed, a live PAD outcome, and the
   * operation's own proof: a template for enroll, a match for verify.
   */
  readonly authenticated: boolean;
}

/**
 * Reads the 200 body of a scan POST. Returns null when the body isn't a map for this
 * operation with a boolean `accepted`, which the caller treats as a contract break.
 */
export function replyVerdict(op: Operation, body: unknown): ReplyVerdict | null {
  const b = record(body);
  if (!b || b['operation'] !== op || typeof b['accepted'] !== 'boolean') return null;
  const accepted = b['accepted'];
  const decision = record(b['decision']) ?? {};
  const liveness = livenessVerdict(decision['liveness']);
  const padLive = record(decision['pad'])?.['outcome'] === 'live';
  const m = decision['match'];
  const match = typeof m === 'boolean' ? m : null;
  const t = b['template_id'];
  const templateId = typeof t === 'string' && t !== '' ? t : null;
  const specific = op === 'enroll' ? templateId !== null : match === true;
  return {
    accepted, refusedCode: errorCode(decision), hint: errorHint(decision), liveness, padLive,
    match, templateId,
    authenticated: accepted && liveness === 'passed' && padLive && specific,
  };
}
