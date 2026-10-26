import { useLocation } from 'react-router-dom'
import { ScanFaceIcon } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import OtpInput from '@/components/auth/OtpInput'

/**
 * Re-authentication for sensitive actions. With two-factor on: the authenticator code.
 * Otherwise (two-factor is optional): a face check from the last 10 minutes, on the face page,
 * which comes back to this page.
 */
export default function ConfirmIdentity({ twoFactor, value, onChange, error, disabled }) {
  const { pathname } = useLocation()
  if (twoFactor) {
    return (
      <div className="space-y-2">
        <p className="text-caption font-semibold">Authenticator code</p>
        <div className="flex flex-col items-center gap-2 rounded-lg bg-muted/60 py-4">
          <OtpInput value={value} onChange={onChange} disabled={disabled} invalid={!!error} autoFocus={false} />
          <p className="text-caption text-muted-foreground">6-digit code from your Google Authenticator app</p>
          <FieldError>{error}</FieldError>
        </div>
      </div>
    )
  }
  return (
    <div className="space-y-2">
      <p className="text-caption font-semibold">Confirm with your face</p>
      <p className="text-caption text-muted-foreground">
        A face check from the last 10 minutes confirms this. If you haven’t done one, check your face, then try again here.
      </p>
      <a href={`/app?check=1&next=${encodeURIComponent(pathname)}`} className={buttonVariants({ variant: 'outline', className: 'w-full' })} aria-disabled={disabled}>
        <ScanFaceIcon />
        Check my face
      </a>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  )
}

/** Checks the value typed into <ConfirmIdentity>; returns an error message or ''. */
export const confirmError = (twoFactor, value) => (twoFactor && !/^\d{6}$/.test(value) ? 'Enter the 6-digit code' : '')

/** The request fields for that value: { code }, or none when the face check confirms it. */
export const confirmPayload = (twoFactor, value) => (twoFactor ? { code: value } : {})
