// Keep in sync with server/src/utils/normalize.js
const INVISIBLE_CHARS = /\p{Cf}/gu

export const normalizeEmail = (value) =>
  String(value ?? '').normalize('NFKC').replace(INVISIBLE_CHARS, '').trim().toLowerCase()

export const normalizeReferralCode = (value) =>
  String(value ?? '').replace(INVISIBLE_CHARS, '').replace(/\s+/g, '').toUpperCase()

/** "Nguyễn Văn Đức" → "Nguyen Van Duc": drops combining accents and maps đ/Đ. */
export const stripAccents = (value) =>
  String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').normalize('NFC')

export const hasAccents = (value) => stripAccents(value) !== String(value ?? '').normalize('NFC')

/** How every user's name is stored: no accents, UPPERCASE, single spaces ("Anh Kiệt" → "ANH KIET"). Mirrors the server. */
export const formatFullName = (value) =>
  stripAccents(String(value ?? '').replace(INVISIBLE_CHARS, '').trim().replace(/\s+/g, ' ')).toUpperCase()
