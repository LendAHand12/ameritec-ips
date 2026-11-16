# Face sign-in developer guide

Ameritec IPS, `face-sign-in` branch

## Overview

This branch replaces password login with face biometrics. No password is set, stored, or sent. Users sign up and sign in by showing their face to a camera. The system checks liveness, checks for spoofing, and matches the face against a saved template. All of this runs on your own servers.

Traffic between the browser and the server, and between internal services, uses post-quantum cryptography (ML-KEM-768, ML-DSA-44, AES-256-GCM).

## Prerequisites

| Requirement | Version |
|---|---|
| Docker and Docker Compose | v2+ |
| Node.js | 24.7+ (only for local dev outside Docker) |
| Browser | Chrome 154+ recommended (native PQC WebCrypto) |

## Quick start

### 1. Clone and configure

```bash
git clone <repo-url>
cd ameritec-ips
git checkout face-sign-in
cp server/.env.example server/.env
```

Open `server/.env` and fill in these required values:

```bash
# Generate these, do not leave them blank
JWT_SECRET=        # node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
FACE_PASS_KEY=     # node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Email (for example Gmail with an App Password)
SMTP_USER=
SMTP_PASS=
MAIL_FROM="Ameritec IPS <no-reply@your-domain.com>"

# First admin account
ADMIN_EMAIL=
ADMIN_PASSWORD=
```

All other values have working defaults. The app creates the face keys on first start, so you do not need to make them.

### 2. Start the stack

```bash
docker compose up --build
```

Five services start in this order:

| Service | What it does | Ready when |
|---|---|---|
| `pki` | Generates all TLS certificates, then exits | Exits with code 0 |
| `mongo` | Database (TLS 1.3, client certificate required) | Health check passes |
| `face-engine` | AI model service (Python/ONNX) | Health check passes (about 30 to 60 seconds on first start) |
| `server` | Node.js API | Health check passes |
| `proxy` | nginx reverse proxy, the only published port | Listening on :443 |

### 3. Open the app

```
https://localhost
```

The proxy uses a self-signed certificate. Accept the browser warning, or import the generated CA with `docker compose cp pki:/pki/public/ca.crt ./ca.crt` and add it to your OS trust store.

### 4. Check that it works

Register an account and enter the email code. When the face page opens, allow the camera and follow the on-screen prompt. You should end up signed in.

## Auth flows

### Sign-up

1. The user enters account info (name, email, phone, referral, ID photos).
2. The user enters the email verification code.
3. The app redirects to the face page (`/verify/`).
4. The camera captures the face and runs a liveness challenge.
5. The face template is enrolled (saved).
6. The face pass cookie is set, a session is created, and the user is signed in.

### Sign-in (user has a saved face)

1. The user enters email or phone.
2. The app redirects to the face page.
3. The camera checks the face against the saved template.
4. Match and liveness both pass.
5. The face pass cookie is set, a session is created, and the user is signed in.

If 2FA is on, the authenticator code step comes first.

### Sign-in (no saved face yet)

1. The user enters email or phone.
2. A verification code is sent by email, and the user enters it.
3. The app redirects to the face page and the face is enrolled.
4. The user is signed in.

### Sensitive actions

Withdrawals, 2FA changes, and re-enrolment need a fresh face check: a successful face verification within the last 10 minutes. The face page opens again before the action goes ahead.

## File structure

New and modified files:

```
server/src/face/           Core face authentication module
├── routes.js              Face check API (/v1/session, /v1/enroll, /v1/verify, etc.)
├── engine.js              mTLS client that calls the face-engine service
├── envelope.js            Sealed envelope protocol, client side (shared with the browser)
├── envelope-server.js     Sealed envelope protocol, server side
├── keys.js                Creates and loads ML-KEM-768, ML-DSA-44 and storage keys
├── sealed.js              Middleware that wraps sensitive API routes in sealed envelopes
├── session.js             /auth/session, /auth/face-pass, /auth/logout
└── facePass.js            60-second HMAC cookie that proves a face check just passed

server/src/utils/atRest.js    AES-256-GCM encryption for files and fields at rest
server/src/models/Face.js     Mongoose schemas: Nonce, Template, Result, Attempt, Event

face-engine/app.py            Python (Starlette): /health, /challenge, /template, /match
ai-engine/engine/             AI pipeline: detection, liveness, anti-spoof, embedding

client/src/lib/sealed.js      Seals sensitive axios calls from the React app
client/public/verify/         Standalone face page (HTML and JS, camera UI, challenge flow)

tls/pki.sh                    Certificate generation and zero-downtime rotation
tls/nginx.conf                Public proxy config (PQC TLS, CSP, rate limits)
tls/openssl.cnf               Limits internal TLS to ML-KEM-768

docker-compose.yml            Production stack (5 services)
docker-compose.test.yml       Test stack (uses a stub engine, no real AI)
```

### Removed files

| File | Reason |
|---|---|
| `server/src/services/passwordReset.service.js` | There are no passwords anymore |
| `server/src/services/facetec.service.js` | Replaced by the self-hosted face-engine |
| `server/src/controllers/kyc.controller.js` | Face verification replaces the old KYC flow |
| `server/src/routes/kyc.routes.js` | Same as above |

## API reference

### Face check routes

Used by the face page at `/verify/`.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/gateway-keys` | Returns the server's public keys (clients pin these) |
| `POST` | `/v1/session` | Opens a face session and returns a nonce and an engine challenge |
| `POST` | `/v1/enroll` | Saves a face template (input is a sealed FaceScan plus consent) |
| `POST` | `/v1/verify` | Matches a face scan against the stored template |
| `GET` | `/v1/result/:id` | Returns a stored verification result |
| `GET` | `/v1/account` | Shows whether a face is enrolled, and expiry info |
| `DELETE` | `/v1/account/face` | Deletes the saved face (CSRF token required) |
| `GET` | `/v1/health` | System status |

### Session routes

Used by the face page after a scan.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/auth/session` | Who is signed in, CSRF token, face status |
| `POST` | `/auth/face-pass` | Completes sign-in after a successful face check |
| `POST` | `/auth/logout` | Ends the session |

### Sealed API

Sensitive routes (registration, login, 2FA, uploads, payments, admin actions) are sealed automatically by `client/src/lib/sealed.js`. The flow:

1. `POST /api/sealed/session` returns a one-time nonce.
2. The real API call is sent as a binary envelope (`application/vnd.amfatec.envelope`).
3. The server opens it, routes it to the handler, and seals the response.

If you call the API from outside the React app, you must implement the envelope protocol yourself. See `server/src/face/envelope.js` for the spec.

## Testing

### Smoke test with the stub engine

No camera is needed.

```bash
docker compose -f docker-compose.test.yml up --build
```

This uses `facetec-stub/server.mjs`. It accepts any scan and returns a dummy template. It is good for end-to-end flow tests.

The production server refuses the stub engine unless `ALLOW_FACE_STUB=1`.

### Full test suite

```bash
bash scripts/test.sh
```

It runs these in order:

1. `scripts/test/stack.sh`: Docker services start correctly.
2. `scripts/test/transport.sh`: mTLS, cipher suites, certificate checks.
3. `scripts/test/web.sh`: sealed API calls end to end.
4. `scripts/test/ui.sh`: browser tests (Playwright).

### Single tests

```bash
cd server && npm test -- test/face.test.js     # face enrol/verify/lockout
cd server && npm test -- test/atrest.test.js    # at-rest encryption
```

## Configuration reference

| Variable | Default | Description |
|---|---|---|
| `FACE_KEY_DIR` | `storage/keys` | Server's PQC keys (created on first start) |
| `FACE_TLS_DIR` | `storage/tls` | mTLS certificates from the PKI service |
| `FACETEC_URL` | `https://face-engine:9000` | Face engine service URL |
| `FACE_PASS_KEY` | none | Required. 32 random bytes (hex) for the face pass HMAC |
| `MATCH_THRESHOLD` | `0.55` | Cosine similarity threshold for face matching |
| `CHALLENGE_POLICY` | `single-turn-v1` | Engine challenge strategy |
| `AMFATEC_ALLOW_NONCOMMERCIAL` | `1` | Required for non-commercial model licenses |

## Troubleshooting

| Problem | Fix |
|---|---|
| `face-engine` will not start, or its health check fails | Wait 60 seconds on first start while the models load. Check `docker compose logs face-engine` for model pin errors. |
| Browser shows "connection refused" on :443 | All 5 services must be healthy. Run `docker compose ps`. If `pki` failed, delete the volume with `docker volume rm ips_pki` and restart. |
| "The server keys could not be loaded" in the browser | The React app cannot reach `/gateway-keys`. Check that the proxy is running and that you are on `https://`, not `http://`. |
| Face check returns 503 BUSY | Too many scans at once. The engine handles one at a time. Wait and retry. |
| "liveness failed" on every scan | With the stub engine, check that `ALLOW_FACE_STUB=1` is set. With the real engine, use good lighting, avoid screen glare, and follow the head turn prompt. |
| `face keys in <dir> are incomplete` | An earlier start stopped during key generation. Delete the contents of `FACE_KEY_DIR` and restart. |
| Email code does not arrive | Check `SMTP_USER`, `SMTP_PASS`, and `MAIL_FROM` in `.env`. Gmail needs an App Password. |
