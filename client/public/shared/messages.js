// Capture hints for apps/verify/outcome.js. A refused scan's `hint` is null or one of the
// server's whitelist (facetech_auth/contracts.py HINTS), re-exported from the SDK's copy.
export { CAPTURE_HINTS as HINTS, knownHint } from '/sdk/index.js';
