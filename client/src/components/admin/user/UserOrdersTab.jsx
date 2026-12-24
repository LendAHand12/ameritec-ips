import { useState } from 'react'
import { Button } from '@/components/ui/button'
import OrderReviewDialog from '@/components/admin/OrderReviewDialog'
import UserHistoryTable, { td } from '@/components/admin/user/UserHistoryTable'
import { ShareSwatch } from '@/components/dashboard/ShareMarker'
import StatusBadge from '@/components/dashboard/StatusBadge'
import { formatDateTime24, formatShares, formatUsdt } from '@/lib/format'
import { ORDER_STATUS, PAYMENT_METHOD_LABEL } from '@/lib/orders'
import { listAdminOrders } from '@/services/admin.service'

const STATUS_OPTIONS = Object.entries(ORDER_STATUS).map(([value, s]) => ({ value, label: s.label }))

/** Every share purchase this user made, newest first. Review opens the same dialog as the Transactions page. */
export default function UserOrdersTab({ userId, onChanged }) {
  const [reviewId, setReviewId] = useState(null)
  const [reloadKey, setReloadKey] = useState(0)

  return (
    <>
      <UserHistoryTable
        userId={userId}
        load={listAdminOrders}
        reloadKey={reloadKey}
        columns={['Order', 'Class', 'Amount', 'Method', 'Status', 'Certificate', 'Action']}
        minWidth={920}
        statusOptions={STATUS_OPTIONS}
        noun="orders"
        empty="This user has no orders yet."
        renderRow={(o) => {
          const status = ORDER_STATUS[o.status]
          return (
            <tr key={o.id} className="transition-colors hover:bg-muted/40">
              <td className={`${td} pl-5`}>
                <p className="text-title font-semibold">{o.orderCode}</p>
                <p className="text-caption text-muted-foreground">{formatDateTime24(o.createdAt)}</p>
              </td>
              <td className={td}>
                <p className="flex items-center gap-2 text-title">
                  <ShareSwatch type={o.shareType} />
                  Class {o.shareType}
                </p>
                <p className="text-caption text-muted-foreground">{formatShares(o.shares)} shares</p>
              </td>
              <td className={`${td} text-title font-semibold tabular-nums`}>{formatUsdt(o.amount)} USDT</td>
              <td className={`${td} text-title text-muted-foreground`}>{o.paymentMethod ? PAYMENT_METHOD_LABEL[o.paymentMethod] : '—'}</td>
              <td className={td}>
                <StatusBadge tone={status.tone} icon={false}>
                  {status.label}
                </StatusBadge>
                {o.manual && (
                  <span className="ml-2 rounded-md bg-muted px-1.5 py-0.5 text-caption font-semibold text-muted-foreground" title={o.manual.kind === 'convert' ? `Shares credited by ${o.manual.createdBy} (conversion, no payment)` : `Created by hand by ${o.manual.createdBy}`}>
                    {o.manual.kind === 'convert' ? 'Convert' : 'Manual'}
                  </span>
                )}
              </td>
              <td className={`${td} text-caption`}>
                {o.status !== 'completed' ? <span className="text-subtle">—</span> : o.certificate ? <span className="text-success">Issued</span> : <span className="font-semibold text-warning">Missing</span>}
              </td>
              <td className={td}>
                <Button variant="outline" className="h-[35px] rounded-lg px-[11.25px] text-title font-bold" onClick={() => setReviewId(o.id)}>
                  Review
                </Button>
              </td>
            </tr>
          )
        }}
      />
      <OrderReviewDialog
        orderId={reviewId}
        onClose={() => setReviewId(null)}
        onChanged={() => {
          setReloadKey((k) => k + 1)
          onChanged?.()
        }}
      />
    </>
  )
}
