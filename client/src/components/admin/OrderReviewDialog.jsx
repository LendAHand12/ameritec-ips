import { useEffect, useRef, useState } from 'react'
import { ExternalLinkIcon, FileUpIcon, PencilIcon, Trash2Icon, Undo2Icon } from 'lucide-react'
import { toast } from 'sonner'
import { Button, buttonVariants } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { useAdminAuth } from '@/hooks/useAdminAuth'
import StatusBadge from '@/components/dashboard/StatusBadge'
import { formatUsdt, formatShares, formatDateTime24 } from '@/lib/format'
import { ORDER_STATUS, PAYMENT_METHOD_LABEL, bscscanTxUrl } from '@/lib/orders'
import * as adminService from '@/services/admin.service'
import UserLink from '@/components/admin/UserLink'

const TX_HASH = /^0x[0-9a-fA-F]{64}$/

const OPEN = ['awaiting_payment', 'paying', 'verifying', 'pending_review']

function Row({ label, children }) {
  return (
    <div className="grid grid-cols-[9rem_1fr] gap-3 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children ?? '—'}</dd>
    </div>
  )
}

/** Review a share purchase: approve / reject payment, upload the share certificate. */
export default function OrderReviewDialog({ orderId, onClose, onChanged }) {
  const { can } = useAdminAuth()
  const canManage = can('orders:manage')
  const [order, setOrder] = useState(null)
  const [busy, setBusy] = useState(null)
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  const [editingNote, setEditingNote] = useState(false)
  const [noteDraft, setNoteDraft] = useState('')
  const fileRef = useRef(null)

  useEffect(() => {
    if (!orderId) return
    setOrder(null)
    setEditingNote(false)
    setRejecting(false)
    setReason('')
    adminService
      .getAdminOrder(orderId)
      .then(({ data }) => setOrder(data))
      .catch((err) => {
        toast.error(err.message)
        onClose()
      })
  }, [orderId, onClose])

  const run = async (key, action, message) => {
    setBusy(key)
    try {
      const { data } = await action()
      setOrder(data)
      setRejecting(false)
      toast.success(message)
      onChanged?.()
    } catch (err) {
      toast.error(err.message)
    } finally {
      setBusy(null)
    }
  }

  const onFile = (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) run('upload', () => adminService.uploadCertificate(order.id, file), 'Certificate uploaded')
  }

  const onDelete = async () => {
    if (!window.confirm(`Delete order ${order.orderCode}? This cannot be undone.`)) return
    setBusy('delete')
    try {
      await adminService.deleteOrder(order.id)
      toast.success('Order deleted')
      onChanged?.()
      onClose()
    } catch (err) {
      window.alert(err.message)
    } finally {
      setBusy(null)
    }
  }

  const status = order && ORDER_STATUS[order.status]
  const open = order && OPEN.includes(order.status)

  return (
    <Dialog open={!!orderId} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-2xl">
        {!order ? (
          <div className="flex justify-center py-16">
            <Spinner className="size-6 text-muted-foreground" />
          </div>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="text-subheading font-bold">{order.orderCode}</DialogTitle>
              <DialogDescription className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={status.tone} icon={false}>
                  {status.label}
                </StatusBadge>
                <span>Created {formatDateTime24(order.createdAt)}</span>
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-x-8 sm:grid-cols-2">
              <dl>
                <Row label="Investor"><UserLink user={order.user} /></Row>
                <Row label="Email">{order.user?.email}</Row>
                <Row label="Phone">{order.user?.phone}</Row>
                <Row label="Ref code">{order.user?.referralCode}</Row>
              </dl>
              <dl>
                <Row label="Class">Class {order.shareType}</Row>
                <Row label="Shares">{formatShares(order.shares)}</Row>
                <Row label="Price">{formatUsdt(order.price)} USDT</Row>
                <Row label="Total">
                  <span className="font-bold">{formatUsdt(order.amount)} USDT</span>
                </Row>
              </dl>
            </div>

            <section className="rounded-lg bg-muted p-3">
              <h3 className="mb-1 text-sm font-semibold">Payment</h3>
              <dl>
                <Row label="Method">{order.paymentMethod ? PAYMENT_METHOD_LABEL[order.paymentMethod] : 'Not paid yet'}</Row>
                {order.manual && (
                  <Row label={order.manual.kind === 'convert' ? 'Share conversion' : 'Created manually'}>
                    {order.manual.kind === 'convert' ? `Shares credited by ${order.manual.createdBy}, no payment received` : `By ${order.manual.createdBy}`} · referral commission {order.manual.commissionPaid ? 'paid' : 'not paid'}
                    {order.manual.reference && (
                      <span className="block break-all text-muted-foreground">
                        Reference:{' '}
                        {TX_HASH.test(order.manual.reference) ? (
                          <a href={bscscanTxUrl(order.manual.reference)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">
                            {order.manual.reference}
                            <ExternalLinkIcon className="size-3.5 shrink-0" />
                          </a>
                        ) : (
                          order.manual.reference
                        )}
                      </span>
                    )}
                  </Row>
                )}
                {order.txHash && (
                  <Row label="Tx hash">
                    <a href={bscscanTxUrl(order.txHash)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 break-all text-primary hover:underline">
                      {order.txHash}
                      <ExternalLinkIcon className="size-3.5 shrink-0" />
                    </a>
                  </Row>
                )}
                {order.paymentMethod === 'zelle' && (
                  <>
                    <Row label="Memo to match">{order.orderCode}</Row>
                    <Row label="Confirmation #">{order.zelleReference}</Row>
                  </>
                )}
                {order.paidAt && <Row label="Submitted">{formatDateTime24(order.paidAt)}</Row>}
                {order.paymentError && <Row label="Verification">{order.paymentError}</Row>}
                {order.chainCheck && order.chainCheck.state !== 'verified' && (
                  <Row label="On-chain check">
                    <span className={order.chainCheck.state === 'invalid' ? 'font-semibold text-destructive' : 'text-warning'}>
                      {order.chainCheck.state === 'invalid' ? `Not verified — ${order.chainCheck.reason ?? 'transfer not found'}` : 'Still checking…'}
                    </span>
                  </Row>
                )}
                {order.chainCheck?.state === 'verified' && <Row label="On-chain check">Verified</Row>}
                {order.completedAt && (
                  <Row label="Completed">
                    {formatDateTime24(order.completedAt)} · {order.completedBy === 'system' ? 'verified on-chain' : `approved by ${order.reviewedBy ?? 'admin'}`}
                  </Row>
                )}
                {order.rejectionReason && (
                  <Row label="Rejection reason">
                    {order.rejectionReason}
                    {order.reviewedBy && <span className="block text-muted-foreground">Rejected by {order.reviewedBy}</span>}
                  </Row>
                )}
              </dl>
            </section>

            {order.paymentMethod === 'zelle' && order.status === 'pending_review' && (
              <div className="rounded-lg border-2 border-primary/40 bg-primary-soft/40 p-3 text-sm">
                <p className="font-bold text-primary">Check the Zelle transfer note</p>
                <p className="pt-1 text-muted-foreground">
                  Approve only if the transfer’s note contains <span className="font-mono font-bold text-foreground">{order.orderCode}</span> and the amount matches. A transfer without the code doesn’t count — reject it.
                </p>
              </div>
            )}

            <section className="space-y-2 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Internal note</h3>
                {canManage && !editingNote && (
                  <Button variant="outline" size="sm" onClick={() => { setNoteDraft(order.internalNote ?? ''); setEditingNote(true) }} disabled={!!busy}>
                    <PencilIcon />
                    Edit
                  </Button>
                )}
              </div>
              {editingNote ? (
                <>
                  <Textarea value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} maxLength={500} autoFocus />
                  <div className="flex justify-end gap-2">
                    <Button variant="outline" onClick={() => setEditingNote(false)} disabled={!!busy}>
                      Cancel
                    </Button>
                    <Button
                      disabled={!!busy}
                      onClick={async () => {
                        await run('note', () => adminService.updateOrderNote(order.id, noteDraft.trim()), 'Note saved')
                        setEditingNote(false)
                      }}
                    >
                      {busy === 'note' && <Spinner />}
                      Save
                    </Button>
                  </div>
                </>
              ) : (
                <p className="whitespace-pre-line text-sm text-muted-foreground">{order.internalNote || 'No note'}</p>
              )}
            </section>

            {order.status === 'completed' && (
              <section className="flex flex-wrap items-center gap-3 rounded-lg border p-3">
                <div className="min-w-0 flex-1">
                  <h3 className="text-sm font-semibold">Share certificate</h3>
                  <p className="truncate text-caption text-muted-foreground">
                    {order.certificate ? `${order.certificate.originalName} · uploaded ${formatDateTime24(order.certificate.uploadedAt)}` : 'Not uploaded yet'}
                  </p>
                </div>
                {order.certificate && (
                  <a href={adminService.adminCertificateUrl(order.id)} target="_blank" rel="noreferrer" className={buttonVariants({ variant: 'outline' })}>
                    View
                  </a>
                )}
{canManage && (
                <>
                <input ref={fileRef} type="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="sr-only" onChange={onFile} />
                <Button onClick={() => fileRef.current?.click()} disabled={!!busy}>
                  {busy === 'upload' ? <Spinner /> : <FileUpIcon />}
                  {order.certificate ? 'Replace' : 'Upload certificate'}
                </Button>
                {order.certificate && (
                  <Button
                    variant="destructive"
                    disabled={!!busy}
                    onClick={() => window.confirm('Revoke this certificate? The file will be deleted and you can upload a new one.') && run('revoke', () => adminService.revokeCertificate(order.id), 'Certificate revoked')}
                  >
                    {busy === 'revoke' ? <Spinner /> : <Undo2Icon />}
                    Revoke
                  </Button>
                )}
                </>
)}
                {order.certificate && (
                  <div className="w-full overflow-hidden rounded-lg border bg-muted">
                    {order.certificate.mimeType === 'application/pdf' ? (
                      <iframe src={adminService.adminCertificateUrl(order.id)} title="Share certificate" className="h-[480px] w-full bg-card" />
                    ) : (
                      <img src={`${adminService.adminCertificateUrl(order.id)}?v=${order.certificate.uploadedAt}`} alt={`Certificate for ${order.orderCode}`} className="mx-auto max-h-[480px] w-full object-contain" />
                    )}
                  </div>
                )}
              </section>
            )}

            {open && rejecting && (
              <div className="space-y-2">
                <label htmlFor="reject-reason" className="text-sm font-semibold">
                  Rejection reason (shown to the investor)
                </label>
                <Textarea id="reject-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} autoFocus />
              </div>
            )}

            {open && canManage && (
              <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:justify-end">
                {rejecting ? (
                  <>
                    <Button variant="outline" onClick={() => setRejecting(false)} disabled={!!busy}>
                      Cancel
                    </Button>
                    <Button
                      disabled={!!busy || !reason.trim()}
                      onClick={() => run('reject', () => adminService.rejectOrder(order.id, reason.trim()), 'Order rejected')}
                    >
                      {busy === 'reject' && <Spinner />}
                      Confirm rejection
                    </Button>
                  </>
                ) : (
                  <>
                    <Button variant="destructive" onClick={() => setRejecting(true)} disabled={!!busy}>
                      Reject
                    </Button>
                    <Button onClick={() => run('approve', () => adminService.approveOrder(order.id), 'Payment approved — order completed')} disabled={!!busy}>
                      {busy === 'approve' && <Spinner />}
                      Approve payment
                    </Button>
                  </>
                )}
              </div>
            )}

            {canManage && order.manual && !rejecting && (
              <div className={open ? '' : 'border-t pt-4'}>
                <Button variant="outline" className="text-destructive" disabled={!!busy} onClick={onDelete}>
                  {busy === 'delete' ? <Spinner /> : <Trash2Icon />}
                  Delete order
                </Button>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
