import { useState } from 'react'
import { CopyIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { formatUsdt } from '@/lib/format'
import { markWithdrawalPaid, rejectWithdrawal } from '@/services/admin.service'

/** Mark a withdrawal as paid once the USDT has been sent; the tx hash is optional but recommended. */
export function PaidDialog({ withdrawal, onClose, onDone }) {
  const [txHash, setTxHash] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const submit = async (e) => {
    e.preventDefault()
    setSaving(true)
    try {
      await markWithdrawalPaid(withdrawal.id, txHash.trim())
      toast.success(`${withdrawal.code} marked as paid`)
      onDone()
    } catch (err) {
      setError(err.details?.txHash ?? err.message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle className="text-subheading font-bold">Mark {withdrawal.code} as paid</DialogTitle>
            <DialogDescription>Only confirm after you have sent the USDT. The user sees it as paid.</DialogDescription>
          </DialogHeader>
          <div className="rounded-lg border bg-muted/50 p-3 text-caption">
            <p className="text-muted-foreground">Send exactly</p>
            <p className="text-subheading font-bold tabular-nums">{formatUsdt(withdrawal.net ?? withdrawal.amount)} USDT</p>
            {withdrawal.fee > 0 && (
              <p className="text-muted-foreground tabular-nums">
                Requested {formatUsdt(withdrawal.amount)} − {formatUsdt(withdrawal.fee)} withdrawal fee
              </p>
            )}
            <p className="pt-1 text-muted-foreground">to ({'BNB Smart Chain'})</p>
            <p className="flex items-start gap-2 font-mono font-semibold break-all">
              {withdrawal.address}
              <button type="button" aria-label="Copy address" className="mt-0.5 shrink-0 text-primary" onClick={() => navigator.clipboard.writeText(withdrawal.address).then(() => toast.success('Address copied'))}>
                <CopyIcon className="size-3.5" />
              </button>
            </p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="paid-tx" className="text-caption font-semibold">
              Transaction hash <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <Input
              id="paid-tx"
              value={txHash}
              onChange={(e) => {
                setTxHash(e.target.value)
                setError('')
              }}
              placeholder="0x…"
              spellCheck={false}
              className="font-mono text-sm"
              aria-invalid={!!error}
            />
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Spinner />}
              Confirm paid
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Declining a withdrawal returns the amount to the user's available balance immediately. */
export function RejectDialog({ withdrawal, onClose, onDone }) {
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const submit = async (e) => {
    e.preventDefault()
    setSaving(true)
    try {
      await rejectWithdrawal(withdrawal.id, reason.trim())
      toast.success(`${withdrawal.code} rejected — amount returned to the user`)
      onDone()
    } catch (err) {
      toast.error(err.details?.reason ?? err.message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog open onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle className="text-subheading font-bold">Reject {withdrawal.code}</DialogTitle>
            <DialogDescription>{formatUsdt(withdrawal.amount)} USDT{withdrawal.fee > 0 ? ' (the fee included)' : ''} goes straight back to {withdrawal.user?.fullName}’s available balance.</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <label htmlFor="reject-reason" className="text-caption font-semibold">
              Reason (shown to the user)
            </label>
            <Textarea id="reject-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} autoFocus />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={saving || !reason.trim()}>
              {saving && <Spinner />}
              Reject withdrawal
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
