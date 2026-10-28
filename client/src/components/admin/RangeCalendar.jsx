import { useState } from 'react'
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { isoDayVn } from '@/lib/format'
import { cn } from '@/lib/utils'

const WEEKDAYS = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN']
const pad = (n) => String(n).padStart(2, '0')
const iso = (y, m, d) => `${y}-${pad(m + 1)}-${pad(d)}` // m is 0-based

/**
 * Month calendar for picking a date range (Monday first). `from` / `to` are 'YYYY-MM-DD' or ''.
 * Click once for the start, again for the end; clicking before the start restarts the range.
 */
export default function RangeCalendar({ from, to, onChange }) {
  const todayIso = isoDayVn()
  const anchor = from || todayIso
  const [view, setView] = useState({ y: Number(anchor.slice(0, 4)), m: Number(anchor.slice(5, 7)) - 1 })

  const shift = (delta) =>
    setView(({ y, m }) => {
      const next = new Date(y, m + delta, 1)
      return { y: next.getFullYear(), m: next.getMonth() }
    })

  const leading = (new Date(view.y, view.m, 1).getDay() + 6) % 7 // blanks before the 1st, Monday = 0
  const daysInMonth = new Date(view.y, view.m + 1, 0).getDate()
  const cells = [...Array(leading).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => iso(view.y, view.m, i + 1))]

  const pick = (day) => {
    if (!from || (from && to)) onChange({ from: day, to: '' })
    else if (day < from) onChange({ from: day, to: '' })
    else onChange({ from, to: day })
  }

  return (
    <div className="select-none">
      <div className="mb-2 flex items-center justify-between">
        <Button type="button" variant="ghost" size="icon-sm" onClick={() => shift(-1)} aria-label="Previous month">
          <ChevronLeftIcon />
        </Button>
        <span className="font-semibold">
          {pad(view.m + 1)}/{view.y}
        </span>
        <Button type="button" variant="ghost" size="icon-sm" onClick={() => shift(1)} aria-label="Next month">
          <ChevronRightIcon />
        </Button>
      </div>
      <div className="grid grid-cols-7 text-center text-caption text-muted-foreground">
        {WEEKDAYS.map((d) => (
          <span key={d} className="py-1">
            {d}
          </span>
        ))}
      </div>
      <div className="grid grid-cols-7">
        {cells.map((day, i) => {
          if (!day) return <span key={`blank-${i}`} />
          const isStart = day === from
          const isEnd = day === (to || from)
          const inRange = from && to && day > from && day < to
          return (
            <button
              key={day}
              type="button"
              onClick={() => pick(day)}
              className={cn(
                'h-9 cursor-pointer text-sm transition-colors',
                inRange && 'bg-primary/15',
                (isStart || isEnd) && 'bg-primary font-semibold text-primary-foreground',
                isStart && to && 'rounded-l-lg',
                isEnd && from && to && 'rounded-r-lg',
                isStart && (!to || from === to) && 'rounded-lg',
                !isStart && !isEnd && !inRange && 'rounded-lg hover:bg-muted',
                day === todayIso && !isStart && !isEnd && 'font-bold text-primary',
              )}
            >
              {Number(day.slice(8))}
            </button>
          )
        })}
      </div>
    </div>
  )
}
