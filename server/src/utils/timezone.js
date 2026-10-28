/** Everything the admins and investors see (day buckets, "today", Excel dates) is in Vietnam time, whatever the server's own time zone is. */
export const TIME_ZONE = 'Asia/Ho_Chi_Minh'
const DAY = 24 * 60 * 60 * 1000
export const VN_OFFSET_MS = 7 * 60 * 60 * 1000 // UTC+7, Vietnam has no daylight saving

/** 00:00 (Vietnam) of the Vietnamese day that contains `d`. */
export const startOfDay = (d = new Date()) => new Date(Math.floor((new Date(d).getTime() + VN_OFFSET_MS) / DAY) * DAY - VN_OFFSET_MS)

/** 'YYYY-MM-DD' of the Vietnamese day that contains `d`. */
export const dayKey = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(d)

const parts = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

/** "25/10/2026 14:05:09" in Vietnam time. */
export function formatVn(d) {
  const p = Object.fromEntries(parts.formatToParts(new Date(d)).map((x) => [x.type, x.value]))
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}:${p.second}`
}
