// Creates (or resets) one ready-to-use test user: email confirmed, ID photos approved, account
// active, signed in with email or phone and the password. Its face is not saved: it is added later
// from Account & Security (KYC needs the ID photos and the face).
//
//   npm run seed:user
//   npm run seed:user -- you@example.com "Full Name" +84901234567 "Passw0rd!"
//
// Without arguments: TEST_USER_EMAIL, TEST_USER_NAME, TEST_USER_PHONE and TEST_USER_PASSWORD from
// .env, or the defaults below. Safe to run again: an existing user with that email is reset (and
// gets this password), not duplicated.
import mongoose from 'mongoose'
import { connectDB } from '../src/config/db.js'
import User, { ACCOUNT_STATUS, FACE_STATUS, ID_REVIEW, USER_STATUS } from '../src/models/User.js'
import { passwordSchema } from '../src/validators/auth.validator.js'
import { nextApplicationId } from '../src/utils/applicationId.js'
import { normalizeEmail } from '../src/utils/normalize.js'

const [argEmail, argName, argPhone, argPassword] = process.argv.slice(2)
const email = normalizeEmail(argEmail ?? process.env.TEST_USER_EMAIL ?? 'user@example.com')
const fullName = argName ?? process.env.TEST_USER_NAME ?? 'Test User'
const phone = argPhone ?? process.env.TEST_USER_PHONE ?? '+84900000001'
const password = argPassword ?? process.env.TEST_USER_PASSWORD ?? 'Passw0rd!'

if (!email) {
  console.error('A valid email is needed')
  process.exit(1)
}
// The same rules as sign-up
const parsed = passwordSchema.safeParse(password)
if (!parsed.success) {
  console.error(parsed.error.issues[0].message)
  process.exit(1)
}

await connectDB()

const now = new Date()
let user = await User.findOne({ email })
if (user) {
  console.log(`Resetting user ${email}`)
} else {
  const phoneTaken = await User.exists({ phone })
  if (phoneTaken) {
    console.error(`The phone ${phone} belongs to another user: pass a different one as the third argument`)
    await mongoose.disconnect()
    process.exit(1)
  }
  user = new User({ email, phone, applicationId: await nextApplicationId() })
  console.log(`Creating user ${email}`)
}

Object.assign(user, {
  fullName,
  password,
  emailVerified: true,
  emailVerifiedAt: now,
  status: USER_STATUS.APPROVED,
  accountStatus: ACCOUNT_STATUS.ACTIVE,
  termsAcceptedAt: now,
  deletedAt: null,
  face: { status: FACE_STATUS.NONE },
  faceVerified: false,
  twoFactor: { enabled: false },
})
// Only the review status: the photos themselves are not needed to sign in
user.identity = { ...user.identity?.toObject?.(), documentType: 'national_id', status: ID_REVIEW.APPROVED, submittedAt: now, reviewedAt: now }

await user.save()
console.log(`Ready: ${email} (${user.applicationId}), password: ${password}`)

await mongoose.disconnect()
