import { useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import {
  ArrowDownToLineIcon,
  ArrowDownLeftIcon,
  ArrowUpRightIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DatabaseIcon,
  ExternalLinkIcon,
  InfoIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import DatePicker from '@/components/admin/DatePicker'
import UserLink from '@/components/admin/UserLink'
import { ShareSwatch } from '@/components/dashboard/ShareMarker'
import { Spinner } from '@/components/ui/spinner'
import { useAsync } from '@/hooks/useAsync'
import { formatDate, formatDateTime24, formatInt, formatShares, formatTime24, formatUsdt, isoDayVn } from '@/lib/format'
import { bscscanTxUrl } from '@/lib/orders'
import { shortAddress } from '@/lib/referrals'
import { cn } from '@/lib/utils'
import { getDailyReport } from '@/services/admin.service'

const card = 'rounded-[11.25px] border bg-card shadow-[0_1.25px_1.25px_rgb(0_0_0/0.04)]'
const th = 'border-y border-divider bg-muted px-2.5 py-[11.25px] text-left text-caption font-semibold whitespace-nowrap text-muted-foreground'
const td = 'border-b border-divider px-2.5 py-[11.25px] whitespace-nowrap'
const btn =
  'inline-flex h-[37.5px] items-center justify-center gap-2 rounded-lg border bg-card px-[11px] text-title font-semibold hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50'

const METHOD_LABEL = { bep20: 'USDT (BEP20)', zelle: 'Zelle', other: 'Manual / other', convert: 'Converted, no payment' }
const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'Asia/Ho_Chi_Minh' })

/** 'YYYY-MM-DD' ± n days (calendar arithmetic, no time zone involved). */
function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${formatUsdt(Math.abs(n))}`

function csvCell(v) {
  const s = String(v ?? '')
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

/** The ledger as a spreadsheet-friendly file, so the day can be ticked off against a bank / wallet statement. */
function downloadCsv(date, lines) {
  const head = ['Time (Vietnam)', 'Direction', 'Reference', 'Name', 'Referral code', 'Method', 'Tx / confirmation', 'To address', 'Class', 'Shares', 'Price (USDT)', 'Withdrawal fee kept (USDT)', 'Amount (USDT, signed)']
  const rows = lines.map((l) => [
    formatDateTime24(l.at, { seconds: true }),
    l.type === 'in' ? 'In' : 'Out',
    l.ref,
    l.party?.name,
    l.party?.code,
    METHOD_LABEL[l.method] ?? l.method,
    l.detail,
    l.address,
    l.shareType,
    l.shares,
    l.price,
    l.fee ?? '',
    l.type === 'in' ? l.amount : -l.amount,
  ])
  const text = [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' }))
  const a = Object.assign(document.createElement('a'), { href: url, download: `reconciliation-${date}.csv` })
  a.click()
  URL.revokeObjectURL(url)
}

function Tile({ label, value, unit, note, tone = 'default' }) {
  const tones = { default: 'text-foreground', success: 'text-success', warning: 'text-warning', danger: 'text-danger' }
  return (
    <article className={cn(card, 'px-[17.5px] py-[15px]')}>
      <p className="text-caption font-semibold text-muted-foreground uppercase">{label}</p>
      <p className={cn('pt-2 text-heading font-bold tabular-nums', tones[tone])}>
        {value}
        {unit && <span className="pl-1.5 text-caption font-medium text-muted-foreground">{unit}</span>}
      </p>
      {note && <p className="pt-1.5 text-caption text-muted-foreground">{note}</p>}
    </article>
  )
}

/** One class' sales: shares, money, and every price it sold at with the time the price changed. */
function ClassCard({ type, data, label }) {
  const { tiers, changes } = data
  return (
    <section className={cn(card, 'p-[18.75px]')} aria-label={`${label} sales`}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-title font-bold">
          <ShareSwatch type={type} />
          {label}
        </h3>
        <span className="text-caption text-muted-foreground">{formatInt(data.orders)} orders</span>
      </div>
      <p className="pt-3 text-heading font-bold tabular-nums">
        {formatShares(data.shares)}
        <span className="pl-1.5 text-caption font-medium text-muted-foreground">shares sold</span>
      </p>
      <p className="pt-1 text-title text-muted-foreground tabular-nums">{formatUsdt(data.amount)} USDT collected</p>

      {tiers.length === 0 && changes.length === 0 && <p className="pt-4 text-caption text-muted-foreground">No sales on this day.</p>}

      {tiers.length > 0 && (
        <div className="pt-4">
          <p className="pb-1.5 text-caption font-semibold text-muted-foreground">{tiers.length > 1 ? 'Sold at these prices' : 'Price per share'}</p>
          <ul className="divide-y divide-divider rounded-lg border">
            {tiers.map((t) => (
              <li key={t.price} className="flex items-center justify-between gap-3 px-3 py-2 text-caption">
                <span>
                  <span className="font-bold tabular-nums">{formatUsdt(t.price)} USDT</span>
                  <span className="block text-muted-foreground">
                    {formatTime24(t.firstAt)}
                    {t.lastAt !== t.firstAt && ` – ${formatTime24(t.lastAt)}`}
                  </span>
                </span>
                <span className="text-right tabular-nums">
                  <span className="block font-semibold">{formatShares(t.shares)} shares</span>
                  <span className="block text-muted-foreground">{formatUsdt(t.amount)} USDT</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {changes.length > 0 && (
        <ul className="space-y-1.5 pt-3">
          {changes.map((c) => (
            <li key={`${c.at}-${c.to}`} className="flex items-start gap-2 rounded-lg bg-warning-soft px-3 py-2 text-caption text-warning">
              <InfoIcon className="mt-px size-4 shrink-0" aria-hidden />
              <span>
                <span className="font-bold">Price updated at {formatTime24(c.at)}</span>
                <span className="tabular-nums">
                  {' '}
                  · {formatUsdt(c.from)} → {formatUsdt(c.to)} USDT
                </span>
                {c.by && <span className="block opacity-80">by {c.by}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function StatementRow({ label, count, amount, sign, strong, muted }) {
  return (
    <tr className={cn(strong && 'bg-muted/60 font-bold')}>
      <td className={cn(td, muted && 'text-muted-foreground', strong ? 'font-bold' : 'pl-5')}>{label}</td>
      <td className={cn(td, 'text-right text-muted-foreground tabular-nums')}>{count != null ? formatInt(count) : ''}</td>
      <td className={cn(td, 'text-right tabular-nums', sign === 'in' && 'text-success', sign === 'out' && 'text-danger', strong && 'font-bold')}>
        {sign === 'out' && amount > 0 ? '−' : sign === 'in' && amount > 0 ? '+' : ''}
        {formatUsdt(amount)}
      </td>
    </tr>
  )
}

function Statement({ report }) {
  const { summary: s, commissions, adjustments, open } = report
  const commissionTotal = commissions.pending.amount + commissions.available.amount
  return (
    <section className={cn(card, 'p-[18.75px]')} aria-label="Money in and out">
      <h3 className="text-title font-bold">Money in and out</h3>
      <p className="pt-[3.75px] text-caption text-muted-foreground">Tick these totals against the wallet and Zelle statements for the day.</p>
      <div className="overflow-x-auto pt-3">
        <table className="w-full text-caption">
          <thead>
            <tr>
              <th className={th}>Line</th>
              <th className={cn(th, 'text-right')}>Count</th>
              <th className={cn(th, 'text-right')}>USDT</th>
            </tr>
          </thead>
          <tbody>
            <StatementRow label="Money in" strong />
            <StatementRow label="USDT (BEP20)" count={s.in.bep20.orders} amount={s.in.bep20.amount} sign="in" />
            <StatementRow label="Zelle" count={s.in.zelle.orders} amount={s.in.zelle.amount} sign="in" />
            <StatementRow label="Manual / other" count={s.in.other.orders} amount={s.in.other.amount} sign="in" />
            <StatementRow label="Total in" count={s.in.orders} amount={s.in.total} sign="in" strong />
            <StatementRow label="Money out" strong />
            <StatementRow label="Withdrawals paid (after fee)" count={s.out.withdrawals.count} amount={s.out.withdrawals.amount} sign="out" />
            <StatementRow label="Total out" count={s.out.withdrawals.count} amount={s.out.total} sign="out" strong />
            <tr className="bg-primary-soft">
              <td className={cn(td, 'font-bold')}>Net movement</td>
              <td className={td} />
              <td className={cn(td, 'text-right font-bold tabular-nums', s.net < 0 && 'text-danger')}>{signed(s.net)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="mt-4 rounded-lg border border-dashed p-3">
        <p className="text-caption font-semibold text-muted-foreground">Not cash, so not in the total</p>
        <ul className="space-y-1 pt-2 text-caption">
          <li className="flex justify-between gap-3">
            <span className="text-muted-foreground">Referral commission credited ({formatInt(commissions.pending.count + commissions.available.count)})</span>
            <span className="font-semibold tabular-nums">{formatUsdt(commissionTotal)}</span>
          </li>
          {commissions.pending.count > 0 && (
            <li className="flex justify-between gap-3 pl-3">
              <span className="text-muted-foreground">of which still pending KYC</span>
              <span className="tabular-nums">{formatUsdt(commissions.pending.amount)}</span>
            </li>
          )}
          {(adjustments.credit.count > 0 || adjustments.debit.count > 0) && (
            <li className="flex justify-between gap-3">
              <span className="text-muted-foreground">Manual balance adjustments</span>
              <span className="font-semibold tabular-nums">
                {signed(adjustments.credit.amount)} / {signed(adjustments.debit.amount)}
              </span>
            </li>
          )}
          {(report.summary.out.withdrawals.fees ?? 0) > 0 && (
            <li className="flex justify-between gap-3">
              <span className="text-muted-foreground">Withdrawal fees kept (not sent)</span>
              <span className="font-semibold tabular-nums">{formatUsdt(report.summary.out.withdrawals.fees)}</span>
            </li>
          )}
          {report.summary.converted.orders > 0 && (
            <li className="flex justify-between gap-3">
              <span className="text-muted-foreground">Shares credited with no payment</span>
              <span className="font-semibold tabular-nums">{formatInt(report.summary.converted.orders)} orders</span>
            </li>
          )}
        </ul>
      </div>

      {(open.pendingReviewNow > 0 || open.withdrawalsPendingNow.count > 0) && (
        <div className="mt-3 flex items-start gap-2 rounded-lg bg-warning-soft px-3 py-2.5 text-caption text-warning">
          <TriangleAlertIcon className="mt-px size-4 shrink-0" aria-hidden />
          <p>
            Open right now (not in this day&apos;s totals until done):
            {open.pendingReviewNow > 0 && <span className="font-semibold"> {formatInt(open.pendingReviewNow)} payments waiting for review.</span>}
            {open.withdrawalsPendingNow.count > 0 && (
              <span className="font-semibold">
                {' '}
                {formatInt(open.withdrawalsPendingNow.count)} withdrawals to pay ({formatUsdt(open.withdrawalsPendingNow.amount)} USDT).
              </span>
            )}
          </p>
        </div>
      )}
    </section>
  )
}

function HourlyChart({ hourly }) {
  const data = hourly.map((h) => ({ ...h, label: `${h.hour}:00` }))
  const any = data.some((h) => h.in || h.out)
  return (
    <section className={cn(card, 'p-[18.75px]')} aria-label="Money by hour">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-title font-bold">By hour</h3>
          <p className="pt-[3.75px] text-caption text-muted-foreground">When the money moved (Vietnam time), in USDT.</p>
        </div>
        <ul className="flex items-center gap-4 text-caption" aria-hidden>
          <li className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm bg-success" /> Money in
          </li>
          <li className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm bg-warning" /> Money out
          </li>
        </ul>
      </div>
      {any ? (
        <div className="h-[220px] pt-3" role="img" aria-label="Bar chart of money in and money out for each hour of the day. The ledger below lists the same amounts.">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} margin={{ top: 4, right: 4, left: -12, bottom: 0 }} barGap={2}>
              <CartesianGrid vertical={false} stroke="var(--divider)" />
              <XAxis dataKey="label" tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: 'var(--subtle)' }} interval={2} />
              <YAxis tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: 'var(--subtle)' }} width={48} />
              <Tooltip
                contentStyle={{ borderRadius: 8, border: '1px solid var(--border)', fontSize: 12 }}
                formatter={(v, name) => [`${formatUsdt(v)} USDT`, name]}
                cursor={{ fill: 'var(--muted)' }}
              />
              <Bar dataKey="in" name="Money in" fill="var(--success)" radius={[2, 2, 0, 0]} />
              <Bar dataKey="out" name="Money out" fill="var(--warning)" radius={[2, 2, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <p className="py-10 text-center text-caption text-muted-foreground">No money moved on this day.</p>
      )}
    </section>
  )
}

const FILTERS = [
  ['all', 'All'],
  ['in', 'Money in'],
  ['out', 'Money out'],
]

function Ledger({ report }) {
  const [filter, setFilter] = useState('all')
  const lines = useMemo(() => report.ledger.filter((l) => filter === 'all' || l.type === filter), [report.ledger, filter])
  const totalIn = lines.filter((l) => l.type === 'in').reduce((s, l) => s + l.amount, 0)
  const totalOut = lines.filter((l) => l.type === 'out').reduce((s, l) => s + l.amount, 0)
  const noAccess = [!report.ledgerAccess.in && 'money in (needs Transactions access)', !report.ledgerAccess.out && 'money out (needs Referral access)'].filter(Boolean)

  return (
    <section className={cn(card, 'p-[18.75px]')} aria-label="Ledger">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-title font-bold">Ledger</h3>
          <p className="pt-[3.75px] text-caption text-muted-foreground">Every line behind the totals, oldest first.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Show" className="flex rounded-lg border bg-card p-[3.75px]">
            {FILTERS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                className={cn(
                  'h-[30px] rounded-md px-3 text-caption font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none',
                  filter === key ? 'bg-primary-soft text-primary' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <button type="button" className={btn} disabled={report.ledger.length === 0} onClick={() => downloadCsv(report.date, report.ledger)}>
            <ArrowDownToLineIcon className="size-4" aria-hidden />
            Export CSV
          </button>
        </div>
      </div>

      {noAccess.length > 0 && <p className="pt-3 text-caption text-muted-foreground">Lines for {noAccess.join(' and ')} are hidden for your account.</p>}
      {report.truncated && <p className="pt-3 text-caption text-warning">This day has more lines than are listed here; the totals above still count all of them.</p>}

      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[980px] text-caption">
          <thead>
            <tr>
              <th className={th}>Time</th>
              <th className={th}>Direction</th>
              <th className={th}>Reference</th>
              <th className={th}>Name</th>
              <th className={th}>Method</th>
              <th className={th}>Tx / confirmation</th>
              <th className={th}>Shares</th>
              <th className={cn(th, 'text-right')}>USDT</th>
            </tr>
          </thead>
          <tbody>
            {lines.length === 0 && (
              <tr>
                <td colSpan={8} className="py-10 text-center text-muted-foreground">
                  Nothing to show for this day.
                </td>
              </tr>
            )}
            {lines.map((l) => (
              <tr key={`${l.type}-${l.ref}`} className="hover:bg-muted/40">
                <td className={cn(td, 'tabular-nums')}>{formatDateTime24(l.at, { seconds: true })}</td>
                <td className={td}>
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption font-semibold',
                      l.type === 'in' ? 'bg-success-soft text-success' : 'bg-warning-soft text-warning',
                    )}
                  >
                    {l.type === 'in' ? <ArrowDownLeftIcon className="size-3.5" aria-hidden /> : <ArrowUpRightIcon className="size-3.5" aria-hidden />}
                    {l.type === 'in' ? 'In' : 'Out'}
                  </span>
                </td>
                <td className={cn(td, 'font-semibold')}>{l.ref}</td>
                <td className={td}>{l.party ? <UserLink user={l.party} id={l.party.id} className="font-semibold">{l.party.name}</UserLink> : '—'}</td>
                <td className={td}>{METHOD_LABEL[l.method] ?? l.method}</td>
                <td className={td}>
                  {l.detail && /^0x[0-9a-f]{64}$/i.test(l.detail) ? (
                    <a href={bscscanTxUrl(l.detail)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline" title={l.detail}>
                      {shortAddress(l.detail)}
                      <ExternalLinkIcon className="size-3.5" aria-hidden />
                      <span className="sr-only">(opens BscScan)</span>
                    </a>
                  ) : (
                    (l.detail ?? <span className="text-muted-foreground">—</span>)
                  )}
                  {l.type === 'out' && l.address && <span className="block text-muted-foreground" title={l.address}>to {shortAddress(l.address)}</span>}
                </td>
                <td className={cn(td, 'tabular-nums')}>
                  {l.type === 'out' && l.fee > 0 ? (
                    <span className="text-muted-foreground">
                      {formatUsdt(l.amount + l.fee)} − {formatUsdt(l.fee)} fee
                    </span>
                  ) : l.shareType ? (
                    <span className="inline-flex items-center gap-1.5">
                      <ShareSwatch type={l.shareType} />
                      {formatShares(l.shares)} × {formatUsdt(l.price)}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
                <td className={cn(td, 'text-right font-semibold tabular-nums', l.type === 'in' ? 'text-success' : 'text-danger')}>{l.type === 'in' ? '+' : '−'}{formatUsdt(l.amount)}</td>
              </tr>
            ))}
          </tbody>
          {lines.length > 0 && (
            <tfoot>
              <tr className="bg-muted/60 font-bold">
                <td colSpan={7} className={cn(td, 'text-right')}>
                  {filter === 'all' ? `In ${formatUsdt(totalIn)} − Out ${formatUsdt(totalOut)} =` : `${filter === 'in' ? 'Total in' : 'Total out'} (${formatInt(lines.length)} lines)`}
                </td>
                <td className={cn(td, 'text-right tabular-nums')}>{filter === 'all' ? signed(totalIn - totalOut) : formatUsdt(filter === 'in' ? totalIn : totalOut)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </section>
  )
}

export default function DailyReconciliation() {
  const [params, setParams] = useSearchParams()
  const today = isoDayVn()
  const requested = params.get('date')
  const date = requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) && requested <= today ? requested : today
  const [reloadKey, setReloadKey] = useState(0)
  const forceRefresh = useRef(false)

  const setDate = (next) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p)
        if (next === today) n.delete('date')
        else n.set('date', next)
        return n
      },
      { replace: true },
    )

  const { data: report, loading, error } = useAsync(
    () => {
      const refresh = forceRefresh.current
      forceRefresh.current = false
      return getDailyReport({ date, ...(refresh && { refresh: 1 }) }).then((r) => r.data)
    },
    [date, reloadKey],
  )
  const recalc = () => {
    forceRefresh.current = true
    setReloadKey((k) => k + 1)
  }
  // The previous day stays on screen (dimmed) until the new one arrives
  const showing = report
  const isToday = date === today

  return (
    <div className="space-y-[12.5px]">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[22px] leading-tight font-bold tracking-[-0.01em]">
            {WEEKDAY.format(new Date(`${date}T12:00:00+07:00`))}, {formatDate(date)}
          </h2>
          <p className="pt-1 text-caption text-muted-foreground" aria-live="polite">
            {loading && !showing && 'Loading…'}
            {showing?.meta.source === 'snapshot' && (
              <span className="inline-flex items-center gap-1.5">
                <DatabaseIcon className="size-3.5" aria-hidden />
                Saved copy from {formatDateTime24(showing.meta.generatedAt)}. Recalculate if orders changed since.
              </span>
            )}
            {showing?.meta.source === 'live' && (
              <>
                Calculated just now in {formatInt(showing.meta.computeMs)} ms{isToday ? ' · today updates as orders complete' : ''}
                {showing.meta.saved ? ' · saved for next time' : ''}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={cn(btn, 'w-[37.5px] px-0')} aria-label="Previous day" onClick={() => setDate(addDays(date, -1))}>
            <ChevronLeftIcon className="size-4" />
          </button>
          <DatePicker value={date} max={today} label="Day" onChange={setDate} />
          <button type="button" className={cn(btn, 'w-[37.5px] px-0')} aria-label="Next day" disabled={isToday} onClick={() => setDate(addDays(date, 1))}>
            <ChevronRightIcon className="size-4" />
          </button>
          <button type="button" className={btn} disabled={isToday} onClick={() => setDate(today)}>
            Today
          </button>
          <button type="button" className={btn} onClick={recalc} disabled={loading}>
            {loading ? <Spinner className="size-4" /> : <RefreshCwIcon className="size-4" aria-hidden />}
            {isToday ? 'Refresh' : 'Recalculate'}
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-title text-danger">
          {error.message}{' '}
          <button type="button" className="font-semibold underline" onClick={() => setReloadKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      )}

      {!showing && !error && (
        <div className="flex justify-center py-24">
          <Spinner className="size-6" />
        </div>
      )}

      {showing && (
        <div className={cn('space-y-[12.5px] transition-opacity', loading && 'opacity-60')} aria-busy={loading}>
          <div className="grid grid-cols-1 gap-[12.5px] sm:grid-cols-2 xl:grid-cols-4">
            <Tile label="Money in" value={`+${formatUsdt(showing.summary.in.total)}`} unit="USDT" tone="success" note={`${formatInt(showing.summary.in.orders)} completed orders`} />
            <Tile
              label="Money out"
              value={`−${formatUsdt(showing.summary.out.total)}`}
              unit="USDT"
              tone={showing.summary.out.total > 0 ? 'danger' : 'default'}
              note={`${formatInt(showing.summary.out.withdrawals.count)} withdrawals paid`}
            />
            <Tile label="Net movement" value={signed(showing.summary.net)} unit="USDT" tone={showing.summary.net < 0 ? 'danger' : 'default'} note="Money in minus money out" />
            <Tile
              label="Shares sold"
              value={formatShares(showing.classes.A.shares + showing.classes.B.shares)}
              note={`Class A ${formatShares(showing.classes.A.shares)} · Class B ${formatShares(showing.classes.B.shares)}`}
            />
          </div>

          <div className="grid grid-cols-1 gap-[12.5px] lg:grid-cols-2">
            <ClassCard type="A" label="Class A" data={showing.classes.A} />
            <ClassCard type="B" label="Class B" data={showing.classes.B} />
          </div>
          <p className="px-1 text-caption text-muted-foreground">
            An order is counted on the day it was completed, at the price locked when it was created. A price update therefore applies to orders created after it.
          </p>

          <div className="grid grid-cols-1 gap-[12.5px] lg:grid-cols-2">
            <Statement report={showing} />
            <HourlyChart hourly={showing.hourly} />
          </div>

          <Ledger key={showing.date} report={showing} />
        </div>
      )}
    </div>
  )
}
