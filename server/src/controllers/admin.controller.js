import env from '../config/env.js'
import Order, { ORDER_STATUS } from '../models/Order.js'
import User, { ACCOUNT_STATUS, FACE_STATUS, ID_REVIEW, USER_STATUS, hasIdPhotos, idPhotosStatus, kycFilter, kycStatusOf } from '../models/User.js'
import ApiError from '../utils/ApiError.js'
import { sendPrivateFile } from '../utils/atRest.js'
import { ensureApplicationId } from '../utils/applicationId.js'
import { maskPhone } from '../utils/mask.js'
import { normalizePhone } from '../utils/normalize.js'
import { VI, dateRange, sendExcel, stamp } from '../utils/excel.js'
import { sendAccountApprovedEmail, sendAccountRejectedEmail, sendIdentityPhotosRejectedEmail } from '../services/mail.service.js'
import { removePhotos } from '../services/identity.service.js'
import { describeAudit, diff, investorOf, summarizeChanges } from '../services/audit.service.js'
import { releasePendingCommissions } from '../services/commission.service.js'
import { forgetFace } from '../face/routes.js'
import WalletTransaction, { getWalletSummary } from '../models/WalletTransaction.js'
import { getSettings } from '../models/Setting.js'
import { roundShares } from '../utils/shares.js'
import { deleteNoShareAccount, findNoShareAccounts, softDeleteUser } from '../services/accountCleanup.service.js'
import { teamSales } from '../services/network.service.js'

const userRecord = (u) => ({ type: 'user', id: u.id, ref: u.applicationId ?? u.referralCode ?? u.email })

const IMAGE_FIELDS = { front: 'frontImage', back: 'backImage', supporting: 'supportingImage' }
const DAY = 24 * 60 * 60 * 1000

// Deleted users are hidden. KYC review only concerns users who confirmed their email;
// the others are listed too (as "email not verified") so an admin can activate them by hand.
const ALL_USERS = { deletedAt: null }
const BASE_FILTER = { emailVerified: true, deletedAt: null }

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function buildFilter({ q, kycStatus, idStatus, emailStatus, faceStatus, accountStatus, registeredWithin, submittedWithin, from, to }) {
  const filter = { ...ALL_USERS }
  if (from || to) filter.createdAt = dateRange(from, to)
  // The admin review of the 3 identity photos
  if (idStatus) filter['identity.status'] = idStatus === ID_REVIEW.NONE ? { $in: [ID_REVIEW.NONE, null] } : idStatus
  // A face is saved (approved at once) or not
  if (faceStatus) filter.faceVerified = faceStatus === FACE_STATUS.APPROVED ? true : { $ne: true }
  if (emailStatus) filter.emailVerified = emailStatus === 'verified'
  // A KYC status (complete, incomplete, rejected: User.js kycStatusOf) only means something once the email is confirmed
  if (kycStatus) Object.assign(filter, kycFilter(kycStatus), { emailVerified: true })
  if (accountStatus) filter.accountStatus = accountStatus
  if (registeredWithin) filter.createdAt = { ...filter.createdAt, $gte: new Date(Date.now() - registeredWithin * DAY) }
  if (submittedWithin) filter.emailVerifiedAt = { $gte: new Date(Date.now() - submittedWithin * DAY) }
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i')
    const digits = q.replace(/\D/g, '')
    filter.$or = [
      { fullName: rx },
      { email: rx },
      { referralCode: rx },
      { applicationId: rx },
      ...(digits.length >= 3 ? [{ phone: new RegExp(escapeRegex(digits)) }] : []),
    ]
  }
  return filter
}

/** Row shown in the admin table — the email is shown in full, the phone number is masked. */
const toListItem = (u) => ({
  id: u.id,
  applicationId: u.applicationId,
  fullName: u.fullName,
  email: u.email,
  phone: maskPhone(u.phone),
  referralCode: u.referralCode,
  referredBy: u.referredBy ? { id: u.referredBy.id, fullName: u.referredBy.fullName, referralCode: u.referredBy.referralCode } : null,
  registeredAt: u.createdAt,
  emailVerified: !!u.emailVerified,
  faceStatus: u.faceVerified ? FACE_STATUS.APPROVED : FACE_STATUS.NONE,
  submittedAt: u.emailVerifiedAt,
  kycStatus: kycStatusOf(u),
  idStatus: idPhotosStatus(u),
  accountStatus: u.accountStatus,
})

async function findUserOrThrow(id, { allowDeleted = false } = {}) {
  const user = await User.findById(id)
  if (!user) throw new ApiError(404, 'User not found')
  if (user.deletedAt && !allowDeleted) throw new ApiError(409, 'This user has been deleted')
  return user
}

export async function listUsers(req, res) {
  const { page, limit, ...filters } = req.validatedQuery
  const filter = buildFilter(filters)

  const [items, total] = await Promise.all([
    User.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('referredBy', 'fullName referralCode'),
    User.countDocuments(filter),
  ])

  res.json({ data: items.map(toListItem), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } })
}

/** Accounts past the deadline with no shares, and why each one is (or is not) safe to delete. */
export async function listNoShareUsers(req, res) {
  const { page, limit } = req.validatedQuery
  const { items, total } = await findNoShareAccounts({ page, limit })
  res.json({ data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } })
}

async function findNoShareRow(id) {
  const user = await findUserOrThrow(id)
  const [row] = (await findNoShareAccounts({ id: user.id, limit: 1 })).items
  if (!row) throw new ApiError(409, 'This user is not on the no-shares list (it has shares, is too recent, or was kept)')
  return { user, row }
}

/** Soft delete from the no-shares list; refused while a payment is in flight or the wallet has activity. */
export async function deleteNoShareUser(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const { user, row } = await findNoShareRow(req.params.id)
  if (!row.canDelete) throw new ApiError(409, `This user cannot be deleted: ${row.blockers.join(', ')}`)
  const reason = req.body.reason || `No shares within ${env.noShareAccountHours} hours of registration`
  describeAudit(req, {
    investor: investorOf(user),
    record: userRecord(user),
    description: `Deleted ${user.fullName} (no shares): ${reason}`,
    changes: [{ field: 'Account', from: 'Active', to: 'Deleted' }],
  })
  const orphaned = await deleteNoShareAccount(user, { reason, adminId: req.admin._id })
  res.json({ data: { id: user.id, orphaned } })
}

/** "Skip": keep this account; it leaves the no-shares list for good. */
export async function keepNoShareUser(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const { user } = await findNoShareRow(req.params.id)
  describeAudit(req, {
    investor: investorOf(user),
    record: userRecord(user),
    description: `Kept ${user.fullName} although they have no shares`,
  })
  user.noShareDismissedAt = new Date()
  user.noShareDismissedBy = req.admin._id
  await user.save()
  res.json({ data: { id: user.id } })
}

export async function getUserStats(req, res) {
  // KYC: pending = incomplete, approved = complete (User.js kycStatusOf)
  const [pending, approved, rejected, locked, unverified, photosPending, noShare] = await Promise.all([
    ...[USER_STATUS.PENDING, USER_STATUS.APPROVED, USER_STATUS.REJECTED].map((k) => User.countDocuments({ ...BASE_FILTER, ...kycFilter(k) })),
    User.countDocuments({ ...BASE_FILTER, accountStatus: ACCOUNT_STATUS.LOCKED }),
    User.countDocuments({ ...ALL_USERS, emailVerified: false }),
    User.countDocuments({ ...BASE_FILTER, 'identity.status': ID_REVIEW.PENDING }),
    findNoShareAccounts({ limit: 1 }).then((r) => r.total),
  ])
  res.json({ data: { total: pending + approved + rejected + unverified, unverified, pending, approved, rejected, locked, photosPending, noShare } })
}

export async function exportUsers(req, res) {
  const { ids, ...filters } = req.validatedQuery
  const filter = ids?.length ? { ...ALL_USERS, _id: { $in: ids } } : buildFilter(filters)
  const users = await User.find(filter).sort({ createdAt: -1 }).limit(50_000).populate('referredBy', 'fullName referralCode')

  await sendExcel(res, {
    filename: `danh-sach-nguoi-dung-${stamp()}.xlsx`,
    sheet: 'Người dùng',
    columns: [
      { header: 'Mã hồ sơ', key: 'applicationId', width: 16 },
      { header: 'Họ và tên', key: 'fullName', width: 26 },
      { header: 'Email', key: 'email', width: 32 },
      { header: 'Số điện thoại', key: 'phone', width: 18 },
      { header: 'Mã giới thiệu', key: 'referralCode', width: 16 },
      { header: 'Người giới thiệu', key: 'referrerName', width: 26 },
      { header: 'Mã giới thiệu của người giới thiệu', key: 'referrerCode', width: 22 },
      { header: 'Ngày đăng ký', key: 'createdAt', width: 18, format: 'datetime' },
      { header: 'Ngày xác thực email', key: 'emailVerifiedAt', width: 18, format: 'datetime' },
      { header: 'Email đã xác thực', key: 'emailVerified', width: 14 },
      { header: 'Trạng thái KYC', key: 'status', width: 16 },
      { header: 'Face scan', key: 'face', width: 14 },
      { header: 'Trạng thái tài khoản', key: 'accountStatus', width: 18 },
    ],
    rows: users.map((u) => ({
      applicationId: u.applicationId,
      fullName: u.fullName,
      email: u.email,
      phone: u.phone,
      referralCode: u.referralCode,
      referrerName: u.referredBy?.fullName,
      referrerCode: u.referredBy?.referralCode,
      createdAt: u.createdAt,
      emailVerifiedAt: u.emailVerifiedAt,
      emailVerified: VI.yesNo(u.emailVerified),
      status: VI.kycStatus[kycStatusOf(u)],
      face: VI.faceStatus[u.faceVerified ? 'approved' : 'none'],
      accountStatus: VI.accountStatus[u.accountStatus] ?? u.accountStatus,
    })),
  })
}

/** Shares the user holds (completed orders), what they paid, current value, plus the prices/rates a manual order needs. */
async function getHoldings(userId) {
  const [settings, rows] = await Promise.all([
    getSettings(),
    Order.aggregate([
      { $match: { user: userId, status: ORDER_STATUS.COMPLETED } },
      { $group: { _id: '$shareType', shares: { $sum: '$shares' }, cents: { $sum: '$amountCents' }, orders: { $sum: 1 } } },
    ]),
  ])
  const byClass = {}
  let totalShares = 0
  let totalInvested = 0
  let totalValue = 0
  for (const t of ['A', 'B']) {
    const r = rows.find((x) => x._id === t)
    const shares = roundShares(r?.shares ?? 0)
    const price = settings.shares[t].priceCents / 100
    byClass[t] = {
      label: settings.shares[t].label,
      shares,
      orders: r?.orders ?? 0,
      invested: (r?.cents ?? 0) / 100,
      price,
      value: Math.round(shares * settings.shares[t].priceCents) / 100,
      commissionPct: settings.commissionPct[t],
    }
    totalShares += shares
    totalInvested += byClass[t].invested
    totalValue += byClass[t].value
  }
  return { ...byClass, totalShares: roundShares(totalShares), totalInvested, totalValue }
}

export async function getUser(req, res) {
  const user = await findUserOrThrow(req.params.id, { allowDeleted: true })
  await ensureApplicationId(user)
  await user.populate('referredBy', 'fullName email referralCode')
  await user.populate('reviewedBy', 'fullName email')
  const [wallet, holdings, adjustments] = await Promise.all([
    getWalletSummary(user._id),
    getHoldings(user._id),
    WalletTransaction.find({ user: user._id, type: 'admin_adjustment' }).sort({ createdAt: -1 }).limit(5).populate('adjustedBy', 'fullName'),
  ])
  res.json({
    data: {
      ...user.toJSON(),
      // Commission wallet, in USDT: what they can withdraw, what waits for KYC approval, what's been paid out
      holdings,
      wallet: {
        available: wallet.availableCents / 100,
        pending: wallet.pendingCents / 100,
        requested: wallet.requestedCents / 100,
        withdrawn: wallet.withdrawnCents / 100,
        earned: wallet.earnedCents / 100,
        adjusted: wallet.adjustmentCents / 100,
        adjustments: adjustments.map((a) => ({ id: a.id, amount: a.amountCents / 100, reason: a.reason, by: a.adjustedBy?.fullName ?? null, date: a.createdAt })),
        address: user.withdrawalWallet?.address ?? null,
        // Oldest first; a wallet saved before history existed shows as a single entry
        addressHistory: user.withdrawalWalletHistory?.length
          ? user.withdrawalWalletHistory.map((h) => ({ address: h.address, previousAddress: h.previousAddress ?? null, date: h.changedAt, ip: h.ip ?? null }))
          : user.withdrawalWallet?.address
            ? [{ address: user.withdrawalWallet.address, previousAddress: null, date: user.withdrawalWallet.updatedAt ?? null, ip: null }]
            : [],
      },
    },
  })
}

export async function getIdentityImage(req, res) {
  const { id, side } = req.params
  if (!IMAGE_FIELDS[side]) throw new ApiError(404, 'Image not found')

  const user = await findUserOrThrow(id, { allowDeleted: true })
  const filename = user.identity?.[IMAGE_FIELDS[side]]
  if (!filename) throw new ApiError(404, 'Image not found')

  await sendPrivateFile(res, env.kyc.dir, filename)
}

/**
 * Approves the account again after a rejection (an account is approved when it signs up). KYC itself
 * needs no approval: it is complete with the 3 identity photos and the face (User.js).
 */
export async function approveUser(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  describeAudit(req, { investor: investorOf(user), record: userRecord(user), description: `Account of ${user.fullName} approved`, changes: [{ field: 'Account', from: user.status, to: USER_STATUS.APPROVED }] })
  if (!user.emailVerified) throw new ApiError(400, 'User has not verified their email yet')

  user.status = USER_STATUS.APPROVED
  user.rejectionReason = undefined
  user.reviewedAt = new Date()
  user.reviewedBy = req.admin._id
  await user.save()
  // Commissions this user earned (or generated) while unapproved become withdrawable now
  const released = await releasePendingCommissions(user._id)
  if (released) describeAudit(req, { description: `Account of ${user.fullName} approved; released ${released} pending commission(s)` })

  sendAccountApprovedEmail(user).catch((err) => console.error('Failed to send approval email:', err.message))
  res.json({ data: user })
}

export async function rejectUser(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  describeAudit(req, { investor: investorOf(user), record: userRecord(user), description: `Rejected: ${req.body.reason}`, changes: [{ field: 'Account', from: user.status, to: USER_STATUS.REJECTED }] })

  user.status = USER_STATUS.REJECTED
  user.rejectionReason = req.body.reason
  user.reviewedAt = new Date()
  user.reviewedBy = req.admin._id
  await user.save()

  sendAccountRejectedEmail(user).catch((err) => console.error('Failed to send rejection email:', err.message))
  res.json({ data: user })
}

export async function lockUser(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  describeAudit(req, { investor: investorOf(user), record: userRecord(user), description: `Locked: ${req.body.reason}` })
  user.accountStatus = ACCOUNT_STATUS.LOCKED
  user.lockedAt = new Date()
  user.lockedReason = req.body.reason
  await user.save()
  res.json({ data: user })
}

export async function unlockUser(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  describeAudit(req, { investor: investorOf(user), record: userRecord(user), description: `Account of ${user.fullName} unlocked` })
  user.accountStatus = ACCOUNT_STATUS.ACTIVE
  user.lockedAt = undefined
  user.lockedReason = undefined
  await user.save()
  res.json({ data: user })
}

const referrerLabel = (u) => (u ? `${u.fullName} (${u.referralCode})` : 'None')

/** Re-parents a user in the referral tree. Commissions already paid stay with the previous referrer. */
export async function changeReferrer(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  const { referralCode } = req.body

  const previous = user.referredBy ? await User.findById(user.referredBy).select('fullName referralCode') : null
  let next = null
  if (referralCode) {
    next = await User.findOne({ referralCode, deletedAt: null }).select('fullName referralCode referredBy')
    if (!next) throw new ApiError(404, 'Referral code does not exist', { referralCode: 'Referral code does not exist' })
    if (next.id === user.id) throw new ApiError(400, 'A user cannot be their own referrer', { referralCode: 'Cannot refer themselves' })

    // The new referrer must not already sit below this user, or the tree would loop
    let cursor = next.referredBy
    for (let hops = 0; cursor && hops < 1000; hops++) {
      if (String(cursor) === user.id) {
        throw new ApiError(409, 'This user is already above the new referrer in the network', { referralCode: 'Would create a referral loop' })
      }
      cursor = (await User.findById(cursor).select('referredBy'))?.referredBy
    }
  }
  if (String(previous?._id ?? '') === String(next?._id ?? '')) throw new ApiError(400, 'The user already has this referrer', { referralCode: 'No change' })

  user.referredBy = next?._id ?? null
  await user.save()

  describeAudit(req, {
    investor: investorOf(user),
    record: userRecord(user),
    description: `Referrer changed: ${referrerLabel(previous)} → ${referrerLabel(next)}`,
    changes: [{ field: 'Referred by', from: referrerLabel(previous), to: referrerLabel(next) }],
  })
  await user.populate('referredBy', 'fullName email referralCode')
  res.json({ data: user })
}

/** Edits a user's name, email and / or phone. Only what actually changes is saved and written to the audit log. */
export async function updateUser(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  const { fullName, email, phoneCountry, phoneNumber } = req.body

  const next = {}
  if (fullName !== undefined) next.fullName = fullName
  if (email !== undefined) next.email = email
  if (phoneNumber !== undefined) {
    const phone = normalizePhone(phoneNumber, phoneCountry)
    if (!phone) throw new ApiError(400, 'Invalid phone number', { phoneNumber: 'Invalid phone number' })
    next.phone = phone
    next.phoneCountry = phoneCountry
  }

  const before = { fullName: user.fullName, email: user.email, phone: user.phone, phoneCountry: user.phoneCountry }
  const changes = diff(before, next, { fullName: 'Full name', email: 'Email', phone: 'Phone', phoneCountry: 'Phone country' })
  describeAudit(req, { investor: investorOf(user), record: userRecord(user) })
  if (!changes.length) throw new ApiError(400, 'Nothing was changed')

  // Email and phone are unique across every account (the indexes), so a taken one is refused up front
  const [emailTaken, phoneTaken] = await Promise.all([
    next.email && next.email !== user.email ? User.exists({ email: next.email, _id: { $ne: user._id } }) : null,
    next.phone && next.phone !== user.phone ? User.exists({ phone: next.phone, _id: { $ne: user._id } }) : null,
  ])
  const details = {}
  if (emailTaken) details.email = 'Email is already used by another account'
  if (phoneTaken) details.phoneNumber = 'Phone number is already used by another account'
  if (Object.keys(details).length) throw new ApiError(409, Object.values(details)[0], details)

  user.set(next)
  await user.save()

  describeAudit(req, {
    investor: investorOf(user),
    record: userRecord(user),
    description: `Profile of ${before.fullName} edited: ${summarizeChanges(changes, 5)}`,
    changes,
  })
  await user.populate('referredBy', 'fullName email referralCode')
  res.json({ data: user })
}

/**
 * Soft delete. The account can no longer sign in or appear in lists, and its email, phone and
 * unfinished-payment transaction hashes are released so a new account can use them again.
 */
export async function deleteUser(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)

  const waiting = await Order.countDocuments({ user: user._id, status: { $in: [ORDER_STATUS.VERIFYING, ORDER_STATUS.PENDING_REVIEW] } })
  if (waiting) {
    throw new ApiError(409, `This user has ${waiting} order(s) waiting for payment review. Approve or reject them before deleting the user.`)
  }
  describeAudit(req, {
    investor: investorOf(user),
    record: userRecord(user),
    description: `Deleted ${user.fullName}${req.body.reason ? `: ${req.body.reason}` : ''}`,
    changes: [{ field: 'Account', from: 'Active', to: 'Deleted' }],
  })

  await softDeleteUser(user, { reason: req.body.reason, adminId: req.admin._id })

  res.json({ data: user })
}

/** Activates an account whose verification email never arrived. KYC review is still needed afterwards. */
export async function verifyUserEmail(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  if (user.emailVerified) throw new ApiError(409, 'This user has already verified their email')
  describeAudit(req, {
    investor: investorOf(user),
    record: userRecord(user),
    description: `Email of ${user.fullName} verified manually by an admin`,
    changes: [{ field: 'Email verified', from: 'No', to: 'Yes' }],
  })

  user.emailVerified = true
  user.emailVerifiedAt = new Date()
  user.emailVerification = undefined
  await user.save()
  res.json({ data: user })
}

/**
 * Deletes the user's saved face (Face ID): their KYC is incomplete again until they add one, which is
 * compared with every other account's like any new face. For a face saved on the wrong account.
 */
export async function deleteFace(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id, { allowDeleted: true })
  const deleted = await forgetFace(user._id)
  if (!deleted && !user.faceVerified) throw new ApiError(409, 'This user has no Face ID to delete', undefined, 'NO_FACE')
  describeAudit(req, {
    investor: investorOf(user),
    record: userRecord(user),
    description: `Face ID of ${user.fullName} deleted${req.body.reason ? `: ${req.body.reason}` : ''}`,
    changes: [{ field: 'Face ID', from: 'Saved', to: 'Not added' }],
  })
  res.json({ data: await User.findById(user._id) })
}

/** Approves the 3 identity photos waiting for review: with the face saved, KYC is complete and held commission is released. */
export async function approveIdentity(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  if (idPhotosStatus(user) !== ID_REVIEW.PENDING || !hasIdPhotos(user)) throw new ApiError(409, 'There are no identity photos waiting for review', undefined, 'NO_PHOTOS_TO_REVIEW')
  user.identity.status = ID_REVIEW.APPROVED
  user.identity.reviewedAt = new Date()
  user.identity.reviewedBy = req.admin._id
  user.identity.rejectionReason = undefined
  await user.save()
  describeAudit(req, { investor: investorOf(user), record: userRecord(user), description: `Identity photos of ${user.fullName} approved`, changes: [{ field: 'Identity photos', from: ID_REVIEW.PENDING, to: ID_REVIEW.APPROVED }] })
  // Referrers' commission from this user's purchases was waiting for their KYC
  const released = await releasePendingCommissions(user._id)
  if (released) describeAudit(req, { description: `Identity photos of ${user.fullName} approved; released ${released} pending commission(s)` })
  res.json({ data: user })
}

/** Rejects the 3 identity photos: they are removed, and the user uploads 3 new ones, which go to review again. */
export async function rejectIdentity(req, res) {
  describeAudit(req, { record: { type: 'user', id: req.params.id } })
  const user = await findUserOrThrow(req.params.id)
  const from = idPhotosStatus(user)
  if (from !== ID_REVIEW.PENDING && from !== ID_REVIEW.APPROVED) throw new ApiError(409, 'There are no identity photos to reject', undefined, 'NO_PHOTOS_TO_REVIEW')
  await removePhotos(user)
  user.identity.status = ID_REVIEW.REJECTED
  user.identity.reviewedAt = new Date()
  user.identity.reviewedBy = req.admin._id
  user.identity.rejectionReason = req.body.reason
  await user.save()
  describeAudit(req, { investor: investorOf(user), record: userRecord(user), description: `Identity photos of ${user.fullName} rejected: ${req.body.reason}`, changes: [{ field: 'Identity photos', from, to: ID_REVIEW.REJECTED }] })
  sendIdentityPhotosRejectedEmail(user, req.body.reason).catch((err) => console.error('Failed to send identity photos rejection email:', err.message))
  res.json({ data: user })
}

const NETWORK_LEVELS = 3 // same depth the investor sees: F1 – F3
const NETWORK_MAX_MEMBERS = 2000

/** A user's downline down to F3, with what each member bought and the commission F1 purchases earned the user. */
export async function getUserNetwork(req, res) {
  const root = await findUserOrThrow(req.params.id, { allowDeleted: true })

  const members = []
  let parents = [root._id]
  for (let level = 1; level <= NETWORK_LEVELS && parents.length && members.length < NETWORK_MAX_MEMBERS; level++) {
    const rows = await User.find({ referredBy: { $in: parents }, deletedAt: null })
      .select('fullName referralCode referredBy createdAt status accountStatus emailVerified faceVerified identity')
      .sort({ createdAt: -1 })
      .limit(NETWORK_MAX_MEMBERS - members.length)
      .lean()
    rows.forEach((u) => members.push({ ...u, level }))
    parents = rows.map((u) => u._id)
  }

  const ids = members.map((m) => m._id)
  const [sales, orders, commissions] = await Promise.all([
    teamSales(root._id), // the whole downline, however deep, not just the F1–F3 listed below
    Order.aggregate([
      { $match: { user: { $in: ids }, status: ORDER_STATUS.COMPLETED } },
      { $group: { _id: '$user', cents: { $sum: '$amountCents' }, count: { $sum: 1 } } },
    ]),
    // Commission is paid on F1 purchases only: what each direct referral earned this user
    WalletTransaction.aggregate([
      { $match: { user: root._id, type: 'referral_commission', fromUser: { $in: ids } } },
      { $group: { _id: { buyer: '$fromUser', status: '$status' }, cents: { $sum: '$amountCents' } } },
    ]),
  ])
  const bought = Object.fromEntries(orders.map((o) => [String(o._id), o]))
  const earned = {}
  for (const c of commissions) {
    const key = String(c._id.buyer)
    earned[key] ??= { available: 0, pending: 0 }
    earned[key][(c._id.status ?? 'available') === 'pending' ? 'pending' : 'available'] += c.cents
  }

  const items = members.map((m) => ({
    id: String(m._id),
    parentId: String(m.referredBy),
    level: m.level,
    fullName: m.fullName,
    referralCode: m.referralCode,
    joinedAt: m.createdAt,
    kycStatus: kycStatusOf(m),
    accountStatus: m.accountStatus,
    emailVerified: !!m.emailVerified,
    faceStatus: m.faceVerified ? FACE_STATUS.APPROVED : FACE_STATUS.NONE,
    purchases: bought[String(m._id)]?.count ?? 0,
    purchased: (bought[String(m._id)]?.cents ?? 0) / 100,
    commission: m.level === 1 ? { available: (earned[String(m._id)]?.available ?? 0) / 100, pending: (earned[String(m._id)]?.pending ?? 0) / 100 } : null,
  }))

  res.json({
    data: {
      root: { id: root.id, fullName: root.fullName, referralCode: root.referralCode },
      members: items,
      summary: {
        total: items.length,
        levels: [1, 2, 3].map((l) => items.filter((m) => m.level === l).length),
        buyers: items.filter((m) => m.purchases > 0).length,
        // Team sales: USDT the whole downline has paid (all levels), per level for F1–F3 and for F4 and deeper
        purchased: sales.totalCents / 100,
        purchasedByLevel: sales.levelCents.map((c) => c / 100),
        purchasedDeeper: sales.deeperCents / 100,
        downlineTotal: sales.members,
        truncated: items.length >= NETWORK_MAX_MEMBERS,
      },
    },
  })
}
