// AmFatec sealed envelope, client half.
//
// ML-KEM-768 (FIPS 203) encapsulates a 32-byte shared secret to the gateway.
// That secret is the AES-256-GCM key for the payload. ML-DSA-44 (FIPS 204)
// signs the manifest and a hash of the ciphertext, binding the payload to a
// single-use server nonce.
//
// PQC comes from the browser's own WebCrypto when it has it (Chrome 154+,
// Node 24.7+), otherwise from mlkem-wasm and mldsa-wasm, which expose the
// same API shape. AES and SHA-256 are always WebCrypto. Same wire bytes either
// way, FIPS 203/204 raw encodings; the gateway cannot tell which was used.
//
// Plain .mjs with no build step; Next.js consumes it as-is.

export const SIZES = {
  kemPublicKey: 1184,
  kemSeed: 64,          // ML-KEM-768 private key as the (d || z) seed
  kemCiphertext: 1088,
  sharedSecret: 32,
  sigPublicKey: 1312,
  sigSeed: 32,          // ML-DSA-44 private key as the xi seed
  signature: 2420,
  iv: 12,
  tag: 16,
};

const KEM = { name: 'ML-KEM-768' };
const SIG = { name: 'ML-DSA-44' };
const subtle = globalThis.crypto.subtle;

// Provider selection, once. Set AMFATEC_PQC=wasm to force the fallback (tests).
let providers;
async function pqc() {
  if (providers) return providers;
  const force = globalThis.process?.env?.AMFATEC_PQC;
  providers = (async () => {
    let kem = subtle, sig = subtle, backend = 'webcrypto';
    if (force === 'wasm' || !(await nativeSupports(KEM, ['encapsulateBits', 'decapsulateBits']))) {
      kem = (await import('mlkem-wasm')).default;
      backend = 'wasm';
    }
    if (force === 'wasm' || !(await nativeSupports(SIG, ['sign', 'verify']))) {
      sig = (await import('mldsa-wasm')).default;
      backend = 'wasm';
    }
    return { kem, sig, backend };
  })();
  return providers;
}

async function nativeSupports(alg, usages) {
  try {
    await subtle.generateKey(alg, true, usages);
    return true;
  } catch {
    return false;
  }
}

/** 'webcrypto' or 'wasm'. For the console, so it can show which path ran. */
export async function backend() {
  return (await pqc()).backend;
}

// Base64 without Node's Buffer, so the same code runs in the browser. Decoding
// is strict RFC 4648: alphabet only, length a multiple of 4, padding only at
// the end, zero trailing bits. The gateway applies the same rules, so one wire
// string can only ever mean one byte sequence on both sides.
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_REV = new Int8Array(256).fill(-1);
for (let i = 0; i < 64; i++) B64_REV[B64.charCodeAt(i)] = i;

export function b64(u8) {
  let out = '';
  for (let i = 0; i < u8.length; i += 3) {
    const n = (u8[i] << 16) | ((i + 1 < u8.length ? u8[i + 1] : 0) << 8) | (i + 2 < u8.length ? u8[i + 2] : 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < u8.length ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < u8.length ? B64[n & 63] : '=';
  }
  return out;
}

export function unb64(s) {
  if (typeof s !== 'string') throw new Error('base64: not a string');
  if (s.length === 0) return new Uint8Array(0);
  if (s.length % 4 !== 0) throw new Error('base64: length not a multiple of 4');
  let pad = 0;
  if (s.endsWith('==')) pad = 2;
  else if (s.endsWith('=')) pad = 1;
  if (pad === s.length) throw new Error('base64: only padding');
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const c = s.charCodeAt(i + k);
      if (i + k >= s.length - pad) {
        if (c !== 61) throw new Error('base64: bad padding');
        continue;
      }
      const v = c < 256 ? B64_REV[c] : -1;  // code units above 255 are not in the alphabet
      if (v < 0) throw new Error('base64: bad character');
      n |= v << (18 - 6 * k);
    }
    out[o++] = n >> 16;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
    if (i + 4 >= s.length) {
      if (pad === 1 && (n & 0xff) !== 0) throw new Error('base64: dirty trailing bits');
      if (pad === 2 && (n & 0xffff) !== 0) throw new Error('base64: dirty trailing bits');
    }
  }
  return out;
}

function check(name, u8, len) {
  if (u8.length !== len) {
    throw new Error(`${name} is ${u8.length} bytes, expected ${len}`);
  }
  return u8;
}

async function aesKey(secret) {
  return subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function sha256(data) {
  return new Uint8Array(await subtle.digest('SHA-256', data));
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// The sealed parts of a request: the manifest, the KEM ciphertext, the IV, the AES-GCM
// ciphertext and tag, the client's public key and the ML-DSA-44 signature.
async function sealParts(payload, gatewayKemPk, manifest, sigSeed, sigPublicKey) {
  check('gateway kem public key', gatewayKemPk, SIZES.kemPublicKey);
  const { kem, sig } = await pqc();

  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));

  const gatewayKey = await kem.importKey('raw-public', gatewayKemPk, KEM, true, ['encapsulateBits']);
  const enc = await kem.encapsulateBits(KEM, gatewayKey);
  const cipherText = check('kem ciphertext', new Uint8Array(enc.ciphertext), SIZES.kemCiphertext);
  const sharedSecret = check('shared secret', new Uint8Array(enc.sharedKey), SIZES.sharedSecret);

  const iv = globalThis.crypto.getRandomValues(new Uint8Array(SIZES.iv));
  // The KEM shared secret is 32 uniform bytes, used directly as the AES-256 key.
  const sealed = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: manifestBytes, tagLength: SIZES.tag * 8 },
      await aesKey(sharedSecret),
      payload,
    ),
  );
  // WebCrypto appends the tag to the ciphertext; the wire format keeps them apart.
  const ciphertext = sealed.slice(0, sealed.length - SIZES.tag);
  const tag = sealed.slice(sealed.length - SIZES.tag);

  const signedMessage = concat(manifestBytes, await sha256(ciphertext));
  const signingKey = await sig.importKey('raw-seed', check('sig seed', sigSeed, SIZES.sigSeed), SIG, false, ['sign']);
  const signature = check('signature', new Uint8Array(await sig.sign(SIG, signingKey, signedMessage)), SIZES.signature);
  const header = {
    manifest: b64(manifestBytes),
    kem_ct: b64(cipherText),
    iv: b64(iv),
    tag: b64(tag),
    sig_pk: b64(check('sig public key', sigPublicKey, SIZES.sigPublicKey)),
    sig: b64(signature),
  };
  return { header, ciphertext };
}

/**
 * Seal a payload for the gateway, every field in base64: the JSON body of a request.
 *
 * @param {Uint8Array} payload      raw bytes, e.g. a FaceScan
 * @param {Uint8Array} gatewayKemPk the gateway ML-KEM-768 encapsulation key
 * @param {object} manifest         from requestManifest()
 * @param {Uint8Array} sigSeed      client ML-DSA-44 private key seed
 * @param {Uint8Array} sigPublicKey matching public key, sent in the envelope
 */
export async function seal(payload, gatewayKemPk, manifest, sigSeed, sigPublicKey) {
  const { header, ciphertext } = await sealParts(payload, gatewayKemPk, manifest, sigSeed, sigPublicKey);
  return { ...header, ciphertext: b64(ciphertext) };
}

/** Content-Type of a binary request body (sealWire). */
export const WIRE_TYPE = 'application/vnd.amfatec.envelope';

/**
 * Seal a payload for the gateway as one binary body (WIRE_TYPE): a 4-byte big-endian length,
 * that many bytes of JSON header with every envelope field but the ciphertext, then the raw
 * ciphertext. The same envelope as seal(), without the base64 of the ciphertext.
 * Same parameters as seal().
 */
export async function sealWire(payload, gatewayKemPk, manifest, sigSeed, sigPublicKey) {
  const { header, ciphertext } = await sealParts(payload, gatewayKemPk, manifest, sigSeed, sigPublicKey);
  return wire(header, ciphertext);
}

/** A binary body from its header object and its raw ciphertext. */
export function wire(header, ciphertext) {
  const head = new TextEncoder().encode(JSON.stringify(header));
  const body = new Uint8Array(4 + head.length + ciphertext.length);
  new DataView(body.buffer).setUint32(0, head.length);
  body.set(head, 4);
  body.set(ciphertext, 4 + head.length);
  return body;
}

/** The header of a binary body (sealWire): every envelope field but the ciphertext. */
export function wireHeader(body) {
  return JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + wireHeaderLength(body))));
}

/** The raw ciphertext of a binary body. */
export function wireCiphertext(body) {
  return body.subarray(4 + wireHeaderLength(body));
}

function wireHeaderLength(body) {
  return new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0);
}

/**
 * Open a response envelope from the gateway.
 *
 * The response is bound to the request: its manifest must carry the same
 * nonce and op the request used, and a timestamp within the window. Without
 * this, an earlier gateway response sealed to the same client key could be
 * replayed by anyone on the path.
 *
 * @param {object} envelope        as returned by the gateway
 * @param {Uint8Array} kemSeed     the client ML-KEM-768 private key seed
 * @param {Uint8Array} gatewaySigPk the gateway ML-DSA-44 public key
 * @param {{nonce: string, op?: string, windowSeconds?: number}} expect
 * @returns {Promise<{manifest: object, payload: Uint8Array}>}
 */
export async function open(envelope, kemSeed, gatewaySigPk, expect) {
  if (!expect || typeof expect.nonce !== 'string' || typeof expect.op !== 'string')
    throw new Error('open: expected nonce and op are required');
  const { kem, sig } = await pqc();

  const manifestBytes = unb64(envelope.manifest);
  const kemCt = check('kem ciphertext', unb64(envelope.kem_ct), SIZES.kemCiphertext);
  const iv = check('iv', unb64(envelope.iv), SIZES.iv);
  const ciphertext = unb64(envelope.ciphertext);
  const tag = check('tag', unb64(envelope.tag), SIZES.tag);
  const signature = check('signature', unb64(envelope.sig), SIZES.signature);

  const signedMessage = concat(manifestBytes, await sha256(ciphertext));
  const verifyKey = await sig.importKey('raw-public', check('gateway sig public key', gatewaySigPk, SIZES.sigPublicKey), SIG, true, ['verify']);
  if (!(await sig.verify(SIG, verifyKey, signature, signedMessage))) {
    throw new Error('ML-DSA-44 signature verification failed');
  }

  const decapKey = await kem.importKey('raw-seed', check('kem seed', kemSeed, SIZES.kemSeed), KEM, false, ['decapsulateBits']);
  const sharedSecret = new Uint8Array(await kem.decapsulateBits(KEM, decapKey, kemCt));
  const payload = new Uint8Array(
    await subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: manifestBytes, tagLength: SIZES.tag * 8 },
      await aesKey(sharedSecret),
      concat(ciphertext, tag),
    ),
  );

  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  if (manifest.nonce !== expect.nonce) throw new Error('response is not for this request (nonce)');
  if (manifest.op !== expect.op) throw new Error('response is not for this request (op)');
  const window = expect.windowSeconds ?? 120;
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(manifest.ts) || manifest.ts < now - window || manifest.ts > now + window)
    throw new Error('response timestamp outside window');
  return { manifest, payload };
}

/** Key pairs as raw bytes: public key plus the private seed. */
export const keygen = {
  kem: async () => {
    const { kem } = await pqc();
    const k = await kem.generateKey(KEM, true, ['encapsulateBits', 'decapsulateBits']);
    return {
      publicKey: new Uint8Array(await kem.exportKey('raw-public', k.publicKey)),
      secretKey: new Uint8Array(await kem.exportKey('raw-seed', k.privateKey)),
    };
  },
  sig: async () => {
    const { sig } = await pqc();
    const k = await sig.generateKey(SIG, true, ['sign', 'verify']);
    return {
      publicKey: new Uint8Array(await sig.exportKey('raw-public', k.publicKey)),
      secretKey: new Uint8Array(await sig.exportKey('raw-seed', k.privateKey)),
    };
  },
};

/**
 * Build a request manifest with the shape the gateway enforces. Throws on a
 * missing or malformed field so the mistake surfaces here, not as a 400.
 *
 * @param {object} p
 * @param {string} p.nonce        base64 server nonce from /v1/session; for a session, a health
 *                                check or an account call, 32 fresh random bytes of the client's own
 * @param {'enroll'|'verify'|'result'|'session'|'health'|'account'|'forget_face'} p.op route this envelope is bound to
 * @param {string} p.subject      not for a session, a health check or an account call
 * @param {Uint8Array} p.clientKemPk
 * @param {{frames:number, focal:number|null, virtual_camera:boolean|null}} p.device  null where unknown;
 *                                not for a session, a health check or an account call
 * @param {number} [p.ts]         unix seconds, defaults to now
 * @param {{text_version:string, ts:number}} [p.consent]  required for enroll: the agreement
 *                                the person accepted and when; the gateway stores it with the template
 * @param {string} [p.challengeNonce]  required for enroll and verify: the `nonce` of the challenge
 *                                the same /v1/session reply carried, 32 lowercase hex
 * @param {string|null} [p.precheck]  enroll and verify: the face SDK's X-Facetech-Precheck,
 *                                1 to 256 printable ASCII characters; the gateway passes it on
 * @param {'enroll'|'verify'} [p.opens]  a session only: the operation its server nonce will open
 */
export function requestManifest({ nonce, op, subject, clientKemPk, device, ts, resultId, consent, challengeNonce, precheck, opens, before }) {
  if (unb64(nonce).length !== 32) throw new Error('nonce must be 32 bytes');
  // A session, a health check, an account call or a console call: the client's own nonce and its
  // KEM key. The console's delete names the subject it deletes; its activity read may name the
  // event id it pages below.
  if (op === 'session' || op === 'health' || op === 'account' || op === 'forget_face' || op === 'admin_subjects' || op === 'admin_activity' || op === 'admin_forget') {
    if (opens !== undefined && (op !== 'session' || (opens !== 'enroll' && opens !== 'verify')))
      throw new Error('opens must be enroll or verify, on a session only');
    const m = { nonce, op, ts: ts ?? Math.floor(Date.now() / 1000), client_kem_pk: b64(check('client kem public key', clientKemPk, SIZES.kemPublicKey)) };
    if (opens) m.opens = opens;
    if (op === 'admin_forget') {
      if (typeof subject !== 'string' || !subject) throw new Error('subject is required');
      m.subject = subject;
    }
    if (op === 'admin_activity' && before !== undefined) {
      if (!Number.isSafeInteger(before) || before <= 0) throw new Error('before must be a positive integer');
      m.before = before;
    }
    return m;
  }
  if (op !== 'enroll' && op !== 'verify' && op !== 'result') throw new Error('op must be enroll, verify, result, session, health, account, forget_face or an admin call');
  if (precheck != null && (op === 'result' || typeof precheck !== 'string' || !/^[\x20-\x7e]{1,256}$/.test(precheck)))
    throw new Error('precheck must be 1 to 256 printable ASCII characters, on enroll or verify');
  if (op === 'result' && (typeof resultId !== 'string' || !resultId)) throw new Error('resultId is required for op result');
  if (typeof subject !== 'string' || !subject) throw new Error('subject is required');
  check('client kem public key', clientKemPk, SIZES.kemPublicKey);
  if (!device || !Number.isInteger(device.frames) || device.frames <= 0)
    throw new Error('device.frames must be a positive integer');
  // null where the client cannot know: a browser reports neither.
  if (typeof device.focal !== 'number' && device.focal !== null)
    throw new Error('device.focal must be a number or null');
  if (typeof device.virtual_camera !== 'boolean' && device.virtual_camera !== null)
    throw new Error('device.virtual_camera must be a boolean or null');
  if ((op === 'enroll' || op === 'verify') && !/^[0-9a-f]{32}$/.test(challengeNonce ?? ''))
    throw new Error('enroll and verify need challengeNonce, 32 lowercase hex from the session');
  if (op === 'enroll') {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(consent?.text_version ?? ''))
      throw new Error('enroll needs consent.text_version, 1 to 64 of A-Z a-z 0-9 . _ -');
    if (!Number.isInteger(consent.ts) || consent.ts <= 0) throw new Error('consent.ts must be unix seconds');
  }
  const m = {
    nonce,
    op,
    ts: ts ?? Math.floor(Date.now() / 1000),
    subject,
    client_kem_pk: b64(clientKemPk),
    device: { frames: device.frames, focal: device.focal, virtual_camera: device.virtual_camera },
  };
  if (op === 'enroll' || op === 'verify') m.challenge_nonce = challengeNonce;
  if (precheck != null) m.precheck = precheck;
  if (op === 'enroll') m.consent = { text_version: consent.text_version, ts: consent.ts };
  if (op === 'result') m.result_id = resultId;
  return m;
}

/**
 * Headers for a GET that carries no body: the manifest and its ML-DSA-44
 * signature over `manifest || SHA-256(empty)`. Same nonce and route binding
 * as a sealed POST; the reply comes back sealed to `manifest.client_kem_pk`.
 */
export async function signedHeaders(manifest, sigSeed, sigPublicKey) {
  const { sig } = await pqc();
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const signedMessage = concat(manifestBytes, await sha256(new Uint8Array(0)));
  const key = await sig.importKey('raw-seed', check('sig seed', sigSeed, SIZES.sigSeed), SIG, false, ['sign']);
  const signature = check('signature', new Uint8Array(await sig.sign(SIG, key, signedMessage)), SIZES.signature);
  return {
    'X-AmFatec-Manifest': b64(manifestBytes),
    'X-AmFatec-Sig': b64(signature),
    'X-AmFatec-Sig-Pk': b64(check('sig public key', sigPublicKey, SIZES.sigPublicKey)),
  };
}
