import { z } from 'zod'
import { isValidPhoneNumber } from 'libphonenumber-js'
import { normalizeEmail, normalizeReferralCode } from './normalize'

// Mirrors server/src/validators/auth.validator.js — the server stays the source of truth

export const emailSchema = z
  .string()
  .transform(normalizeEmail)
  .pipe(z.string().min(1, 'Email is required').pipe(z.email('Invalid email address')))

export const otpSchema = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code')

export const accountInfoSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Full name is too short').max(100, 'Full name is too long'),
    email: emailSchema,
    phoneCountry: z.string().min(1, 'Select a country code'),
    phoneNumber: z.string().trim().min(1, 'Phone number is required'),
    referralCode: z.string().transform((v) => normalizeReferralCode(v)).pipe(z.string().min(1, 'Referral code is required')),
    acceptTerms: z.literal(true, { error: 'Please accept the Terms of Service and Privacy Policy' }),
  })
  .superRefine((d, ctx) => {
    if (!isValidPhoneNumber(d.phoneNumber, d.phoneCountry)) {
      ctx.addIssue({ code: 'custom', path: ['phoneNumber'], message: 'Invalid phone number' })
    }
  })

/**
 * Login takes one "email or phone number" field, then the face check (no password); phone numbers
 * without +code use the browser's country.
 */
export const loginSchema = z
  .object({
    identifier: z.string().trim().min(1, 'Enter your email or phone number'),
    remember: z.boolean(),
    defaultCountry: z.string(),
  })
  .superRefine((d, ctx) => {
    const valid = d.identifier.includes('@')
      ? emailSchema.safeParse(d.identifier).success
      : isValidPhoneNumber(d.identifier, d.defaultCountry)
    if (!valid) {
      ctx.addIssue({
        code: 'custom',
        path: ['identifier'],
        message: d.identifier.includes('@')
          ? 'Invalid email address'
          : 'Invalid phone number — include your country code, e.g. +84 901 234 567',
      })
    }
  })
  .transform(({ identifier, remember, defaultCountry }) =>
    identifier.includes('@')
      ? { method: 'email', email: normalizeEmail(identifier), remember }
      : { method: 'phone', phoneNumber: identifier, phoneCountry: defaultCountry, remember },
  )

export const supportRequestSchema = z.object({
  category: z.string().min(1, 'Choose an issue type'),
  errorCode: z.string().trim().max(30, 'Must be at most 30 characters'),
  relatedTransaction: z.string().trim().max(50, 'Must be at most 50 characters'),
  subject: z.string().trim().min(1, 'Enter a subject').max(150, 'Subject must be at most 150 characters'),
  description: z
    .string()
    .trim()
    .min(10, 'Please describe the issue in a bit more detail')
    .max(1000, 'Description must be at most 1,000 characters'),
})
