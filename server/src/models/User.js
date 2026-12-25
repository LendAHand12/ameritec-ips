import mongoose from 'mongoose'
import bcrypt from 'bcryptjs'
import { generateReferralCode } from '../utils/referralCode.js'
import { decryptSecret, encryptSecret } from '../utils/secretBox.js'

export const DOCUMENT_TYPES = ['national_id', 'passport', 'drivers_license']
export const USER_STATUS = { PENDING: 'pending', APPROVED: 'approved', REJECTED: 'rejected' }
export const FACE_STATUS = { NONE: 'none', PENDING: 'pending', APPROVED: 'approved', REJECTED: 'rejected' }

// The 3 identity photos (the document's front and back, and the person holding it), reviewed by an
// admin: none (some missing), pending (all 3 in, waiting), approved, or rejected (removed, to upload again)
export const ID_REVIEW = { NONE: 'none', PENDING: 'pending', APPROVED: 'approved', REJECTED: 'rejected' }
export const ID_PHOTO_FIELDS = ['frontImage', 'backImage', 'supportingImage']
export const hasIdPhotos = (u) => ID_PHOTO_FIELDS.every((f) => !!u?.identity?.[f])
export const idPhotosStatus = (u) => u?.identity?.status ?? ID_REVIEW.NONE
// KYC is complete with the identity photos approved by an admin and the face saved with the face check
// (face/routes.js, approved automatically). An admin can also reject or lock the account itself
// (status, accountStatus), which is separate.
export const isKycComplete = (u) => idPhotosStatus(u) === ID_REVIEW.APPROVED && !!u?.faceVerified
/** The KYC status shown everywhere: rejected (the account), approved (complete) or pending (incomplete). */
export const kycStatusOf = (u) =>
  u?.status === USER_STATUS.REJECTED ? USER_STATUS.REJECTED : isKycComplete(u) ? USER_STATUS.APPROVED : USER_STATUS.PENDING
/** isKycComplete as a query filter. */
export const KYC_COMPLETE = { faceVerified: true, 'identity.status': ID_REVIEW.APPROVED }
/** isKycComplete as an aggregation expression on a user document. */
export const KYC_COMPLETE_EXPR = { $and: [{ $eq: ['$faceVerified', true] }, { $eq: ['$identity.status', ID_REVIEW.APPROVED] }] }
/** The users with this KYC status (kycStatusOf). */
export function kycFilter(status) {
  if (status === USER_STATUS.REJECTED) return { status: USER_STATUS.REJECTED }
  const open = { status: { $ne: USER_STATUS.REJECTED } }
  return status === USER_STATUS.APPROVED ? { ...open, ...KYC_COMPLETE } : { ...open, $nor: [KYC_COMPLETE] }
}
export const ACCOUNT_STATUS = { ACTIVE: 'active', LOCKED: 'locked' }

const emailVerificationSchema = new mongoose.Schema(
  {
    codeHash: String,
    expiresAt: Date,
    attempts: { type: Number, default: 0 },
    lastSentAt: Date,
    // Tries across every code since failuresSince: a new code does not reset them
    failures: { type: Number, default: 0 },
    failuresSince: Date,
  },
  { _id: false },
)

const userSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    phone: { type: String, required: true, unique: true },
    phoneCountry: { type: String, uppercase: true },
    password: { type: String, required: true, select: false },

    referralCode: { type: String, unique: true },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },

    identity: {
      documentType: { type: String, enum: DOCUMENT_TYPES },
      frontImage: String,
      backImage: String,
      supportingImage: String,
      // The admin review of the 3 photos (ID_REVIEW above)
      status: { type: String, enum: Object.values(ID_REVIEW), default: ID_REVIEW.NONE },
      submittedAt: Date,
      reviewedAt: Date,
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
      rejectionReason: String,
    },
    // Optional: added from Account & Security, half of KYC (above). True once the face is saved with
    // its liveness check passed (the face check, face/routes.js)
    faceVerified: { type: Boolean, default: false },
    // The saved face itself is a signed, encrypted template in FaceTemplate; no image is kept
    face: {
      status: { type: String, enum: Object.values(FACE_STATUS), default: FACE_STATUS.NONE },
      submittedAt: Date,
      reviewedAt: Date,
      reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
      rejectionReason: String,
    },
    termsAcceptedAt: Date,

    twoFactor: {
      enabled: { type: Boolean, default: false },
      secret: { type: String, select: false, get: decryptSecret, set: encryptSecret },
      // Last accepted TOTP time-step, prevents replaying the same code
      lastUsedStep: { type: Number, select: false },
    },

    emailVerified: { type: Boolean, default: false },
    emailVerifiedAt: Date,
    emailVerification: { type: emailVerificationSchema, select: false },

    applicationId: { type: String, unique: true, sparse: true },
    status: { type: String, enum: Object.values(USER_STATUS), default: USER_STATUS.PENDING, index: true },
    rejectionReason: String,

    // Independent of KYC: an admin can lock any account
    accountStatus: { type: String, enum: Object.values(ACCOUNT_STATUS), default: ACCOUNT_STATUS.ACTIVE, index: true },
    lockedAt: Date,
    lockedReason: String,
    reviewedAt: Date,
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },

    // Soft delete: the row stays for history, but its email / phone are freed for new accounts
    deletedAt: { type: Date, default: null, index: true },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    // An admin looked at this account on the "no shares" list and chose to keep it: it is not listed again
    noShareDismissedAt: { type: Date, default: null },
    noShareDismissedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    deletedSnapshot: { email: String, phone: String, applicationId: String, referralCode: String, reason: String },

    // Where commission withdrawals are paid (USDT, BNB Smart Chain). Changing it needs an authenticator code.
    withdrawalWallet: { address: String, updatedAt: Date },
    // Every address the user has saved, newest last. Never shown to the user; admins see it on the profile.
    withdrawalWalletHistory: {
      type: [{ address: String, previousAddress: String, changedAt: Date, ip: String, _id: false }],
      default: undefined,
    },

    passwordReset: { type: emailVerificationSchema, select: false },
    // Wrong passwords / codes in a row; reaching the limit locks sign-in for a while (see loginGuard.service.js)
    loginAttempts: { type: { count: { type: Number, default: 0 }, lockedUntil: Date }, select: false, _id: false },
    passwordChangedAt: Date,
    // "Sign out of other devices": sessions issued before this are no longer valid
    sessionsRevokedAt: Date,
  },
  {
    timestamps: true,
    toJSON: {
      transform(doc, ret) {
        delete ret.password
        delete ret.passwordReset
        delete ret.emailVerification
        delete ret.loginAttempts
        delete ret.withdrawalWalletHistory
        delete ret.__v
        ret.kycStatus = kycStatusOf(doc)
        if (ret.twoFactor) {
          delete ret.twoFactor.secret
          delete ret.twoFactor.lastUsedStep
        }
        return ret
      },
    },
  },
)

userSchema.pre('save', async function () {
  if (this.isModified('password')) {
    this.password = await bcrypt.hash(this.password, 12)
  }
  if (!this.referralCode) {
    do this.referralCode = generateReferralCode()
    while (await this.constructor.exists({ referralCode: this.referralCode }))
  }
})

userSchema.methods.comparePassword = function (candidate) {
  return bcrypt.compare(candidate, this.password)
}

export default mongoose.model('User', userSchema)
