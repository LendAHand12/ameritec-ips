import { ENGINE_MAX_BYTES, FRAME_COUNT, JPEG_STEPS, TARGET_BYTES } from '../constants.ts';
import { codedError } from '../types.ts';
import type { Challenge, DeviceInfo, EncodedFrame } from '../types.ts';
import { mpEncode, type MsgpackValue } from './msgpack.ts';

export type ScanChallenge = Pick<Challenge, 'nonce' | 'action' | 'params' | 'glow'>;

export function buildFaceScan(
  frames: readonly EncodedFrame[],
  device: DeviceInfo,
  challengeId: string,
  challenge?: ScanChallenge | null,
): MsgpackValue {
  if (frames.length !== FRAME_COUNT) throw new RangeError(`a FaceScan has ${FRAME_COUNT} frames, got ${frames.length}`);
  let last = -Infinity;
  for (const f of frames) {
    if (f.bytes.length < 4 || f.bytes[0] !== 0xff || f.bytes[1] !== 0xd8) throw new TypeError('frame is not a JPEG');
    // The engine requires strictly ascending ts_ms (facescan.py).
    if (!Number.isFinite(f.ts) || Math.round(f.ts) <= last) throw new RangeError('frame timestamps must be finite and strictly ascending');
    last = Math.round(f.ts);
  }
  const ch: Record<string, MsgpackValue> = { id: challengeId, results: [] };
  if (challenge?.nonce) {
    ch.nonce = challenge.nonce;
    ch.action = challenge.action;
    // Echo the issued parameters, glow schedule included, as they came.
    if (challenge.params || challenge.glow) {
      ch.params = {
        ...(challenge.params ?? {}),
        ...(challenge.glow ? { glow: challenge.glow as unknown as MsgpackValue } : {}),
      };
    }
  }
  return {
    version: 1,
    device: {
      user_agent: device.user_agent,
      screen: { w: device.screen.w, h: device.screen.h },
      tz_offset: device.tz_offset,
    },
    frames: frames.map((f) => ({ jpeg_bytes: f.bytes, ts_ms: Math.round(f.ts), pose: null })),
    challenge: ch,
  };
}

export interface PackedScan {
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly quality: number;
  readonly longEdge: number;
}

export async function packScan(
  encodeAt: (quality: number, longEdge: number, step: number) => Promise<readonly EncodedFrame[]>,
  device: DeviceInfo,
  challengeId: string,
  challenge: ScanChallenge | null,
): Promise<PackedScan> {
  let size = 0;
  for (let i = 0; i < JPEG_STEPS.length; i++) {
    const [quality, longEdge] = JPEG_STEPS[i]!;
    const bytes = mpEncode(buildFaceScan(await encodeAt(quality, longEdge, i), device, challengeId, challenge));
    size = bytes.length;
    const fits = size <= TARGET_BYTES || (i === JPEG_STEPS.length - 1 && size <= ENGINE_MAX_BYTES);
    if (fits) return { bytes, size, quality, longEdge };
  }
  throw codedError('SCAN_TOO_LARGE',
    `scan is ${size} bytes at the lowest ladder step; the engine takes ${ENGINE_MAX_BYTES}`);
}
