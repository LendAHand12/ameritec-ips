import { useEffect, useState } from 'react'
import { AlertTriangleIcon, ExternalLinkIcon, LockIcon, PlusIcon, ScanFaceIcon, LockOpenIcon, MailCheckIcon, MailWarningIcon, PencilIcon, Trash2Icon } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useAdminAuth } from '@/hooks/useAdminAuth'
import AdjustBalanceDialog from '@/components/admin/AdjustBalanceDialog'
import ManualPurchaseDialog from '@/components/admin/ManualPurchaseDialog'
import PhoneInput from '@/components/auth/PhoneInput'
import { formatFullName } from '@/lib/normalize'
import { COUNTRIES, COUNTRY_BY_ISO } from '@/lib/countries'
import UserNetwork from '@/components/admin/UserNetwork'
import StatusBadge from '@/components/dashboard/StatusBadge'
import { ACCOUNT_STATUS, DOCUMENT_TYPE_LABEL, ID_REVIEW, KYC_STATUS } from '@/lib/adminUsers'
import { formatDateTime, formatShares, formatUsdt, formatDateTime24 } from '@/lib/format'
import { KYC_REJECTION_TEMPLATES } from '@/lib/rejectionTemplates'
import * as adminService from '@/services/admin.service'

function Row({ label, children }) {
  return (
    <div className="grid grid-cols-[9rem_1fr] gap-3 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children ?? '—'}</dd>
    </div>
  )
}

function DocImage({ userId, side, label }) {
  const url = adminService.identityImageUrl(userId, side)
  // Hide the tile if the image is missing
  const [failedUrl, setFailedUrl] = useState(null)
  if (failedUrl === url) return null
  return (
    <figure className="space-y-1">
      <a href={url} target="_blank" rel="noreferrer" className="group relative block overflow-hidden rounded-lg border bg-muted">
        <img src={url} alt={label} className="aspect-[3/2] w-full object-contain" onError={() => setFailedUrl(url)} />
        <span className="absolute top-2 right-2 rounded-md bg-card/90 p-1 opacity-0 transition-opacity group-hover:opacity-100">
          <ExternalLinkIcon className="size-4" />
        </span>
      </a>
      <figcaption className="text-caption text-muted-foreground">{label}</figcaption>
    </figure>
  )
}

/** Splits a stored E.164 phone into the country and the national number the form edits. */
function splitPhone(user) {
  const digits = (user.phone ?? '').replace(/^\+/, '')
  const country =
    COUNTRY_BY_ISO[user.phoneCountry] ?? [...COUNTRIES].sort((a, b) => b.dialCode.length - a.dialCode.length).find((c) => digits.startsWith(c.dialCode))
  const national = country && digits.startsWith(country.dialCode) ? digits.slice(country.dialCode.length) : digits
  return { phoneCountry: country?.iso ?? 'US', phoneNumber: national }
}
const profileFormOf = (u) => ({ fullName: u.fullName, email: u.email, ...splitPhone(u) })

/** Review a user's KYC application: approve / reject, lock / unlock, and edit their name, email and phone in place. */
export default function UserReviewDialog({ userId, onClose, onChanged, startEditing = false }) {
  const { can } = useAdminAuth()
  const canManage = can('users:manage')
  const [user, setUser] = useState(null)
  // Opening a member from the network list stacks their profile on top; Back returns to the previous one
  const [trail, setTrail] = useState([])
  const currentId = trail.at(-1) ?? userId
  const [busy, setBusy] = useState(null)
  const [mode, setMode] = useState(null) // 'reject' | 'lock' | 'delete' | 'faceDelete' | 'idReject' while asking for a reason
  const [editingReferrer, setEditingReferrer] = useState(false)
  const [buying, setBuying] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const [profileForm, setProfileForm] = useState(null) // set while the name / email / phone are being edited
  const [profileErrors, setProfileErrors] = useState({})
  const [confirmingVerify, setConfirmingVerify] = useState(false)
  const [referrerCode, setReferrerCode] = useState('')
  const [reason, setReason] = useState('')

  useEffect(() => setTrail([]), [userId])

  useEffect(() => {
    if (!currentId) return
    setUser(null)
    setMode(null)
    setReason('')
    setEditingReferrer(false)
    setConfirmingVerify(false)
    setProfileForm(null)
    adminService
      .getUser(currentId)
      .then(({ data }) => {
        setUser(data)
        // Opened from the list's Edit button
        if (startEditing && currentId === userId && !data.deletedAt) setProfileForm(profileFormOf(data))
      })
      .catch((err) => {
        toast.error(err.message)
        onClose()
      })
  }, [currentId, onClose]) // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (key, action, successMessage) => {
    setBusy(key)
    try {
      const { data } = await action()
      setUser((prev) => ({ ...prev, ...data, referredBy: prev.referredBy, reviewedBy: prev.reviewedBy }))
      setMode(null)
      setReason('')
      toast.success(successMessage)
      onChanged?.()
    } catch (err) {
      toast.error(err.message)
    } finally {
      setBusy(null)
    }
  }

  // KYC: complete with the 3 identity photos and the face, nobody reviews it (server User.js kycStatusOf)
  const kyc = user && KYC_STATUS[user.kycStatus]
  const account = user && ACCOUNT_STATUS[user.accountStatus]
  const locked = user?.accountStatus === 'locked'
  const deleted = !!user?.deletedAt
  const canBuy = can('orders:manage') && !deleted && user?.status === 'approved'
  const photosComplete = !!(user?.identity?.frontImage && user?.identity?.backImage && user?.identity?.supportingImage)
  // The admin review of the 3 photos: none (some missing), pending, approved, rejected (removed, to upload again)
  const idStatus = user?.identity?.status ?? 'none'

  /** Reload the profile (holdings and wallet) after something that changes them. */
  const reloadUser = () =>
    adminService.getUser(currentId).then(({ data }) => setUser(data)).catch(() => {})

  const setField = (key, value) => {
    setProfileForm((f) => ({ ...f, [key]: value }))
    setProfileErrors((e) => ({ ...e, [key]: undefined }))
  }
  const original = user && profileFormOf(user)
  const profileDirty = !!profileForm && Object.keys(profileForm).some((k) => String(profileForm[k]).trim() !== String(original[k]).trim())

  const saveProfile = async () => {
    const f = profileForm
    const errs = {}
    if (f.fullName.trim().length < 2) errs.fullName = 'Full name is too short'
    if (!/^\S+@\S+\.\S+$/.test(f.email.trim())) errs.email = 'Invalid email address'
    if (!f.phoneNumber.trim()) errs.phoneNumber = 'Phone number is required'
    setProfileErrors(errs)
    if (Object.keys(errs).length) return

    // Send only what changed; the phone's country and number always go together
    const body = {}
    if (formatFullName(f.fullName) !== original.fullName) body.fullName = formatFullName(f.fullName)
    if (f.email.trim().toLowerCase() !== original.email) body.email = f.email.trim()
    if (f.phoneNumber.trim() !== original.phoneNumber || f.phoneCountry !== original.phoneCountry) {
      body.phoneCountry = f.phoneCountry
      body.phoneNumber = f.phoneNumber.trim()
    }
    setBusy('profile')
    try {
      const { data } = await adminService.updateUser(user._id, body)
      setUser((prev) => ({ ...prev, ...data, referredBy: prev.referredBy, reviewedBy: prev.reviewedBy }))
      setProfileForm(null)
      toast.success('User updated')
      onChanged?.()
    } catch (err) {
      setProfileErrors({ fullName: err.details?.fullName, email: err.details?.email, phoneNumber: err.details?.phoneNumber })
      if (!err.details) toast.error(err.message)
    } finally {
      setBusy(null)
    }
  }

  const saveReferrer = async () => {
    setBusy('referrer')
    try {
      const { data } = await adminService.changeUserReferrer(user._id, referrerCode.trim())
      setUser((prev) => ({ ...prev, referredBy: data.referredBy }))
      setEditingReferrer(false)
      toast.success('Referrer updated')
      onChanged?.()
    } catch (err) {
      toast.error(err.details?.referralCode ?? err.message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open={!!userId} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-3xl">
        {!user ? (
          <div className="flex justify-center py-16">
            <Spinner className="size-6 text-muted-foreground" />
          </div>
        ) : (
          <>
            {trail.length > 0 && (
              <button type="button" onClick={() => setTrail((t) => t.slice(0, -1))} className="-mb-2 self-start text-caption font-semibold text-primary hover:underline">
                ← Back
              </button>
            )}
            <DialogHeader>
              <DialogTitle className="flex flex-wrap items-center gap-x-3 gap-y-1 text-subheading font-bold">
                {profileForm ? (
                  <span className="block w-full sm:w-80">
                    <Input value={profileForm.fullName} maxLength={100} onChange={(e) => setField('fullName', e.target.value)} onBlur={(e) => setField('fullName', formatFullName(e.target.value))} aria-label="Full name" aria-invalid={!!profileErrors.fullName} autoFocus />
                    {profileErrors.fullName && <span className="block pt-1 text-caption font-normal text-destructive">{profileErrors.fullName}</span>}
                  </span>
                ) : (
                  user.fullName
                )}
                {canManage && !deleted && !profileForm && (
                  <Button size="sm" variant="outline" className="font-semibold" onClick={() => setProfileForm(profileFormOf(user))}>
                    <PencilIcon />
                    Edit
                  </Button>
                )}
              </DialogTitle>
              <DialogDescription className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-foreground">{user.applicationId}</span>
                <StatusBadge tone={kyc.tone} icon={false}>{kyc.label}</StatusBadge>
                <StatusBadge tone={account.tone} icon={false}>{account.label}</StatusBadge>
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-x-8 sm:grid-cols-2">
              <dl>
                <Row label="Email">
                  {profileForm ? (
                    <span className="block">
                      <Input type="email" value={profileForm.email} maxLength={254} onChange={(e) => setField('email', e.target.value)} aria-label="Email" aria-invalid={!!profileErrors.email} />
                      {profileErrors.email && <span className="block pt-1 text-caption text-destructive">{profileErrors.email}</span>}
                    </span>
                  ) : (
                    user.email
                  )}
                </Row>
                <Row label="Phone">
                  {profileForm ? (
                    <span className="block">
                      <PhoneInput
                        country={profileForm.phoneCountry}
                        onCountryChange={(c) => setField('phoneCountry', c)}
                        value={profileForm.phoneNumber}
                        onChange={(e) => setField('phoneNumber', e.target.value)}
                        aria-label="Phone number"
                        invalid={!!profileErrors.phoneNumber}
                      />
                      {profileErrors.phoneNumber && <span className="block pt-1 text-caption text-destructive">{profileErrors.phoneNumber}</span>}
                    </span>
                  ) : (
                    user.phone
                  )}
                </Row>
                <Row label="Email verified">{user.emailVerified ? 'Yes' : 'No'}</Row>
                <Row label="Referral code">{user.referralCode}</Row>
                <Row label="Referred by">
                  {editingReferrer ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <Input
                        value={referrerCode}
                        onChange={(e) => setReferrerCode(e.target.value.toUpperCase())}
                        placeholder="New referral code (empty = none)"
                        className="h-9 w-56"
                        autoFocus
                      />
                      <Button size="sm" onClick={saveReferrer} disabled={busy === 'referrer'}>
                        {busy === 'referrer' && <Spinner />}
                        Save
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => setEditingReferrer(false)} disabled={busy === 'referrer'}>
                        Cancel
                      </Button>
                    </span>
                  ) : (
                    <span className="flex flex-wrap items-center gap-2">
                      {user.referredBy ? `${user.referredBy.fullName} (${user.referredBy.referralCode})` : '—'}
                      {canManage && !deleted && (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 text-caption font-semibold text-primary hover:underline"
                          onClick={() => {
                            setReferrerCode(user.referredBy?.referralCode ?? '')
                            setEditingReferrer(true)
                          }}
                        >
                          <PencilIcon className="size-3" />
                          Change
                        </button>
                      )}
                    </span>
                  )}
                </Row>
              </dl>
              <dl>
                <Row label="Registered">{formatDateTime24(user.createdAt)}</Row>
                <Row label="KYC submitted">{user.emailVerifiedAt && formatDateTime24(user.emailVerifiedAt)}</Row>
                <Row label="Two-factor">{user.twoFactor?.enabled ? 'Enabled' : 'Disabled'}</Row>
                <Row label="Reviewed">
                  {user.reviewedAt && `${formatDateTime24(user.reviewedAt)}${user.reviewedBy ? ` by ${user.reviewedBy.fullName}` : ''}`}
                </Row>
              </dl>
            </div>

            {profileForm && (
              <div className="flex flex-wrap items-center justify-end gap-2 rounded-lg bg-muted px-3 py-2.5">
                <p className="mr-auto text-caption text-muted-foreground">Saved right away and recorded in the audit log. The user is not notified.</p>
                <Button size="sm" variant="outline" disabled={busy === 'profile'} onClick={() => setProfileForm(null)}>
                  Cancel
                </Button>
                <Button size="sm" disabled={busy === 'profile' || !profileDirty} onClick={saveProfile}>
                  {busy === 'profile' && <Spinner />}
                  Save changes
                </Button>
              </div>
            )}

            {user.holdings && (
              <section className="rounded-lg border">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3.5 py-2.5">
                  <h3 className="text-sm font-semibold">Share holdings</h3>
                  {can('orders:manage') && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canBuy}
                      title={canBuy ? undefined : 'Only KYC-approved users can hold shares'}
                      onClick={() => setBuying(true)}
                    >
                      <PlusIcon />
                      Manual purchase
                    </Button>
                  )}
                </div>
                <dl className="grid grid-cols-1 gap-px bg-border sm:grid-cols-3">
                  {[
                    ['Class A', user.holdings.A],
                    ['Class B', user.holdings.B],
                  ].map(([label, h]) => (
                    <div key={label} className="bg-card px-3.5 py-3">
                      <dt className="text-caption text-muted-foreground">{label}</dt>
                      <dd className="pt-0.5 text-title font-bold tabular-nums">{formatShares(h.shares)} <span className="text-caption font-medium text-muted-foreground">shares</span></dd>
                      <dd className="text-caption text-muted-foreground tabular-nums">
                        Invested {formatUsdt(h.invested)} · Value {formatUsdt(h.value)} USDT
                      </dd>
                    </div>
                  ))}
                  <div className="bg-muted/40 px-3.5 py-3">
                    <dt className="text-caption text-muted-foreground">Total</dt>
                    <dd className="pt-0.5 text-title font-bold tabular-nums">{formatShares(user.holdings.totalShares)} <span className="text-caption font-medium text-muted-foreground">shares</span></dd>
                    <dd className="text-caption text-muted-foreground tabular-nums">
                      Invested {formatUsdt(user.holdings.totalInvested)} · Value {formatUsdt(user.holdings.totalValue)} USDT
                    </dd>
                  </div>
                </dl>
              </section>
            )}

            {user.wallet && (
              <section className="rounded-lg border">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3.5 py-2.5">
                  <h3 className="text-sm font-semibold">
                    Commission wallet <span className="text-caption font-normal text-muted-foreground">USDT</span>
                  </h3>
                  {can('referrals:manage') && !deleted && (
                    <Button size="sm" variant="outline" onClick={() => setAdjusting(true)}>
                      <PencilIcon />
                      Adjust balance
                    </Button>
                  )}
                </div>
                <dl className="grid grid-cols-2 gap-px bg-border sm:grid-cols-4">
                  {[
                    ['Available', user.wallet.available, 'text-success'],
                    ['Pending KYC', user.wallet.pending, user.wallet.pending > 0 ? 'text-warning' : ''],
                    ['Requested', user.wallet.requested, ''],
                    ['Withdrawn', user.wallet.withdrawn, ''],
                  ].map(([label, value, tone]) => (
                    <div key={label} className="bg-card px-3.5 py-3">
                      <dt className="text-caption text-muted-foreground">{label}</dt>
                      <dd className={`pt-0.5 text-title font-bold tabular-nums ${tone}`}>{formatUsdt(value)}</dd>
                    </div>
                  ))}
                </dl>
                <p className="border-t px-3.5 py-2.5 text-caption text-muted-foreground">
                  Total earned <span className="font-semibold text-foreground">{formatUsdt(user.wallet.earned)} USDT</span> · Withdrawal wallet:{' '}
                  {user.wallet.address ? <span className="font-mono break-all text-foreground">{user.wallet.address}</span> : <span>not set</span>}
                </p>
                {user.wallet.adjustments?.length > 0 && (
                  <div className="border-t px-3.5 py-2.5">
                    <p className="pb-1 text-caption font-semibold">Recent balance adjustments</p>
                    <ul className="space-y-1">
                      {user.wallet.adjustments.map((a) => (
                        <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3 text-caption">
                          <span className="min-w-0 flex-1 text-muted-foreground">
                            {formatDateTime24(a.date)} · {a.reason}
                            {a.by && <span> — {a.by}</span>}
                          </span>
                          <span className={`font-bold tabular-nums ${a.amount >= 0 ? 'text-success' : 'text-danger'}`}>
                            {a.amount >= 0 ? '+' : '−'}
                            {formatUsdt(Math.abs(a.amount))}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            )}

            <UserNetwork key={user._id} userId={user._id} onOpenUser={(id) => setTrail((t) => [...t, id])} />

            {!user.emailVerified && !deleted && (
              <div className="space-y-2.5 rounded-lg border border-warning/30 bg-warning-soft p-3.5 text-sm">
                <p className="flex items-center gap-2 font-semibold text-warning">
                  <MailWarningIcon className="size-4" />
                  This user hasn’t confirmed their email yet
                </p>
                <p className="text-muted-foreground">
                  They can’t sign in until it is. If the verification email never reached them, you can verify it manually — only do this
                  once you’re sure the address belongs to them.
                </p>
                {canManage &&
                  (confirmingVerify ? (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        disabled={!!busy}
                        onClick={() => run('verify', () => adminService.verifyUserEmail(user._id), 'Email verified')}
                      >
                        {busy === 'verify' ? <Spinner /> : <MailCheckIcon />}
                        Yes, verify {user.email}
                      </Button>
                      <Button size="sm" variant="outline" disabled={!!busy} onClick={() => setConfirmingVerify(false)}>
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => setConfirmingVerify(true)}>
                      <MailCheckIcon />
                      Verify email manually
                    </Button>
                  ))}
              </div>
            )}

            {deleted && (
              <div className="rounded-lg bg-danger-soft p-3 text-sm text-danger">
                <p className="font-semibold">This user was deleted on {formatDateTime24(user.deletedAt)}.</p>
                {user.deletedSnapshot?.email && (
                  <p>
                    Former email {user.deletedSnapshot.email} and phone {user.deletedSnapshot.phone} can be used for a new account.
                  </p>
                )}
                {user.deletedSnapshot?.reason && <p>Reason: {user.deletedSnapshot.reason}</p>}
              </div>
            )}

            {(user.rejectionReason || user.lockedReason) && (
              <div className="space-y-1 rounded-lg bg-muted p-3 text-sm">
                {user.rejectionReason && (
                  <p>
                    <span className="font-semibold">Rejection reason:</span> {user.rejectionReason}
                  </p>
                )}
                {locked && user.lockedReason && (
                  <p>
                    <span className="font-semibold">Lock reason:</span> {user.lockedReason}
                  </p>
                )}
              </div>
            )}

            <section>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                  Identity document · {DOCUMENT_TYPE_LABEL[user.identity?.documentType] ?? '—'}
                  <StatusBadge tone={ID_REVIEW[idStatus].tone} icon={false} className="h-6">
                    {ID_REVIEW[idStatus].label}
                  </StatusBadge>
                </h3>
                {canManage && !deleted && (idStatus === 'pending' || idStatus === 'approved') && (
                  <div className="flex flex-wrap gap-2">
                    {idStatus === 'pending' && (
                      <Button size="sm" disabled={!!busy} onClick={() => run('idApprove', () => adminService.approveIdentity(user._id), 'Identity photos approved')}>
                        {busy === 'idApprove' && <Spinner />}
                        Approve photos
                      </Button>
                    )}
                    <Button size="sm" variant="outline" className="text-destructive" disabled={!!busy} onClick={() => setMode('idReject')}>
                      Reject photos
                    </Button>
                  </div>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                {user.identity?.frontImage && <DocImage userId={user._id} side="front" label="Front" />}
                {user.identity?.backImage && <DocImage userId={user._id} side="back" label="Back" />}
                {user.identity?.supportingImage && <DocImage userId={user._id} side="supporting" label="Holding the document" />}
              </div>
              {idStatus === 'rejected' && (
                <p className="rounded-lg bg-muted px-3 py-2.5 text-caption">
                  <span className="font-semibold">Rejected</span>
                  {user.identity?.reviewedAt ? ` on ${formatDateTime24(user.identity.reviewedAt)}` : ''}
                  {user.identity?.rejectionReason ? `: ${user.identity.rejectionReason}` : ''}. The photos were removed; the user uploads 3 new ones, which come back here for review.
                </p>
              )}
              {idStatus === 'approved' && user.identity?.reviewedAt && (
                <p className="mt-3 text-caption text-muted-foreground">Approved on {formatDateTime24(user.identity.reviewedAt)}.</p>
              )}
              {!photosComplete && idStatus !== 'rejected' && (
                <p className="mt-3 flex items-start gap-2 rounded-lg bg-warning-soft px-3 py-2.5 text-caption text-[#75521d]">
                  <AlertTriangleIcon className="mt-px size-4 shrink-0 text-warning" />
                  <span>
                    <span className="font-bold">KYC is not complete until all 3 photos are in</span> — document front, document back, and a photo of the user holding the document. Missing:{' '}
                    {[!user.identity?.frontImage && 'front', !user.identity?.backImage && 'back', !user.identity?.supportingImage && 'photo holding the document'].filter(Boolean).join(', ')}. The user has been asked to add it in Account &amp; Security.
                  </span>
                </p>
              )}
            </section>

            {user.faceVerified && (
              <section className="rounded-lg border">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3.5 py-2.5">
                  <h3 className="flex items-center gap-2 text-sm font-semibold">
                    <ScanFaceIcon className="size-4" />
                    Face
                  </h3>
                  <StatusBadge tone="success" icon={false} className="h-6">
                    Saved
                  </StatusBadge>
                </div>
                <div className="grid gap-4 p-3.5 sm:grid-cols-[180px_1fr]">
                  {/* Only a signed, encrypted template is kept: there is no face photo to show */}
                  <div className="flex aspect-[3/2] items-center justify-center rounded-lg bg-muted text-muted-foreground">
                    <ScanFaceIcon className="size-8" />
                  </div>
                  <div className="space-y-1 text-sm">
                    <p>
                      <span className="text-muted-foreground">Face saved: </span>
                      <span className="font-semibold">{user.face?.submittedAt ? formatDateTime(user.face.submittedAt) : '—'}</span>
                    </p>
                    <p className="text-muted-foreground">
                      Approved automatically with its liveness check. The same face cannot be saved on another account: an attempt is refused and reported on Telegram.
                    </p>
                    {canManage && (
                      <div className="pt-2">
                        <Button size="sm" variant="outline" className="text-destructive" disabled={!!busy} onClick={() => setMode('faceDelete')}>
                          <Trash2Icon />
                          Delete Face ID
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              </section>
            )}

            {mode && canManage && (
              <div className="space-y-2">
                <label htmlFor="action-reason" className="text-sm font-semibold">
                  {mode === 'reject' || mode === 'idReject' ? 'Rejection reason (shown to the user)' : mode === 'delete' || mode === 'faceDelete' ? 'Deletion reason (internal, optional)' : 'Lock reason (internal, optional)'}
                </label>
                {(mode === 'reject' || mode === 'idReject') && (
                  <div className="flex flex-wrap gap-1.5" aria-label="Quick reasons">
                    {KYC_REJECTION_TEMPLATES.map((t) => (
                      <button
                        key={t.label}
                        type="button"
                        title={t.text}
                        onClick={() => setReason((r) => (r.trim() ? (r.includes(t.text) ? r : `${r.trim()}
${t.text}`) : t.text).slice(0, 500))}
                        className="rounded-full border bg-card px-2.5 py-1 text-caption font-semibold text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                )}
                <Textarea id="action-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={4} autoFocus />
              </div>
            )}

{canManage && !deleted && (
            <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:items-center">
              {mode ? (
                <>
                  <Button variant="outline" onClick={() => setMode(null)} disabled={!!busy}>
                    Cancel
                  </Button>
                  <Button
                    className="sm:ml-auto"
                    disabled={!!busy || ((mode === 'reject' || mode === 'idReject') && !reason.trim())}
                    variant={mode === 'delete' || mode === 'faceDelete' ? 'destructive' : 'default'}
                    onClick={() =>
                      mode === 'idReject'
                        ? run('idReject', () => adminService.rejectIdentity(user._id, reason.trim()), 'Identity photos rejected')
                        : mode === 'faceDelete'
                        ? run('faceDelete', () => adminService.deleteFace(user._id, reason.trim()), 'Face ID deleted')
                        : mode === 'reject'
                        ? run('reject', () => adminService.rejectUser(user._id, reason.trim()), 'Application rejected')
                        : mode === 'delete'
                          ? run('delete', () => adminService.deleteUser(user._id, reason.trim() || undefined), 'User deleted')
                          : run('lock', () => adminService.lockUser(user._id, reason.trim() || undefined), 'Account locked')
                    }
                  >
                    {busy && <Spinner />}
                    {mode === 'reject' || mode === 'idReject' ? 'Confirm rejection' : mode === 'delete' ? 'Confirm deletion' : mode === 'faceDelete' ? 'Delete Face ID' : 'Confirm lock'}
                  </Button>
                </>
              ) : (
                <>
                  {locked ? (
                    <Button variant="outline" disabled={!!busy} onClick={() => run('unlock', () => adminService.unlockUser(user._id), 'Account unlocked')}>
                      {busy === 'unlock' ? <Spinner /> : <LockOpenIcon />}
                      Unlock account
                    </Button>
                  ) : (
                    <Button variant="outline" disabled={!!busy} onClick={() => setMode('lock')}>
                      <LockIcon />
                      Lock account
                    </Button>
                  )}
                  <Button variant="outline" className="text-destructive" disabled={!!busy} onClick={() => setMode('delete')}>
                    <Trash2Icon />
                    Delete user
                  </Button>
                  <div className="flex gap-2 sm:ml-auto">
                    {user.status !== 'rejected' && (
                      <Button variant="destructive" className="flex-1" disabled={!!busy} onClick={() => setMode('reject')}>
                        Reject
                      </Button>
                    )}
                    {user.status !== 'approved' && user.emailVerified && (
                      <Button
                        className="flex-1"
                        disabled={!!busy}
                        onClick={() => run('approve', () => adminService.approveUser(user._id), 'Account approved')}
                      >
                        {busy === 'approve' && <Spinner />}
                        Approve
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
)}
          </>
        )}
      </DialogContent>
      {user && adjusting && (
        <AdjustBalanceDialog
          user={user}
          onClose={() => setAdjusting(false)}
          onDone={() => {
            setAdjusting(false)
            reloadUser()
            onChanged?.()
          }}
        />
      )}
      {user && buying && (
        <ManualPurchaseDialog
          open
          user={user}
          onClose={() => setBuying(false)}
          onCreated={() => {
            setBuying(false)
            reloadUser()
            onChanged?.()
          }}
        />
      )}
    </Dialog>
  )
}
