import ExcelJS from 'exceljs'
import { VN_OFFSET_MS, dayKey } from './timezone.js'

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export const COLUMN_FORMAT = {
  datetime: 'dd/mm/yyyy hh:mm',
  money: '#,##0.00',
  integer: '#,##0',
  percent: '0.##',
}

/** Vietnamese labels for values that are stored as codes. */
export const VI = {
  yesNo: (v) => (v ? 'Có' : 'Không'),
  // KYC: complete with the 3 identity photos and the face (User.js kycStatusOf)
  kycStatus: { pending: 'Chưa hoàn tất', approved: 'Đã KYC', rejected: 'Từ chối' },
  accountStatus: { active: 'Hoạt động', locked: 'Đã khóa' },
  faceStatus: { none: 'Chưa quét', approved: 'Đã quét' },
  orderStatus: {
    awaiting_payment: 'Chờ thanh toán',
    paying: 'Đang thanh toán',
    verifying: 'Đang xác minh',
    pending_review: 'Chờ admin duyệt',
    completed: 'Hoàn tất',
    rejected: 'Bị từ chối',
    cancelled: 'Đã hủy',
  },
  paymentMethod: { bep20: 'USDT (BEP20)', zelle: 'Zelle', other: 'Khác' },
  commissionStatus: { pending: 'Đang chờ (chưa được rút)', available: 'Có thể rút' },
}

/**
 * Sends an .xlsx file: one sheet, a bold frozen header row, filters, and per-column formats.
 * columns: [{ header, key, width, format? }] — dates must be Date objects, money plain numbers.
 */
export async function sendExcel(res, { filename, sheet, columns, rows }) {
  const workbook = new ExcelJS.Workbook()
  workbook.created = new Date()
  const ws = workbook.addWorksheet(sheet, { views: [{ state: 'frozen', ySplit: 1 }] })
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width ?? 18, style: c.format ? { numFmt: COLUMN_FORMAT[c.format] ?? c.format } : {} }))
  // Excel has no time zones: it shows the UTC clock of a Date, so move each date to Vietnam's wall clock first
  ws.addRows(rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? new Date(v.getTime() + VN_OFFSET_MS) : v]))))

  const header = ws.getRow(1)
  header.height = 24
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } }
  header.alignment = { vertical: 'middle', wrapText: true }
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE61E32' } }
  })
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } }

  res.set('Content-Type', XLSX_MIME)
  res.set('Content-Disposition', `attachment; filename="${filename}"`)
  await workbook.xlsx.write(res)
  res.end()
}

/** Mongo date condition for an optional From/To ('YYYY-MM-DD', both days included, Vietnam time); undefined when both are empty. */
export function dateRange(from, to) {
  if (!from && !to) return undefined
  return {
    ...(from && { $gte: new Date(`${from}T00:00:00.000+07:00`) }),
    ...(to && { $lte: new Date(`${to}T23:59:59.999+07:00`) }),
  }
}

export const stamp = () => dayKey()
