import { parsePhoneNumberFromString } from 'libphonenumber-js/max'

// Invisible format characters (zero-width space/joiners, BOM, ...) that sneak in when copy-pasting
const INVISIBLE_CHARS = /\p{Cf}/gu

export const normalizeEmail = (value) =>
  String(value ?? '').normalize('NFKC').replace(INVISIBLE_CHARS, '').trim().toLowerCase()

export const normalizeReferralCode = (value) =>
  String(value ?? '').replace(INVISIBLE_CHARS, '').replace(/\s+/g, '').toUpperCase()

export const normalizeFullName = (value) =>
  String(value ?? '').replace(INVISIBLE_CHARS, '').trim().replace(/\s+/g, ' ')

/** "Nguyễn Văn Đức" → "Nguyen Van Duc": drops combining accents and maps đ/Đ. */
export const stripAccents = (value) =>
  String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').normalize('NFC')

export const hasAccents = (value) => stripAccents(value) !== String(value ?? '').normalize('NFC')

/** How every user's name is stored: no accents, UPPERCASE, single spaces ("Anh Kiệt" → "ANH KIET"). */
export const formatFullName = (value) => stripAccents(normalizeFullName(value)).toUpperCase()

/** Returns the E.164 number (e.g. +84901234567) or null if invalid for the given country. */
export function normalizePhone(phoneNumber, country) {
  const parsed = parsePhoneNumberFromString(String(phoneNumber ?? ''), country)
  if (!parsed?.isValid()) return null
  return parsed.number
}
