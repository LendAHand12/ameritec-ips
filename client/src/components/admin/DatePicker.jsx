import { useState } from 'react'
import { CalendarIcon } from 'lucide-react'
import { Calendar } from '@/components/ui/calendar'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { formatDate, isoDayVn } from '@/lib/format'
import { cn } from '@/lib/utils'

// 'YYYY-MM-DD' <-> a local-midnight Date, so the picker never shifts a day across time zones
const toDate = (iso) => (iso ? new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) : undefined)
const pad = (n) => String(n).padStart(2, '0')
const toIso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/**
 * A day picker: a button that shows the chosen day as dd/mm/yyyy and opens the shadcn Calendar.
 * `value` / `onChange` / `min` / `max` are 'YYYY-MM-DD' strings (Vietnam days); `max` defaults to today.
 */
export default function DatePicker({ value, onChange, min, max = isoDayVn(), label = 'Choose a day', className }) {
  const [open, setOpen] = useState(false)
  const selected = toDate(value)
  const last = toDate(max)
  const first = toDate(min)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={`${label}: ${value ? formatDate(value) : 'none'}`}
        className={cn(
          'inline-flex h-[37.5px] min-w-[150px] items-center justify-between gap-2 rounded-lg border bg-card px-3 text-title font-semibold tabular-nums hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none',
          className,
        )}
      >
        {value ? formatDate(value) : 'Select a day'}
        <CalendarIcon className="size-4 text-muted-foreground" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-0">
        <Calendar
          mode="single"
          required
          selected={selected}
          defaultMonth={selected ?? last}
          onSelect={(d) => {
            if (!d) return
            onChange(toIso(d))
            setOpen(false)
          }}
          disabled={[...(last ? [{ after: last }] : []), ...(first ? [{ before: first }] : [])]}
          startMonth={first ?? new Date(2024, 0)}
          endMonth={last}
          captionLayout="dropdown"
          weekStartsOn={1}
          autoFocus
        />
      </PopoverContent>
    </Popover>
  )
}
