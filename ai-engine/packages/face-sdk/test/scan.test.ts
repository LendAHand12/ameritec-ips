// FaceScan encoding: msgpack bytes, the scan's shape, and the JPEG size ladder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENGINE_MAX_BYTES, FRAME_COUNT, JPEG_STEPS, TARGET_BYTES } from '../src/constants.ts';
import { mpEncode } from '../src/encoding/msgpack.ts';
import type { MsgpackValue } from '../src/encoding/msgpack.ts';
import { buildFaceScan, packScan } from '../src/encoding/scan.ts';
import { isCodedError } from '../src/types.ts';
import type { EncodedFrame } from '../src/types.ts';

const hex = (v: MsgpackValue): string => Buffer.from(mpEncode(v)).toString('hex');

test('msgpack: nil, booleans and every integer width', () => {
  const cases: [MsgpackValue, string][] = [
    [null, 'c0'], [undefined, 'c0'], [true, 'c3'], [false, 'c2'],
    [0, '00'], [127, '7f'], [128, 'cc80'], [255, 'ccff'], [256, 'cd0100'], [65535, 'cdffff'],
    [65536, 'ce00010000'], [0xffffffff, 'ceffffffff'], [2 ** 32, 'cf0000000100000000'],
    [Number.MAX_SAFE_INTEGER, 'cf001fffffffffffff'],
    [-1, 'ff'], [-32, 'e0'], [-33, 'd0df'], [-128, 'd080'], [-129, 'd1ff7f'], [-32768, 'd18000'],
    [-32769, 'd2ffff7fff'], [-(2 ** 31), 'd280000000'], [-(2 ** 31) - 1, 'd3ffffffff7fffffff'],
  ];
  for (const [v, want] of cases) assert.equal(hex(v), want, String(v));
});

test('msgpack: non-integers are float64', () => {
  assert.equal(hex(1.5), 'cb3ff8000000000000');
  assert.equal(hex(-0.25), 'cbbfd0000000000000');
  assert.equal(hex(2 ** 53), 'cb4340000000000000');
});

test('msgpack: strings as UTF-8, bytes as bin, every length header', () => {
  assert.equal(hex(''), 'a0');
  assert.equal(hex('a'), 'a161');
  assert.equal(hex('é'), 'a2c3a9');
  assert.equal(hex('x'.repeat(31)).slice(0, 2), 'bf');
  assert.equal(hex('x'.repeat(32)).slice(0, 4), 'd920');
  assert.equal(hex('x'.repeat(256)).slice(0, 6), 'da0100');
  assert.equal(hex('x'.repeat(65536)).slice(0, 10), 'db00010000');
  assert.equal(hex(new Uint8Array([1, 2])), 'c4020102');
  assert.equal(hex(new Uint8Array(256)).slice(0, 6), 'c50100');
  assert.equal(hex(new Uint8Array(65536)).slice(0, 10), 'c600010000');
});

test('msgpack: arrays and maps, with their length headers and key order', () => {
  assert.equal(hex([]), '90');
  assert.equal(hex([1, 'a', null]), '9301a161c0');
  assert.equal(hex(Array(16).fill(0)).slice(0, 6), 'dc0010');
  assert.equal(hex(Array(65536).fill(0)).slice(0, 10), 'dd00010000');
  assert.equal(hex({}), '80');
  assert.equal(hex({ b: 1, a: [true] }), '82a16201a16191c3');
  const wide = Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['k' + i, i]));
  assert.equal(hex(wide).slice(0, 6), 'de0010');
  assert.equal(hex(Object.assign(Object.create(null), { a: 1 }) as MsgpackValue), '81a16101');
  // A repeated object is not a cycle.
  const shared = { x: 1 };
  assert.equal(hex([shared, shared]), '9281a17801' + '81a17801');
});

test('msgpack: refuses what it cannot encode faithfully', () => {
  const cyclic: Record<string, unknown> = {};
  cyclic['self'] = cyclic;
  assert.throws(() => mpEncode(cyclic as MsgpackValue), /cyclic/);
  assert.throws(() => mpEncode(new Date() as unknown as MsgpackValue), /non-plain/);
  assert.throws(() => mpEncode((() => 1) as unknown as MsgpackValue), /cannot encode function/);
  assert.throws(() => mpEncode(1n as unknown as MsgpackValue), /cannot encode bigint/);
  let deep: MsgpackValue = 0;
  for (let i = 0; i < 33; i++) deep = [deep];
  assert.throws(() => mpEncode(deep), /nesting deeper/);
  let ok: MsgpackValue = 0;
  for (let i = 0; i < 32; i++) ok = [ok];
  assert.doesNotThrow(() => mpEncode(ok));
});

/** FRAME_COUNT JPEG-shaped frames of `size` bytes each, 100 ms apart. */
function frames(size: number): EncodedFrame[] {
  return Array.from({ length: FRAME_COUNT }, (_, i) => {
    const bytes = new Uint8Array(Math.max(4, size));
    bytes.set([0xff, 0xd8]);
    bytes.set([0xff, 0xd9], bytes.length - 2);
    return { bytes, ts: 1000 + i * 100 };
  });
}
const DEVICE = { user_agent: 'test', screen: { w: 390, h: 844 }, tz_offset: -60 };
const NONCE = 'b'.repeat(32);

test('buildFaceScan: the scan echoes the issued challenge', () => {
  const glow = Object.freeze({ version: 'glow-v2', neutral: [1, 2, 3], fade_ms: 0, steps: [], end_ms: 1 });
  const scan = buildFaceScan(frames(8), DEVICE, 'cid', {
    nonce: NONCE, action: 'LOOK_LEFT', params: { settle_ms: 3200 }, glow: glow as never,
  }) as Record<string, any>;
  assert.equal(scan['version'], 1);
  assert.deepEqual(scan['device'], DEVICE);
  assert.equal(scan['frames'].length, FRAME_COUNT);
  assert.deepEqual(scan['frames'][1], { jpeg_bytes: frames(8)[1]!.bytes, ts_ms: 1100, pose: null });
  assert.deepEqual(scan['challenge'], { id: 'cid', results: [], nonce: NONCE, action: 'LOOK_LEFT', params: { settle_ms: 3200, glow } });
  // Without a nonce only the id goes back.
  assert.deepEqual((buildFaceScan(frames(8), DEVICE, 'cid', null) as Record<string, any>)['challenge'], { id: 'cid', results: [] });
});

test('buildFaceScan: refuses a scan the engine would refuse', () => {
  assert.throws(() => buildFaceScan(frames(8).slice(1), DEVICE, 'cid'), RangeError);
  const png = frames(8);
  png[3] = { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), ts: png[3]!.ts };
  assert.throws(() => buildFaceScan(png, DEVICE, 'cid'), /not a JPEG/);
  const same = frames(8);
  same[4] = { ...same[4]!, ts: same[3]!.ts + 0.2 }; // rounds to the same ts_ms
  assert.throws(() => buildFaceScan(same, DEVICE, 'cid'), /strictly ascending/);
  const nan = frames(8);
  nan[0] = { ...nan[0]!, ts: Number.NaN };
  assert.throws(() => buildFaceScan(nan, DEVICE, 'cid'), /finite/);
});

// Frame sizes for each ladder step, and the calls packScan made.
async function pack(sizes: number[]) {
  const calls: [number, number, number][] = [];
  const encodeAt = async (quality: number, longEdge: number, step: number) => {
    calls.push([quality, longEdge, step]);
    return frames(sizes[step]!);
  };
  try {
    return { calls, packed: await packScan(encodeAt, DEVICE, 'cid', { nonce: NONCE, action: 'LOOK_LEFT', params: null }) };
  } catch (e) {
    return { calls, error: e };
  }
}
const PER_FRAME_FITS = Math.floor(TARGET_BYTES / FRAME_COUNT) - 200;
const PER_FRAME_OVER = Math.ceil(TARGET_BYTES / FRAME_COUNT) + 100;
const PER_FRAME_ENGINE_MAX = Math.floor(ENGINE_MAX_BYTES / FRAME_COUNT) - 200;
const PER_FRAME_TOO_BIG = Math.ceil(ENGINE_MAX_BYTES / FRAME_COUNT) + 100;

test('packScan: the first ladder step whose scan fits the target is sent', async () => {
  const first = await pack([PER_FRAME_FITS]);
  assert.deepEqual(first.calls, [[...JPEG_STEPS[0]!, 0]]);
  assert.ok(first.packed && first.packed.size <= TARGET_BYTES && first.packed.size === first.packed.bytes.length);
  assert.deepEqual([first.packed.quality, first.packed.longEdge], JPEG_STEPS[0]);

  const third = await pack([PER_FRAME_OVER, PER_FRAME_OVER, PER_FRAME_FITS]);
  assert.deepEqual(third.calls, JPEG_STEPS.slice(0, 3).map(([q, e], i) => [q, e, i]));
  assert.deepEqual([third.packed!.quality, third.packed!.longEdge], JPEG_STEPS[2]);
  assert.deepEqual(third.packed!.bytes, mpEncode(buildFaceScan(frames(PER_FRAME_FITS), DEVICE, 'cid', { nonce: NONCE, action: 'LOOK_LEFT', params: null })));
});

test('packScan: the last step may use the engine limit; past it is SCAN_TOO_LARGE', async () => {
  const last = JPEG_STEPS.length - 1;
  const overTarget = Array(JPEG_STEPS.length).fill(PER_FRAME_OVER);
  const slack = await pack([...overTarget.slice(0, last), PER_FRAME_ENGINE_MAX]);
  assert.equal(slack.calls.length, JPEG_STEPS.length);
  assert.ok(slack.packed && slack.packed.size > TARGET_BYTES && slack.packed.size <= ENGINE_MAX_BYTES);
  assert.deepEqual([slack.packed.quality, slack.packed.longEdge], JPEG_STEPS[last]);

  const early = await pack([PER_FRAME_ENGINE_MAX, PER_FRAME_FITS]);
  assert.equal(early.calls.length, 2, 'an earlier step over the target is not sent');

  const tooBig = await pack(Array(JPEG_STEPS.length).fill(PER_FRAME_TOO_BIG));
  assert.equal(tooBig.calls.length, JPEG_STEPS.length);
  assert.ok(isCodedError(tooBig.error) && tooBig.error.sdkCode === 'SCAN_TOO_LARGE', String(tooBig.error));
});
