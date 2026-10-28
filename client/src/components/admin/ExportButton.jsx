import { useState } from 'react'
import { ArrowDownToLineIcon } from 'lucide-react'
import RangeCalendar from '@/components/admin/RangeCalendar'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

/** Types digits and adds the slashes: "25102026" -> "25/10/2026". */
const maskDate = (v) => {
  const d = v.replace(/\D/g, '').slice(0, 8)
  return [d.slice(0, 2), d.slice(2, 4), d.slice(4)].filter(Boolean).join('/')
}

/** 'dd/mm/yyyy' -> 'yyyy-mm-dd', or null when it is not a real calendar date. */
function toIso(text) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text)
  if (!m) return null
  const [, dd, mm, yyyy] = m
  const date = new Date(Number(yyyy), Number(mm) - 1, Number(dd))
  const real = date.getFullYear() === Number(yyyy) && date.getMonth() === Number(mm) - 1 && date.getDate() === Number(dd)
  return real ? `${yyyy}-${mm}-${dd}` : null
}

/** 'yyyy-mm-dd' -> 'dd/mm/yyyy' */
const toText = (isoDate) => (isoDate ? `${isoDate.slice(8)}/${isoDate.slice(5, 7)}/${isoDate.slice(0, 4)}` : '')

/**
 * The "Export Excel" button every admin list uses, so they all look and read the same. `count` = selected rows.
 * It opens a popup with a calendar to pick an optional From/To date (dd/mm/yyyy, typed or clicked);
 * `onExport({ from, to })` gets 'YYYY-MM-DD' strings (or '' when left empty).
 */
export default function ExportButton({ onExport, loading, count = 0 }) {
  const [open, setOpen] = useState(false)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')

  const fromIso = from ? toIso(from) : ''
  const toIsoValue = to ? toIso(to) : ''
  const message =
    (from && !fromIso && '"From" must be a valid date (dd/mm/yyyy).') ||
    (to && !toIsoValue && '"To" must be a valid date (dd/mm/yyyy).') ||
    (fromIso && toIsoValue && fromIso > toIsoValue && '"From" must not be after "To".') ||
    ''

  const submit = async () => {
    if (message) return
    await onExport({ from: fromIso, to: toIsoValue })
    setOpen(false)
  }

  return (
    <>
      <Button className="h-[50px] min-w-[150px] gap-3 px-[21.25px] text-title font-bold" onClick={() => setOpen(true)} disabled={loading}>
        {count ? `Export Excel (${count})` : 'Export Excel'}
        {loading ? <Spinner className="size-5" /> : <ArrowDownToLineIcon className="size-[22.5px]" />}
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[360px]">
          <DialogHeader>
            <DialogTitle>Export Excel</DialogTitle>
            <DialogDescription>Choose a date range, or leave it empty to export every date.</DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="export-from">From date</Label>
              <Input id="export-from" inputMode="numeric" placeholder="dd/mm/yyyy" value={from} onChange={(e) => setFrom(maskDate(e.target.value))} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="export-to">To date</Label>
              <Input id="export-to" inputMode="numeric" placeholder="dd/mm/yyyy" value={to} onChange={(e) => setTo(maskDate(e.target.value))} />
            </div>
          </div>

          <RangeCalendar
            from={fromIso || ''}
            to={toIsoValue || ''}
            onChange={({ from: f, to: t }) => {
              setFrom(toText(f))
              setTo(toText(t))
            }}
          />

          <p className={cn('min-h-4 text-caption', message ? 'text-destructive' : 'text-muted-foreground')}>{message}</p>

          <DialogFooter>
            {(from || to) && (
              <Button variant="ghost" onClick={() => (setFrom(''), setTo(''))}>
                Clear
              </Button>
            )}
            <Button onClick={submit} disabled={!!message || loading} className="gap-2">
              {loading ? <Spinner className="size-4" /> : <ArrowDownToLineIcon className="size-4" />}
              Export
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
