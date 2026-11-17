# Face sign-in developer guide

Ameritec IPS, `face-sign-in` branch

## Overview

Users sign in with their email or phone and password, plus the authenticator code when 2FA is on. The face is optional: a user adds it from Account & Security, and it is needed only to withdraw commission. Each withdrawal is confirmed with a face check, which checks liveness, checks for spoofing, and matches the face against the saved template. All of this runs on your own servers.

Traffic between the browser and the server, and between internal services, uses post-quantum cryptography (ML-KEM-768, ML-DSA-44, AES-256-GCM).

The face engine (the AI models, the face SDK and the engine's stand-in) lives in its own project, **AmeritecFace**, next to this one (`../AmeritecFace`). This project calls it; it never builds it. What IPS takes from it:

| From AmeritecFace | Used by |
|---|---|
| Network `ameritec-face` | The IPS server joins it and calls `https://face-engine:9000` |
| Volume `ameritec-face-pki`, folder `gateway/` | The IPS server's client certificate for the engine (`FACE_TLS_DIR`) |
| Image `ameritec-face-assets` | The face page's SDK and MediaPipe files, built into the proxy image |
| Image `ameritec-face-stub` | The test stack, in place of the engine |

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

### 2. Start the face engine (AmeritecFace)

```bash
cd ../AmeritecFace
docker compose --profile stub build   # the engine, the stub and the assets images
docker compose up -d                  # pki, then face-engine (30 to 60 seconds on first start)
```

The model files go in `AmeritecFace/ai-engine/engine/models` (see its README).

### 3. Start the stack

```bash
docker compose up --build
```

These services start in this order:

| Service | What it does | Ready when |
|---|---|---|
| `pki` | Generates the stack's TLS certificates, then exits | Exits with code 0 |
| `mongo` | Database (TLS 1.3, client certificate required); only with `--profile docker-mongo` | Health check passes |
| `server` | Node.js API | Health check passes |
| `proxy` | nginx reverse proxy, the only published port | Listening on :443 |

`docker compose up` fails with "network ameritec-face not found" or "volume ameritec-face-pki not found" until step 2 has run.

### 4. Open the app

```
https://localhost
```

The proxy uses a self-signed certificate. Accept the browser warning, or import the generated CA with `docker compose cp pki:/pki/public/ca.crt ./ca.crt` and add it to your OS trust store.

### 5. Check that it works

Register an account and enter the email code: you are signed in. Then open Account & Security → Identity, choose "Add my face", allow the camera and follow the on-screen prompt.

## Local development (`npm run dev`)

The client and server run on this machine; the face engine runs in Docker (AmeritecFace) and listens on `127.0.0.1:9000`.

```
browser ──> Vite :5173 ──/v1, /auth──> server :5000 ──mutual TLS──> face-engine 127.0.0.1:9000 (Docker)
```

Once:

1. Node.js 24.7 or later (`nvm install 24 && nvm alias default 24`, or `nvm use` from `.nvmrc`). Node 20 cannot reach the engine: its OpenSSL 3.0 has no ML-KEM-768.
2. In `server/.env`: `FACE_ENGINE_URL=https://localhost:9000` and `FACE_ENGINE_TLS_NAME=face-engine` (as in `.env.example`). The engine's certificate names only `face-engine`; the second line has the server check it under that name. Docker compose sets `FACE_ENGINE_URL` itself.
3. Start the face engine (Quick start, step 2).
4. `npm run face:certs`: copies the server's certificates for the engine into `server/storage/tls`. Run it again when the engine's certificates are renewed (every 90 days).
5. `npm run face:assets`: puts the face SDK, MediaPipe, the envelope bundle and the font into `client/public` (git-ignored). Run it again after the face project or `server/src/face/envelope.js` changes.

Then `npm run dev` as usual.

Without the models, the stub can stand in: in AmeritecFace `docker compose --profile stub up -d facetec-stub` (port 9001), then in `server/.env` set `FACE_ENGINE_URL=https://localhost:9001`, `FACE_ENGINE_TLS_NAME=facetec-stub` and `ALLOW_FACE_STUB=1`. It accepts any face.

## Auth flows

### Sign-up

1. The user enters account info (name, email, phone, referral, password, ID photos), and optionally sets up 2FA.
2. The user enters the email verification code.
3. The user is signed in and lands on the dashboard. No face is needed.

### Sign-in

1. The user enters email or phone and password.
2. If 2FA is on, the user enters the authenticator code.
3. The user is signed in.

A wrong password and an unknown account get the same reply. A locked or rejected account is told so only after the right password. "Forgot password" sends a 6-digit code by email to set a new one; every earlier session ends.

### Adding the face

From Account & Security → Identity, "Add my face" opens the face page (`/app?next=/account`). The camera runs a liveness challenge and the face template is saved (enrolled), which approves the face (`faceVerified`) at once. Nobody reviews it: no photo is kept, so there is nothing to look at. Replacing a saved face needs a face check from the last 10 minutes first.

One person, one account: before a face is saved, it is compared with every face saved on other accounts (same model, at `MATCH_THRESHOLD`). A match is refused (`409 FACE_IN_USE`, nothing saved or approved) and the admins are told on Telegram. `npm run faces:duplicates` (in `server/`) lists the accounts that already share a face. An admin removes a face saved on the wrong account with **Delete Face ID** in the user's popup (`DELETE /api/admin/users/:id/face`, audited as `user.face_delete`): that account's KYC is incomplete again, and the face can then be saved on its rightful account.

### KYC

An account has completed KYC when both are in: the 3 identity photos (document front and back, and the person holding it) **approved by an admin**, and the face (approved automatically). `server/src/models/User.js`, `kycStatusOf`: `approved` = complete, `pending` = incomplete, `rejected` = the account itself was rejected.

The photos (`identity.status`, `server/src/services/identity.service.js`):

| Status | Meaning |
|---|---|
| `none` | Some are missing; the user uploads them from Account & Security |
| `pending` | All 3 are in (at sign-up, or the last upload) and wait for an admin; locked |
| `approved` | An admin approved them (**Approve photos** in the user's popup); locked |
| `rejected` | An admin rejected them with a reason (**Reject photos**): the files are removed, the user is emailed the reason, and uploads 3 new photos, which go back to `pending` |

Until KYC is complete, the user cannot withdraw (`ID_PHOTOS_REQUIRED`, `FACE_SCAN_REQUIRED`), and commission their purchases earn their referrer stays pending; approving the photos or saving the face, whichever comes last, releases it. The admin users page shows the sets awaiting review. On its first start the server gives every account its photo status once (`migrations`: `identity-photo-review`): a complete set an admin reviewed before is approved, one nobody reviewed waits for review.

Faces from the old FaceTec flow do not count. On its first start, the server clears them once (`server/src/face/legacy.js`, recorded in the `migrations` collection): those accounts go back to "no face" and save it again. Commission already released stays as it is; withdrawals already requested are left to the admins.

### Sensitive actions

| Action | Confirmed with |
|---|---|
| Withdrawing commission | A face check from the last 10 minutes (the face page, `/app?check=1&next=/referrals`). The face must be saved and approved. No code or password. |
| Saving the withdrawal wallet, changing the phone or the password | The authenticator code when 2FA is on, otherwise the password |
| Turning 2FA on or off | The password (and the current code to turn it off) |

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

../AmeritecFace              The face engine, its models, the face SDK and the stub (own repo)

client/src/lib/sealed.js      Seals sensitive axios calls from the React app
client/public/verify/         Standalone face page (HTML and JS, camera UI, challenge flow)

tls/pki.sh                    Certificate generation and zero-downtime rotation
tls/nginx.conf                Public proxy config (PQC TLS, CSP, rate limits)

docker-compose.yml            Production stack; joins the face project's network
docker-compose.test.yml       Test stack (uses a stub engine, no real AI)
scripts/face-certs.sh         npm run face:certs, for local dev
scripts/face-assets.sh        npm run face:assets, for local dev
```

### Removed files

| File | Reason |
|---|---|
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
| `POST` | `/auth/face-pass` | Marks the session face-checked now, after a successful face check |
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
docker compose -f docker-compose.yml -f docker-compose.test.yml up --build
```

This uses the stub engine (image `ameritec-face-stub`, from AmeritecFace). It accepts any scan and returns a dummy template. It is good for end-to-end flow tests. The test stack issues the stub's certificate from its own pki, so the face engine need not be running; only its stub and assets images must be built.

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
| `FACE_TLS_DIR` | `storage/tls` | The engine's CA and the server's client certificate (`npm run face:certs`; in Docker, the face project's pki volume) |
| `FACE_ENGINE_URL` | `https://face-engine:9000` | Face engine service URL (`https://localhost:9000` for `npm run dev`) |
| `FACE_ENGINE_TLS_NAME` | the URL's host | The name the engine's certificate must carry (`face-engine` for `npm run dev`) |
| `FACE_PASS_KEY` | none | Required. 32 random bytes (hex) for the face pass HMAC |
| `MATCH_THRESHOLD` | `0.55` | Cosine similarity threshold for face matching |
| `FACE_ASSETS` | `ameritec-face-assets:latest` | Compose: the face project's assets image the proxy is built with |
| `FACE_NETWORK`, `FACE_PKI_VOLUME` | `ameritec-face`, `ameritec-face-pki` | Compose: the face project's network and pki volume |

The engine's own settings (`CHALLENGE_POLICY`, `AMFATEC_ALLOW_NONCOMMERCIAL`, `FACE_ENGINE_CPUS`, ...) are in AmeritecFace's README.

## Troubleshooting

| Problem | Fix |
|---|---|
| `face-engine` will not start, or its health check fails | In AmeritecFace: wait 60 seconds on first start while the models load. Check `docker compose logs face-engine` for missing model files or pin errors. |
| Face page says the face service is unavailable (`npm run dev`) | Check Node 24.7+, `FACE_ENGINE_URL` and `FACE_ENGINE_TLS_NAME`, that the engine is up, and run `npm run face:certs` again. |
| Browser shows "connection refused" on :443 | All services must be healthy. Run `docker compose ps`. If `pki` failed, delete the volume with `docker volume rm ips_pki` and restart. |
| "The server keys could not be loaded" in the browser | The React app cannot reach `/gateway-keys`. Check that the proxy is running and that you are on `https://`, not `http://`. |
| Face check returns 503 BUSY | Too many scans at once. The engine handles one at a time. Wait and retry. |
| "liveness failed" on every scan | With the stub engine, check that `ALLOW_FACE_STUB=1` is set. With the real engine, use good lighting, avoid screen glare, and follow the head turn prompt. |
| `face keys in <dir> are incomplete` | An earlier start stopped during key generation. Delete the contents of `FACE_KEY_DIR` and restart. |
| Email code does not arrive | Check `SMTP_USER`, `SMTP_PASS`, and `MAIL_FROM` in `.env`. Gmail needs an App Password. |
