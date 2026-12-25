import { useEffect, useRef, useState } from 'react'
import { ImageUpIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { ShareSwatch } from '@/components/dashboard/ShareMarker'
import { formatDateTime24 } from '@/lib/format'
import { useAdminAuth } from '@/hooks/useAdminAuth'
import * as adminService from '@/services/admin.service'

const ACCESS_SWITCHES = [
  {
    key: 'registrationOpen',
    title: 'Registration page',
    open: 'New users can create an account.',
    closed: 'The Register page shows a notice and sign-up requests are rejected.',
    consequenceClose: 'New users will NOT be able to register. The Register page will show a “closed” notice.',
    consequenceOpen: 'New users will be able to register again.',
  },
  {
    key: 'purchasesOpen',
    title: 'Payment / purchases',
    open: 'Users can create orders and start paying.',
    closed: 'New orders are rejected; payments already under way can still be submitted.',
    consequenceClose: 'Users will NOT be able to create new orders or start a payment. Payments already under way can still be submitted.',
    consequenceOpen: 'Users will be able to create orders and pay again.',
  },
]

function Section({ title, description, children }) {
  return (
    <section className="rounded-xl border bg-card p-5 shadow-[0_1.25px_1.25px_rgb(0_0_0/0.04)] sm:p-[25px]">
      <h2 className="text-subheading font-bold">{title}</h2>
      {description && <p className="pt-1 text-caption text-muted-foreground">{description}</p>}
      <div className="mt-5 space-y-4">{children}</div>
    </section>
  )
}

function Field({ label, hint, error, children }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-caption font-semibold">{label}</span>
      {children}
      {error ? (
        <span className="block text-sm text-destructive">{error}</span>
      ) : (
        hint && <span className="block text-caption text-muted-foreground">{hint}</span>
      )}
    </label>
  )
}

function Toggle({ checked, onChange, label, disabled }) {
  return (
    <label className="flex cursor-pointer items-center gap-2.5 text-sm font-semibold">
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} />
      {label}
    </label>
  )
}

export default function AdminParametersPage() {
  const { admin, can } = useAdminAuth()
  const canManage = can('parameters:manage')
  // Payment methods (BEP20 wallet, Zelle QR, on/off) are for super admins only; sub admins don't see them
  const isSuper = admin?.role === 'super_admin'
  const [form, setForm] = useState(null)
  const [meta, setMeta] = useState(null)
  const [access, setAccess] = useState({ registrationOpen: true, purchasesOpen: true })
  const [pendingAccess, setPendingAccess] = useState(null) // { key, open } waiting for the admin to confirm
  const [accessBusy, setAccessBusy] = useState(false)
  const [errors, setErrors] = useState({})
  const [saving, setSaving] = useState(false)
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [uploading, setUploading] = useState(false)
  const [qrVersion, setQrVersion] = useState(0)
  const [qrCode, setQrCode] = useState('')
  const [newQr, setNewQr] = useState(null) // image chosen but not uploaded yet: needs an authenticator code first
  const qrInput = useRef(null)

  const applyServerData = (data) => {
    const { hasQr, ...zelle } = data.payment.zelle
    setForm({
      shares: data.shares,
      minPurchase: data.minPurchase,
      withdrawal: data.withdrawal,
      payment: { bep20: data.payment.bep20, zelle },
    })
    setAccess(data.access)
    setMeta({ hasQr, updatedAt: data.updatedAt, savedAddress: (data.payment.bep20.address ?? '').toLowerCase() })
  }

  useEffect(() => {
    adminService
      .getSettings()
      .then(({ data }) => applyServerData(data))
      .catch((err) => toast.error(err.message))
  }, [])

  /** Immutable update by path, e.g. set('shares.A.price', '2.5') */
  const set = (path, value) => {
    setErrors((e) => ({ ...e, [path]: undefined }))
    setForm((prev) => {
      const next = structuredClone(prev)
      const keys = path.split('.')
      keys.slice(0, -1).reduce((o, k) => o[k], next)[keys.at(-1)] = value
      return next
    })
  }

  const save = async (e) => {
    e.preventDefault()
    setSaving(true)
    setErrors({})
    try {
      const { data } = await adminService.updateSettings({ ...form, ...(addressChanged && { twoFactorCode }) })
      applyServerData(data)
      setTwoFactorCode('')
      toast.success('Parameters saved')
    } catch (err) {
      setErrors(err.details ?? {})
      toast.error(err.message)
    } finally {
      setSaving(false)
    }
  }

  // Moving where customer payments go needs a fresh authenticator code
  const addressChanged = !!form && !!meta && form.payment.bep20.address.toLowerCase() !== meta.savedAddress

  const confirmAccess = async () => {
    const { key, open } = pendingAccess
    setAccessBusy(true)
    try {
      const { data } = await adminService.updateAccess(key, open)
      setAccess(data.access)
      setMeta((m) => ({ ...m, updatedAt: data.updatedAt }))
      toast.success(`${ACCESS_SWITCHES.find((s) => s.key === key).title} is now ${open ? 'open' : 'closed'}`)
      setPendingAccess(null)
    } catch (err) {
      toast.error(err.message)
    } finally {
      setAccessBusy(false)
    }
  }

  const chooseQr = (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setQrCode('')
    setNewQr({ file, url: URL.createObjectURL(file) })
  }

  const cancelQr = () => {
    if (newQr) URL.revokeObjectURL(newQr.url)
    setNewQr(null)
    setQrCode('')
  }

  const uploadQr = async () => {
    setUploading(true)
    try {
      const { data } = await adminService.uploadZelleQr(newQr.file, qrCode)
      cancelQr()
      setMeta((m) => ({ ...m, hasQr: data.payment.zelle.hasQr }))
      setQrVersion((v) => v + 1)
      toast.success('Zelle QR updated')
    } catch (err) {
      toast.error(err.details?.qr ?? err.details?.twoFactorCode ?? err.message)
      if (err.details?.twoFactorCode) setQrCode('')
    } finally {
      setUploading(false)
    }
  }

  if (!form) {
    return (
      <div className="flex justify-center py-20">
        <Spinner className="size-6 text-muted-foreground" />
      </div>
    )
  }

  return (
    <form onSubmit={save} className="space-y-[17.5px]">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[26px] leading-tight font-bold tracking-[-0.01em] sm:text-heading">Operational Parameters</h1>
          <p className="pt-[6.25px] text-title text-muted-foreground">
            Class prices, share allocation, purchase minimums, referral commissions and payment methods.
            {!canManage && <span className="font-semibold"> View only.</span>}
            {meta?.updatedAt && <span className="text-caption"> Last updated {formatDateTime24(meta.updatedAt)}.</span>}
          </p>
        </div>
{canManage && (
        <Button type="submit" className="h-[50px] min-w-[140px] px-[21.25px] text-title font-bold" disabled={saving}>
          {saving && <Spinner className="size-5" />}
          Save changes
        </Button>
)}
      </div>

      <fieldset disabled={!canManage} className="min-w-0 space-y-[17.5px]">
      <Section
        title="Registration & purchases"
        description="Open or close sign-up and share purchases at any time. Each switch takes effect immediately after you confirm; it doesn’t wait for “Save changes”."
      >
        <div className="grid gap-4 sm:grid-cols-2">
          {ACCESS_SWITCHES.map(({ key, title, open: openText, closed: closedText }) => {
            const isOpen = access[key]
            return (
              <div key={key} className={`rounded-lg border p-3.5 ${isOpen ? 'border-success/30 bg-success-soft/40' : 'border-destructive/30 bg-destructive/5'}`}>
                <label className="flex cursor-pointer items-center justify-between gap-3">
                  <span className="text-sm font-semibold">
                    {title}: <span className={isOpen ? 'text-success' : 'text-destructive'}>{isOpen ? 'Open' : 'Closed'}</span>
                  </span>
                  <Switch checked={isOpen} disabled={!canManage || accessBusy} onCheckedChange={(v) => setPendingAccess({ key, open: v === true })} aria-label={title} />
                </label>
                <p className="pt-1.5 text-caption text-muted-foreground">{isOpen ? openText : closedText}</p>
              </div>
            )
          })}
        </div>
      </Section>

      <div className="grid gap-[17.5px] lg:grid-cols-2">
        {['A', 'B'].map((t) => (
          <Section
            key={t}
            title={
              <span className="flex items-center gap-2">
                <ShareSwatch type={t} />
                Class {t}
              </span>
            }
            description="Changes apply to new orders only; existing orders keep the price they were created with."
          >
            <Field
              label="Price (USDT per share)"
              hint={`Investors get the amount they pay ÷ this price in Class ${t} shares, e.g. 100 USDT at 1 USDT = 100 shares.`}
              error={errors[`shares.${t}.price`] ?? errors.shares}
            >
              <Input
                size="lg"
                type="number"
                step="0.01"
                min="0.01"
                value={form.shares[t].price}
                onChange={(e) => set(`shares.${t}.price`, e.target.value)}
                required
              />
            </Field>
            <Field
              label="Shares available for sale"
              hint={`Total Class ${t} shares offered; the Overview page shows how much is sold and remaining.`}
              error={errors[`shares.${t}.allocation`]}
            >
              <Input
                size="lg"
                type="number"
                step="1"
                min="0"
                value={form.shares[t].allocation}
                onChange={(e) => set(`shares.${t}.allocation`, e.target.value)}
                required
              />
            </Field>
            <Field
              label="F1 commission (% of purchase amount)"
              hint={`Paid to the buyer’s direct referrer when a Class ${t} purchase is completed.`}
              error={errors[`shares.${t}.commissionPct`]}
            >
              <Input
                size="lg"
                type="number"
                step="0.01"
                min="0"
                max="100"
                value={form.shares[t].commissionPct}
                onChange={(e) => set(`shares.${t}.commissionPct`, e.target.value)}
                required
              />
            </Field>
            <Field label="Display name">
              <Input size="lg" value={form.shares[t].label} onChange={(e) => set(`shares.${t}.label`, e.target.value)} maxLength={50} required />
            </Field>
            <Field label="Description" hint="Shown under the name on the Trade page, e.g. “Common shares”.">
              <Input size="lg" value={form.shares[t].description} onChange={(e) => set(`shares.${t}.description`, e.target.value)} maxLength={100} />
            </Field>
          </Section>
        ))}
      </div>

      <Section title="Minimum purchase" description="Smallest amount an investor can pay per order, for any class. Enter 0 for no minimum.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="First purchase (USDT)" hint="Applies until the investor has a completed purchase." error={errors['minPurchase.first']}>
            <Input
              size="lg"
              type="number"
              step="0.01"
              min="0"
              value={form.minPurchase.first}
              onChange={(e) => set('minPurchase.first', e.target.value)}
              required
            />
          </Field>
          <Field label="Second purchase onwards (USDT)" error={errors['minPurchase.next']}>
            <Input
              size="lg"
              type="number"
              step="0.01"
              min="0"
              value={form.minPurchase.next}
              onChange={(e) => set('minPurchase.next', e.target.value)}
              required
            />
          </Field>
        </div>
      </Section>

      <Section title="Withdrawals" description="How users get their commission balance out to their own wallet.">
        <div role="radiogroup" aria-label="Withdrawal mode" className="grid gap-3 sm:grid-cols-2">
          {[
            ['manual', 'Manual', 'The user creates a request; an admin sends the USDT by hand and marks it paid.', false],
            ['auto', 'Automatic', 'USDT is sent on-chain right after the request. Coming soon.', true],
          ].map(([value, title, text, unavailable]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={form.withdrawal.mode === value}
              disabled={!canManage || unavailable}
              onClick={() => set('withdrawal.mode', value)}
              className={`rounded-lg border p-3.5 text-left transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-60 ${
                form.withdrawal.mode === value ? 'border-primary bg-primary-soft' : 'bg-card hover:border-primary/50'
              }`}
            >
              <span className="block text-sm font-semibold">{title}</span>
              <span className="block pt-0.5 text-caption text-muted-foreground">{text}</span>
            </button>
          ))}
        </div>
        <div className="grid gap-[17.5px] sm:grid-cols-2">
          <Field label="Minimum withdrawal (USDT)" hint="Smallest amount a user can withdraw in one request." error={errors['withdrawal.minUsdt']}>
            <Input
              size="lg"
              type="number"
              step="0.01"
              min="0"
              value={form.withdrawal.minUsdt}
              onChange={(e) => set('withdrawal.minUsdt', e.target.value)}
              required
            />
          </Field>
          <Field label="Withdrawal fee (USDT)" hint="Taken out of every withdrawal: a user who withdraws 10 is sent 10 minus this fee. Applies to new requests only." error={errors['withdrawal.feeUsdt']}>
            <Input
              size="lg"
              type="number"
              step="0.01"
              min="0"
              value={form.withdrawal.feeUsdt}
              onChange={(e) => set('withdrawal.feeUsdt', e.target.value)}
              required
            />
          </Field>
        </div>
      </Section>

      {isSuper && (
      <div className="grid gap-[17.5px] lg:grid-cols-2">
        <Section title="USDT (BEP20)" description="Payments are verified automatically on BNB Smart Chain.">
          <Toggle disabled={!canManage} checked={form.payment.bep20.enabled} onChange={(v) => set('payment.bep20.enabled', v)} label="Accept USDT (BEP20) payments" />
          <Field
            label="Receiving wallet address"
            hint="Double-check this address — funds sent to a wrong address cannot be recovered."
            error={errors['payment.bep20.address'] ?? errors.payment}
          >
            <Input
              size="lg"
              value={form.payment.bep20.address}
              onChange={(e) => set('payment.bep20.address', e.target.value.trim())}
              placeholder="0x…"
              className="font-mono text-sm"
              spellCheck={false}
            />
          </Field>
          {addressChanged && (
            <Field label="Authenticator code" hint="You are changing the receiving wallet. Enter the current 6-digit code from your authenticator app." error={errors.twoFactorCode}>
              <Input size="lg" value={twoFactorCode} onChange={(e) => setTwoFactorCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="123456" className="font-mono text-sm" />
            </Field>
          )}
        </Section>

        <Section
          title="Zelle"
          description="Only offered to investors with a US (+1) phone number. Customers pay by scanning your QR code and must put their transaction code in the transfer note; admins confirm each payment manually."
        >
          <Toggle
            disabled={!canManage || !meta?.hasQr}
            checked={form.payment.zelle.enabled && !!meta?.hasQr}
            onChange={(v) => set('payment.zelle.enabled', v)}
            label="Accept Zelle payments"
          />
          {!meta?.hasQr && <p className="text-caption text-warning">Upload the Zelle QR code below to turn Zelle on.</p>}
          <div className="space-y-1.5">
            <span className="text-caption font-semibold">Zelle QR code</span>
            <div className="flex items-center gap-4">
              {newQr ? (
                <img src={newQr.url} alt="New Zelle QR code" className="size-24 rounded-lg border object-contain p-1" />
              ) : meta?.hasQr ? (
                <img
                  src={`${adminService.adminZelleQrUrl()}?v=${qrVersion}`}
                  alt="Zelle QR code"
                  className="size-24 rounded-lg border object-contain p-1"
                />
              ) : (
                <span className="flex size-24 items-center justify-center rounded-lg border border-dashed text-caption text-subtle">No QR</span>
              )}
              <input ref={qrInput} type="file" accept="image/png,image/jpeg,image/webp" className="sr-only" onChange={chooseQr} />
{canManage && (
              <Button type="button" variant="outline" onClick={() => qrInput.current?.click()} disabled={uploading}>
                {uploading ? <Spinner /> : <ImageUpIcon />}
                {meta?.hasQr ? 'Replace QR' : 'Upload QR'}
              </Button>
)}
            </div>
            {newQr && (
              <>
                <Field label="Authenticator code" hint="You are changing the Zelle QR code. Enter the current 6-digit code from your authenticator app.">
                  <Input size="lg" value={qrCode} onChange={(e) => setQrCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="123456" className="font-mono text-sm" />
                </Field>
                <div className="flex gap-2">
                  <Button type="button" onClick={uploadQr} disabled={uploading || qrCode.length !== 6}>
                    {uploading && <Spinner />}
                    Confirm new QR
                  </Button>
                  <Button type="button" variant="outline" onClick={cancelQr} disabled={uploading}>
                    Cancel
                  </Button>
                </div>
              </>
            )}
            <span className="block text-caption text-muted-foreground">This QR code is all customers need — export it from your bank’s Zelle screen (PNG/JPG, max 2 MB).</span>
          </div>
        </Section>
      </div>
      )}
      </fieldset>

      <Dialog open={!!pendingAccess} onOpenChange={(o) => !o && !accessBusy && setPendingAccess(null)}>
        <DialogContent className="sm:max-w-md">
          {pendingAccess && (() => {
            const sw = ACCESS_SWITCHES.find((s) => s.key === pendingAccess.key)
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="text-subheading font-bold">
                    {pendingAccess.open ? 'Open' : 'Close'} {sw.title.toLowerCase()}?
                  </DialogTitle>
                  <DialogDescription>{pendingAccess.open ? sw.consequenceOpen : sw.consequenceClose} This takes effect immediately.</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setPendingAccess(null)} disabled={accessBusy}>
                    Cancel
                  </Button>
                  <Button type="button" variant={pendingAccess.open ? 'default' : 'destructive'} onClick={confirmAccess} disabled={accessBusy}>
                    {accessBusy && <Spinner />}
                    Yes, {pendingAccess.open ? 'open' : 'close'} it
                  </Button>
                </DialogFooter>
              </>
            )
          })()}
        </DialogContent>
      </Dialog>
    </form>
  )
}
