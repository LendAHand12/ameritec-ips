import fs from 'fs'
import path from 'path'
import env from '../config/env.js'
import mongoose from 'mongoose'
import User, { kycStatusOf } from '../models/User.js'
import Order, { ORDER_STATUS } from '../models/Order.js'
import WalletTransaction from '../models/WalletTransaction.js'
import Withdrawal from '../models/Withdrawal.js'

const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

/**
 * Soft delete. The account can no longer sign in or appear in lists, and its email, phone and
 * unfinished-payment transaction hashes are released so a new account can use them again.
 */
export async function softDeleteUser(user, { reason, adminId } = {}) {
  // Unpaid orders are cancelled; unfinished orders give their tx hash back. Completed orders keep it
  // so a payment that already bought shares can never be claimed twice.
  await Order.updateMany({ user: user._id, status: { $in: [ORDER_STATUS.AWAITING_PAYMENT, ORDER_STATUS.PAYING] } }, { status: ORDER_STATUS.CANCELLED })
  await Order.updateMany({ user: user._id, status: { $ne: ORDER_STATUS.COMPLETED }, txHash: { $exists: true } }, [
    { $set: { releasedTxHash: '$txHash' } },
    { $unset: 'txHash' },
  ])

  user.deletedSnapshot = {
    email: user.email,
    phone: user.phone,
    applicationId: user.applicationId,
    referralCode: user.referralCode,
    reason,
  }
  user.email = `deleted+${user.id}@deleted.invalid`
  user.phone = `deleted:${user.id}`
  user.deletedAt = new Date()
  if (adminId) user.deletedBy = adminId
  await user.save()
}

const HOURS_MS = HOUR

export const removeKycFiles = (user) =>
  Promise.all(
    Object.values(user.identity?.toObject?.() ?? user.identity ?? {})
      .filter((v) => typeof v === 'string' && /\.(jpg|png|webp)$/.test(v))
      .map((name) => fs.promises.unlink(path.join(path.resolve(env.kyc.dir), path.basename(name))).catch(() => {})),
  )

/**
 * Deletes sign-ups that never confirmed their email, together with their ID photos.
 * Accounts that already referred someone are kept so the referral tree stays intact.
 */
export async function removeUnverifiedAccounts(filter = {}) {
  const users = await User.find({ emailVerified: false, deletedAt: null, ...filter }).select('identity')
  let removed = 0
  for (const user of users) {
    if (await User.exists({ referredBy: user._id })) continue
    await removeKycFiles(user)
    await User.deleteOne({ _id: user._id, emailVerified: false })
    removed++
  }
  return removed
}

/** Background job: abandoned sign-ups would otherwise pile up (and keep their ID photos on disk) forever. */
export function startUnverifiedCleanup(intervalMs = 60 * 60 * 1000) {
  const tick = () =>
    removeUnverifiedAccounts({ createdAt: { $lt: new Date(Date.now() - env.unverifiedAccountDays * DAY) } })
      .then((n) => n && console.log(`Removed ${n} unverified sign-up(s)`))
      .catch((err) => console.error('Unverified sign-up cleanup failed:', err.message))
  tick()
  return setInterval(tick, intervalMs)
}

/**
 * Accounts older than env.noShareAccountHours with no completed order (a purchase or shares credited by an
 * admin), that an admin has not chosen to keep. Each row says why deleting it needs care: referrals,
 * unverified email, a payment in flight or under review (deleting cancels it), ... and what blocks it:
 * wallet activity.
 */
export async function findNoShareAccounts({ page = 1, limit = 10, id } = {}) {
  const cutoff = new Date(Date.now() - env.noShareAccountHours * HOURS_MS)
  const count = (from, match, as) => ({
    $lookup: { from, localField: '_id', foreignField: 'user', as, pipeline: [{ $match: match }, { $project: { _id: 1 } }] },
  })
  const [out] = await User.aggregate([
    { $match: { deletedAt: null, noShareDismissedAt: null, createdAt: { $lt: cutoff }, ...(id && { _id: new mongoose.Types.ObjectId(String(id)) }) } },
    count(Order.collection.name, { status: ORDER_STATUS.COMPLETED }, 'completed'),
    { $match: { completed: { $size: 0 } } },
    count(Order.collection.name, { status: { $in: [ORDER_STATUS.PAYING, ORDER_STATUS.VERIFYING, ORDER_STATUS.PENDING_REVIEW] } }, 'inFlight'),
    count(WalletTransaction.collection.name, {}, 'wallet'),
    count(Withdrawal.collection.name, {}, 'withdrawals'),
    { $lookup: { from: User.collection.name, localField: '_id', foreignField: 'referredBy', as: 'referees', pipeline: [{ $match: { deletedAt: null } }, { $project: { _id: 1 } }] } },
    { $lookup: { from: User.collection.name, localField: 'referredBy', foreignField: '_id', as: 'referrer', pipeline: [{ $project: { fullName: 1, referralCode: 1 } }] } },
    { $sort: { createdAt: -1 } },
    {
      $facet: {
        items: [
          { $skip: (page - 1) * limit },
          { $limit: limit },
          { $project: { fullName: 1, email: 1, phone: 1, referralCode: 1, createdAt: 1, emailVerified: 1, accountStatus: 1, status: 1, faceVerified: 1, 'identity.status': 1, referrer: 1, inFlight: { $size: '$inFlight' }, wallet: { $size: '$wallet' }, withdrawals: { $size: '$withdrawals' }, referees: { $size: '$referees' } } },
        ],
        total: [{ $count: 'n' }],
      },
    },
  ])
  const total = out.total[0]?.n ?? 0
  const items = out.items.map((u) => {
    const blockers = [
      u.wallet && `${u.wallet} wallet transaction(s)`,
      u.withdrawals && `${u.withdrawals} withdrawal request(s)`,
    ].filter(Boolean)
    const r = u.referrer?.[0]
    return {
      id: String(u._id),
      fullName: u.fullName,
      email: u.email,
      phone: u.phone,
      referralCode: u.referralCode,
      registeredAt: u.createdAt,
      hoursSinceRegistered: Math.floor((Date.now() - u.createdAt.getTime()) / HOURS_MS),
      emailVerified: !!u.emailVerified,
      accountStatus: u.accountStatus,
      kycStatus: kycStatusOf(u),
      referredBy: r ? { id: String(r._id), fullName: r.fullName, referralCode: r.referralCode } : null,
      referralsCount: u.referees,
      inFlightOrders: u.inFlight,
      walletEntries: u.wallet,
      withdrawals: u.withdrawals,
      blockers,
      canDelete: blockers.length === 0,
    }
  })
  return { items, total }
}

/**
 * Soft-deletes an account from the no-share list. Whoever it referred is left with no referrer; an
 * unverified sign-up also loses its ID photos. Returns how many referred users lost their referrer.
 */
export async function deleteNoShareAccount(user, { reason, adminId }) {
  // Orders still paying or under review are cancelled (their tx hash is released with the rest in softDeleteUser)
  await Order.updateMany({ user: user._id, status: { $in: [ORDER_STATUS.VERIFYING, ORDER_STATUS.PENDING_REVIEW] } }, { status: ORDER_STATUS.CANCELLED })
  const orphaned = (await User.updateMany({ referredBy: user._id }, { $set: { referredBy: null } })).modifiedCount
  if (!user.emailVerified) await removeKycFiles(user)
  await softDeleteUser(user, { reason, adminId })
  return orphaned
}
