import { CopyIcon, ExternalLinkIcon } from 'lucide-react'
import { toast } from 'sonner'
import UserHistoryTable, { td } from '@/components/admin/user/UserHistoryTable'
import StatusBadge from '@/components/dashboard/StatusBadge'
import { formatDateTime24, formatUsdt } from '@/lib/format'
import { bscscanTxUrl } from '@/lib/orders'
import { WITHDRAWAL_STATUS, shortAddress } from '@/lib/referrals'
import { listWithdrawals } from '@/services/admin.service'

const STATUS_OPTIONS = Object.entries(WITHDRAWAL_STATUS).map(([value, s]) => ({ value, label: s.label }))

/** This user's commission withdrawal requests. Paying or rejecting one is done on the Withdrawals page. */
export default function UserWithdrawalsTab({ userId }) {
  return (
    <UserHistoryTable
      userId={userId}
      load={listWithdrawals}
      columns={['Request', 'Amount', 'Wallet (BEP20)', 'Status', 'Processed']}
      minWidth={820}
      statusOptions={STATUS_OPTIONS}
      noun="withdrawals"
      empty="This user hasn’t requested any withdrawal yet."
      renderRow={(w) => {
        const s = WITHDRAWAL_STATUS[w.status]
        return (
          <tr key={w.id} className="transition-colors hover:bg-muted/40">
            <td className={`${td} pl-5`}>
              <p className="text-title font-semibold">{w.code}</p>
              <p className="text-caption text-muted-foreground">{formatDateTime24(w.date)}</p>
            </td>
            <td className={td}>
              <p className="text-title font-bold tabular-nums">{formatUsdt(w.net ?? w.amount)} USDT</p>
              {w.fee > 0 && <p className="text-caption text-muted-foreground tabular-nums">{formatUsdt(w.amount)} − {formatUsdt(w.fee)} fee</p>}
            </td>
            <td className={td}>
              <span className="flex items-center gap-2 font-mono text-caption">
                {shortAddress(w.address)}
                <button
                  type="button"
                  aria-label="Copy wallet address"
                  className="flex size-7 items-center justify-center rounded-md text-primary hover:bg-primary-soft focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:outline-none"
                  onClick={() => navigator.clipboard.writeText(w.address).then(() => toast.success('Address copied'))}
                >
                  <CopyIcon className="size-3.5" />
                </button>
              </span>
            </td>
            <td className={td}>
              <StatusBadge tone={s.tone} icon={false}>
                {s.label}
              </StatusBadge>
              {w.txHash && (
                <a href={bscscanTxUrl(w.txHash)} target="_blank" rel="noreferrer" className="mt-1 flex items-center gap-1 text-caption font-semibold text-primary hover:underline">
                  tx <ExternalLinkIcon className="size-3" />
                </a>
              )}
              {w.status === 'rejected' && w.rejectionReason && <p className="max-w-[240px] truncate pt-1 text-caption text-muted-foreground" title={w.rejectionReason}>{w.rejectionReason}</p>}
            </td>
            <td className={`${td} text-title text-muted-foreground`}>{w.processedAt ? formatDateTime24(w.processedAt) : '—'}</td>
          </tr>
        )
      }}
    />
  )
}
