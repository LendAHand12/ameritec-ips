import UserHistoryTable, { td } from '@/components/admin/user/UserHistoryTable'
import UserLink from '@/components/admin/UserLink'
import { ShareSwatch } from '@/components/dashboard/ShareMarker'
import StatusBadge from '@/components/dashboard/StatusBadge'
import { formatDateTime24, formatShares, formatUsdt } from '@/lib/format'
import { COMMISSION_STATUS } from '@/lib/referrals'
import { listReferralCommissions } from '@/services/admin.service'

const STATUS_OPTIONS = Object.entries(COMMISSION_STATUS).map(([value, s]) => ({ value, label: s.label }))

/** Commissions this user earned from their referrals' purchases. */
export default function UserCommissionsTab({ userId }) {
  return (
    <UserHistoryTable
      userId={userId}
      load={listReferralCommissions}
      columns={['Date', 'Buyer', 'Order', 'Purchase', 'Rate', 'Commission', 'Status']}
      minWidth={940}
      statusOptions={STATUS_OPTIONS}
      noun="commissions"
      empty="This user hasn’t earned any commission yet."
      renderRow={(c) => {
        const s = COMMISSION_STATUS[c.status]
        return (
          <tr key={c.id} className="transition-colors hover:bg-muted/40">
            <td className={`${td} pl-5 text-title text-muted-foreground`}>{formatDateTime24(c.date)}</td>
            <td className={td}>
              {c.buyer ? (
                <>
                  <p className="text-title font-semibold">
                    <UserLink user={c.buyer} />
                  </p>
                  <p className="text-caption text-muted-foreground">{c.buyer.referralCode}</p>
                </>
              ) : (
                <span className="text-subtle">Deleted user</span>
              )}
            </td>
            <td className={`${td} text-title font-semibold`}>{c.orderCode}</td>
            <td className={td}>
              <p className="flex items-center gap-2 text-title font-semibold tabular-nums">
                <ShareSwatch type={c.shareType} />
                {formatUsdt(c.orderAmount)} USDT
              </p>
              <p className="text-caption text-muted-foreground">
                {formatShares(c.shares)} Class {c.shareType} shares
              </p>
            </td>
            <td className={`${td} text-title`}>{c.ratePct}%</td>
            <td className={`${td} text-title font-bold tabular-nums`}>{formatUsdt(c.amount)} USDT</td>
            <td className={td}>
              <StatusBadge tone={s.tone} icon={false}>
                {s.label}
              </StatusBadge>
              {c.status === 'available' && c.releasedAt && <p className="pt-1 text-caption text-muted-foreground">Released {formatDateTime24(c.releasedAt)}</p>}
            </td>
          </tr>
        )
      }}
    />
  )
}
