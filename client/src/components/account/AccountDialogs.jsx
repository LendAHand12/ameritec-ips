import { useState } from 'react'
import { isValidPhoneNumber } from 'libphonenumber-js'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'
import ConfirmIdentity, { confirmError, confirmPayload } from '@/components/auth/ConfirmIdentity'
import PhoneInput from '@/components/auth/PhoneInput'
import { useAuth } from '@/hooks/useAuth'
import { guessDefaultCountry } from '@/lib/countries'
import { updatePhone } from '@/services/account.service'

function Field({ label, htmlFor, error, children }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="text-caption font-semibold">
        {label}
      </label>
      {children}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  )
}

export function EditContactDialog({ open, onClose, onSaved }) {
  const twoFactor = !!useAuth().user?.twoFactor?.enabled
  const [country, setCountry] = useState(guessDefaultCountry)
  const [number, setNumber] = useState('')
  const [code, setCode] = useState('')
  const [errors, setErrors] = useState({})
  const [saving, setSaving] = useState(false)

  const submit = async (e) => {
    e.preventDefault()
    const next = {}
    if (!isValidPhoneNumber(number, country)) next.phoneNumber = 'Enter a valid phone number'
    const codeError = confirmError(twoFactor, code)
    if (codeError) next.code = codeError
    setErrors(next)
    if (Object.keys(next).length) return
    setSaving(true)
    try {
      const res = await updatePhone({ phoneCountry: country, phoneNumber: number, ...confirmPayload(twoFactor, code) })
      toast.success('Phone number updated')
      onSaved(res.phone)
    } catch (err) {
      setErrors({ phoneNumber: err.details?.phoneNumber, code: err.details?.code ?? err.details?.password ?? (err.details?.phoneNumber ? undefined : err.message) })
      setCode('')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle className="text-subheading font-bold">Edit contact information</DialogTitle>
            <DialogDescription>Your phone number can be used to sign in. Your name, email and identity details are verified and can only be changed by support.</DialogDescription>
          </DialogHeader>
          <Field label="New phone number" htmlFor="new-phone" error={errors.phoneNumber}>
            <PhoneInput
              id="new-phone"
              size="lg"
              placeholder="555 000 0000"
              country={country}
              onCountryChange={setCountry}
              value={number}
              onChange={(e) => {
                setNumber(e.target.value)
                setErrors((x) => ({ ...x, phoneNumber: undefined }))
              }}
              invalid={!!errors.phoneNumber}
            />
          </Field>
          <ConfirmIdentity twoFactor={twoFactor} value={code} onChange={(v) => { setCode(v); setErrors((x) => ({ ...x, code: undefined })) }} error={errors.code} disabled={saving} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Spinner />}
              Save changes
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

