const usdt = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

// Every date and time is shown as dd/mm/yyyy and 24h, in Vietnam time, whatever the browser's own time zone is
export const TIME_ZONE = 'Asia/Ho_Chi_Minh'
const shortDate = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, day: '2-digit', month: '2-digit' })
const fullDate = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, day: '2-digit', month: '2-digit', year: 'numeric' })
const hourMinute = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const hourMinuteSecond = new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const dayParts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE })

/** A Date from anything the API gives. A bare day ("2026-10-02", or with the "T12:00:00" the charts add) means that day in Vietnam, not in the browser's zone. */
const toDate = (d) => {
  if (typeof d === 'string') {
    const day = /^(\d{4}-\d{2}-\d{2})(?:T12:00:00)?$/.exec(d)
    if (day) return new Date(`${day[1]}T12:00:00+07:00`)
  }
  return new Date(d)
}

/** 'YYYY-MM-DD' of today (or of `d`) in Vietnam. */
export const isoDayVn = (d = new Date()) => dayParts.format(d)

// Shares can be fractional (10 USDT at 4 USDT/share = 2.5): show up to 3 decimals, no trailing zeros
const shareFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })
export const formatShares = (n) => shareFmt.format(n ?? 0)

/** Mirrors the server: shares for `amountCents` at `priceCents`, rounded at the 4th decimal digit (3 kept). */
export const sharesFor = (amountCents, priceCents) => Math.round((amountCents * 1000) / priceCents) / 1000
export const MIN_SHARES = 0.001
export const roundShares = (n) => Math.round((n + Number.EPSILON) * 1000) / 1000

export const formatUsdt = (n) => usdt.format(n)
export const formatInt = (n) => integer.format(n)
export const formatCompact = (n) => compact.format(n)
/** "02/10" */
export const formatShortDate = (d) => shortDate.format(toDate(d))
/** "02/10/2026" */
export const formatDate = (d) => fullDate.format(toDate(d))
/** "02/10/2026 · 10:24" */
export const formatDateTime = (d) => `${formatDate(d)} · ${hourMinute.format(toDate(d))}`
/** Per-class commission rates, e.g. "8%" when equal or "Class A 8% · Class B 10%". */
export const formatClassRates = (rates) => (rates.A === rates.B ? `${rates.A}%` : `Class A ${rates.A}% · Class B ${rates.B}%`)
/** "02/10/2026 · 04:42" (or "· 04:42:18" with seconds) */
export const formatDateTime24 = (d, { seconds = false } = {}) =>
  `${formatDate(d)} · ${(seconds ? hourMinuteSecond : hourMinute).format(toDate(d))}`
export const formatTime24 = (d) => hourMinute.format(toDate(d))

/** Human duration: "18 min", "3.2 hrs", "2.5 days". */
export function formatDuration(ms) {
  if (ms == null) return '—'
  const minutes = ms / 60_000
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))} min`
  const hours = minutes / 60
  if (hours < 48) return `${hours.toFixed(1)} hrs`
  return `${(hours / 24).toFixed(1)} days`
}

export const formatPercent = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`
