import mongoose from 'mongoose'

// The face check's records (facetec db/schema.sql). Subjects and callers are stored only as
// HMAC-SHA-256 under the server's storage key; templates and results only encrypted.

/** A single-use nonce, bound to the key it was issued to, the operation and the face challenge. */
const nonceSchema = new mongoose.Schema(
  {
    nonce: { type: Buffer, required: true, unique: true },
    sigPk: { type: Buffer, required: true },
    op: { type: String, default: null },
    challenge: { type: Buffer, default: null }, // SHA-256 of the challenge nonce
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
  },
  { versionKey: false },
)
// Gone 10 minutes after it expires
nonceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 600 })

/** A saved face: the signed template record, AES-256-GCM under the storage key, the row key as AAD. */
const templateSchema = new mongoose.Schema(
  {
    subjectKey: { type: Buffer, required: true, unique: true },
    lastEnrolledBy: { type: Buffer, required: true },
    iv: { type: Buffer, required: true },
    ciphertext: { type: Buffer, required: true },
    tag: { type: Buffer, required: true },
    modelVersion: { type: String, default: '' },
    enrolledAt: { type: Date, required: true },
    // A match renews it; past TEMPLATE_TTL_DAYS it no longer counts
    renewedAt: { type: Date, required: true },
  },
  { versionKey: false },
)

/** A verify result, padded and encrypted, readable only with the key that made it. */
const resultSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    subjectKey: { type: Buffer, required: true, index: true },
    sigPk: { type: Buffer, required: true },
    iv: { type: Buffer, required: true },
    ciphertext: { type: Buffer, required: true },
    tag: { type: Buffer, required: true },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
)
resultSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 86400 })

/** One verify attempt per subject and caller address, for the lockout. */
const attemptSchema = new mongoose.Schema(
  {
    subjectKey: { type: Buffer, required: true },
    client: { type: Buffer, required: true },
    outcome: { type: String, enum: ['match', 'nomatch', 'refused'], required: true },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
)
attemptSchema.index({ subjectKey: 1, client: 1, at: -1 })
attemptSchema.index({ at: 1 }, { expireAfterSeconds: 86400 })

/** The activity log: every enrol, verify and face deletion, refusals included. */
const eventSchema = new mongoose.Schema(
  {
    route: { type: String, required: true },
    status: { type: Number, required: true },
    outcome: String,
    error: String,
    actor: String, // keyed hashes, hex
    subject: String,
    ms: Number,
    modelMs: Number,
    at: { type: Date, default: Date.now },
  },
  { versionKey: false },
)
eventSchema.index({ at: 1 }, { expireAfterSeconds: 30 * 86400 })

export const FaceNonce = mongoose.model('FaceNonce', nonceSchema)
export const FaceTemplate = mongoose.model('FaceTemplate', templateSchema)
export const FaceResult = mongoose.model('FaceResult', resultSchema)
export const FaceAttempt = mongoose.model('FaceAttempt', attemptSchema)
export const FaceEvent = mongoose.model('FaceEvent', eventSchema)
