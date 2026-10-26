import { createServer } from 'node:https';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';

const PORT = Number(process.env.PORT ?? 9000);
const MAX = Number(process.env.MAX_PAYLOAD_BYTES ?? 524288);
const TLS = process.env.TLS_DIR ?? '/tls';
const MODEL = 'stub';
// Read again on SIGHUP (scripts/rotate-keys.sh): new handshakes get the new certificate and
// trusted callers, connections already open keep theirs.
const secure = () => ({
  key: readFileSync(`${TLS}/server.key`), cert: readFileSync(`${TLS}/server.crt`), ca: readFileSync(`${TLS}/callers.crt`),
  minVersion: 'TLSv1.3', ecdhCurve: 'MLKEM768', ciphers: 'TLS_AES_256_GCM_SHA384',
});
const tls = { ...secure(), requestCert: true, rejectUnauthorized: true };

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function bitAgreement(a, b) {
  if (a.length !== b.length || a.length === 0) return 0;
  let same = 0;
  for (let i = 0; i < a.length; i++) {
    let x = a[i] ^ b[i];
    let diff = 0;
    while (x) { diff += x & 1; x >>= 1; }
    same += 8 - diff;
  }
  return same / (a.length * 8);
}

const server = createServer(tls, async (req, res) => {
  try {
    const { pathname, searchParams } = new URL(req.url, 'http://stub');
    if (req.method === 'GET' && pathname === '/health') return json(res, 200, { status: 'ok', mode: 'stub', model: MODEL });
    if (req.method === 'GET' && pathname === '/challenge') {
      const op = searchParams.get('operation');
      if (op !== 'enroll' && op !== 'verify') return json(res, 400, { error: 'operation must be enroll or verify' });
      const issued = Date.now();
      return json(res, 200, {
        nonce: randomBytes(16).toString('hex'),
        action: 'HEAD_SEQUENCE',
        params: { settle_ms: 3200, switch_ms: 9000 + randomInt(3) * 200, first_sign: randomInt(2) ? 1 : -1, target: 0.18 },
        issued_ms: issued,
        expires_ms: issued + 60_000,
        mode: 'stub',
      });
    }
    if (req.method === 'POST' && pathname === '/template') {
      const scan = await readBody(req);
      if (scan.length === 0) return json(res, 400, { error: 'empty FaceScan' });
      const template = createHash('sha256').update(scan).digest('base64');
      return json(res, 200, { template, liveness: 'pass', model: MODEL });
    }
    if (req.method === 'POST' && pathname === '/match') {
      const body = JSON.parse((await readBody(req)).toString());
      const a = Buffer.from(body.a ?? '', 'base64');
      const b = Buffer.from(body.b ?? '', 'base64');
      if (a.length !== 32 || b.length !== 32) return json(res, 400, { error: 'templates must be 32 bytes' });
      return json(res, 200, { score: bitAgreement(a, b) });
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, e.message === 'too large' ? 413 : 400, { error: e.message });
  }
}).listen(PORT, '0.0.0.0', () => console.error(`facetec-stub: listening on :${PORT}`));

process.on('SIGHUP', () => {
  try {
    server.setSecureContext(secure());
    console.error('facetec-stub: certificates reloaded');
  } catch (e) {
    console.error(`facetec-stub: certificates could not be reloaded; the previous ones stay in use: ${e.message}`);
  }
});
