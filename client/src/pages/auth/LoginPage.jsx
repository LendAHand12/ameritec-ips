import { useEffect, useState } from 'react'
import { Controller, useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ArrowRightIcon, KeyRoundIcon, MailIcon, ShieldCheckIcon } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import AuthCard from '@/components/auth/AuthCard'
import FormField from '@/components/auth/FormField'
import OtpInput from '@/components/auth/OtpInput'
import { useAuth } from '@/hooks/useAuth'
import { applyFieldErrors } from '@/lib/api'
import { guessDefaultCountry } from '@/lib/countries'
import { normalizeEmail } from '@/lib/normalize'
import { loginSchema } from '@/lib/schemas'
import * as authService from '@/services/auth.service'

/** A 6-digit code step: the emailed code, or the authenticator code after the face check. */
function CodeStep({ icon, title, description, submitLabel, onSubmit, onBack }) {
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const submit = async (value = code) => {
    if (value.length !== 6) return setError('Enter the 6-digit code')
    setSubmitting(true)
    setError('')
    try {
      await onSubmit(value)
    } catch (err) {
      if (err.code === 'LOGIN_EXPIRED') return onBack(err.message)
      setError(err.message)
      setCode('')
      setSubmitting(false)
    }
  }

  return (
    <AuthCard icon={icon} title={title} description={description}>
      <div className="flex flex-col items-center gap-3">
        <OtpInput
          value={code}
          onChange={(v) => {
            setCode(v)
            setError('')
          }}
          onComplete={submit}
          disabled={submitting}
          invalid={!!error}
        />
        <FieldError>{error}</FieldError>
      </div>
      <div className="grid gap-[11.25px] pt-[25px] sm:grid-cols-[2fr_3fr]">
        <Button size="xl" className="w-full sm:order-last" onClick={() => submit()} disabled={submitting || code.length !== 6}>
          {submitLabel}
          {submitting ? <Spinner className="size-5" /> : <ArrowRightIcon />}
        </Button>
        <Button variant="outline" size="xl" className="w-full bg-card" onClick={() => onBack()} disabled={submitting}>
          Back
        </Button>
      </div>
    </AuthCard>
  )
}

/** Email: no spaces, lower-cased on blur. Phone: left as typed (spaces allowed). */
function IdentifierInput({ onChange, onBlur, ...props }) {
  const handleBlur = (e) => {
    const value = e.target.value
    if (value.includes('@')) {
      const normalized = normalizeEmail(value).replace(/\s/g, '')
      if (normalized !== value) {
        e.target.value = normalized
        onChange?.(e)
      }
    }
    onBlur?.(e)
  }

  return (
    <Input
      type="text"
      autoComplete="username"
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      onChange={onChange}
      onBlur={handleBlur}
      {...props}
    />
  )
}

/**
 * Sign in: email or phone number, then the face check on the face page (/app), which signs the
 * person in. An account with no saved face yet confirms an emailed code first. With two-factor on,
 * the face page sends the person back here for the authenticator code.
 */
export default function LoginPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const { setUser } = useAuth()
  const [step, setStep] = useState('identify') // 'identify' → 'code' (no saved face yet) | '2fa' (back from the face page)
  const [identity, setIdentity] = useState(null)
  const [alert, setAlert] = useState(null)

  const {
    control,
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm({
    resolver: zodResolver(loginSchema),
    defaultValues: { identifier: '', remember: false, defaultCountry: guessDefaultCountry() },
  })

  useEffect(() => {
    authService
      .loginState()
      .then((s) => s.twoFactor && setStep('2fa'))
      .catch(() => {})
  }, [])

  // The face page is a page of its own, outside this app
  const toFacePage = (res) => window.location.assign(res.redirect)

  const backToStart = (message) => {
    setStep('identify')
    if (message) setAlert({ title: 'Sign in again', description: message })
  }

  const finishLogin = (user) => {
    setUser(user)
    const from = location.state?.from
    navigate(from ? `${from.pathname}${from.search ?? ''}` : '/dashboard', { replace: true })
  }

  const onSubmit = async (payload) => {
    setAlert(null)
    try {
      const res = await authService.login(payload)
      if (res.redirect) return toFacePage(res)
      setIdentity(payload)
      setStep('code')
    } catch (err) {
      // Server field names → the single identifier field
      const details = err.details && { identifier: err.details.email ?? err.details.phoneNumber }
      if (!applyFieldErrors({ details }, setError, ['identifier'])) {
        setAlert({ title: 'Sign in failed', description: err.message })
      }
    }
  }

  return (
    <div className="flex w-full max-w-[550px] flex-1 flex-col justify-center py-[37.5px]">
      {step === '2fa' ? (
        <CodeStep
          icon={KeyRoundIcon}
          title="Two-factor authentication"
          description="Your face is checked. Enter the 6-digit code from your Google Authenticator app."
          submitLabel="Verify"
          onSubmit={async (code) => finishLogin((await authService.loginTwoFactor(code)).user)}
          onBack={backToStart}
        />
      ) : step === 'code' ? (
        <CodeStep
          icon={MailIcon}
          title="Check your email"
          description="If this account exists, we sent it a 6-digit code. Enter it, then save your face to sign in."
          submitLabel="Continue"
          onSubmit={async (code) => toFacePage(await authService.loginEmailCode({ ...identity, code }))}
          onBack={backToStart}
        />
      ) : (
        <AuthCard icon={ShieldCheckIcon} title="Welcome back" description="Sign in to your Ameritec IPS account with your face.">
          <form onSubmit={handleSubmit(onSubmit)} noValidate>
            {alert && (
              <Alert variant="destructive" className="mb-[17.5px]">
                <AlertTitle>{alert.title}</AlertTitle>
                <AlertDescription>{alert.description}</AlertDescription>
              </Alert>
            )}

            <FormField id="identifier" label="Email or Phone Number" labelSize="caption" required error={errors.identifier}>
              <IdentifierInput
                id="identifier"
                size="lg"
                className="h-[57.5px]"
                placeholder="Email address or phone number"
                aria-invalid={!!errors.identifier}
                {...register('identifier')}
              />
            </FormField>

            <label className="flex cursor-pointer items-center gap-2.5 pt-[16.25px] text-caption text-muted-foreground">
              <Controller
                name="remember"
                control={control}
                render={({ field }) => (
                  <Checkbox
                    className="size-[21.25px] rounded-[5px] [&_svg]:size-4!"
                    checked={field.value}
                    onCheckedChange={(checked) => field.onChange(checked === true)}
                  />
                )}
              />
              Remember me
            </label>

            <Button type="submit" size="xl" className="mt-[22.5px] w-full" disabled={isSubmitting}>
              Continue to face check
              {isSubmitting ? <Spinner className="size-5" /> : <ArrowRightIcon />}
            </Button>

            <p className="pt-[17.5px] text-center text-caption text-muted-foreground">
              Don’t have an account?{' '}
              <Link to="/register" className="text-primary hover:underline">
                Create Account
              </Link>
            </p>
          </form>
        </AuthCard>
      )}
    </div>
  )
}
