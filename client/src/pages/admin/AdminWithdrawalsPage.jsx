import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  BanknoteIcon,
  CheckIcon,
  CircleCheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  SearchIcon,
  WalletIcon,
  XIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import Pagination from '@/components/admin/Pagination'
import UserLink from '@/components/admin/UserLink'
import { PaidDialog, RejectDialog } from '@/components/admin/WithdrawalDialogs'
import StatusBadge from '@/components/dashboard/StatusBadge'
import { useAdminAuth } from '@/hooks/useAdminAuth'
import { useAsync } from '@/hooks/useAsync'
import { useDebounced } from '@/hooks/useDebounced'
import { formatDateTime24, formatInt, formatUsdt } from '@/lib/format'
import { bscscanTxUrl } from '@/lib/orders'
import { WITHDRAWAL_STATUS, shortAddress } from '@/lib/referrals'
import { cn } from '@/lib/utils'
import { walletConfigured } from '@/lib/wallet-config'
import { listWithdrawals } from '@/services/admin.service'

// The wallet libraries are heavy: only fetched when an admin opens the pay-with-wallet window
const PayWithWalletDialog = lazy(() => import('@/components/admin/PayWithWalletDialog'))

const PAGE_SIZE = 15
const HOUR = 3_600_000
const BTN = 'h-9 rounded-lg px-3 text-sm font-semibold'
const card = 'rounded-[11.25px] border bg-card shadow-[0_1.25px_1.25px_rgb(0_0_0/0.04)]'
// One grid for the column names and every row (rows are subgrids of it), so a column is as wide as its widest cell
// and the names always line up with the values, however long a row's content is
const COLUMNS = 'md:grid md:grid-cols-[minmax(0,1.2fr)_auto_auto_minmax(0,1.5fr)_auto] md:gap-x-6'
const SUBGRID = 'md:col-span-5 md:grid md:grid-cols-subgrid md:items-center'

// The tabs are filters on one list; "pending" is the work queue and the default
const TABS = [
  { key: 'pending', label: 'To pay' },
  { key: 'paid', label: 'Paid' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'all', label: 'All' },
]

const initials = (name = '') =>
  name
    .split(' ')
    .filter(Boolean)
    .slice(-2)
    .map((w) => w[0])
    .join('')
    .toUpperCase()

/** "2 h", "30 h", "3 d": how long a request has been waiting. */
function waited(from, now) {
  const hours = Math.max(0, (now - new Date(from).getTime()) / HOUR)
  if (hours < 1) return 'under 1 h'
  return hours < 48 ? `${Math.floor(hours)} h` : `${Math.floor(hours / 24)} d`
}

function Summary({ totals, now }) {
  if (!totals) return <div className={cn(card, 'h-[92px] animate-pulse bg-muted/60')} aria-hidden />
  const { pending, paid, rejected } = totals
  const waiting = pending.count > 0
  return (
    <section className={cn(card, 'flex flex-wrap items-center justify-between gap-x-8 gap-y-4 px-[18.75px] py-4')} aria-label="Summary">
      <div className="flex items-center gap-3.5">
        <span className={cn('flex size-12 shrink-0 items-center justify-center rounded-xl', waiting ? 'bg-warning-soft text-warning' : 'bg-success-soft text-success')}>
          {waiting ? <BanknoteIcon className="size-6" aria-hidden /> : <CircleCheckIcon className="size-6" aria-hidden />}
        </span>
        <div>
          <p className="text-caption font-semibold text-muted-foreground uppercase">{waiting ? 'To send now' : 'All caught up'}</p>
          {waiting ? (
            <>
              <p className="text-heading font-bold tabular-nums">
                {formatUsdt(pending.amount)} <span className="text-caption font-medium text-muted-foreground">USDT</span>
              </p>
              <p className="text-caption text-muted-foreground">
                {formatInt(pending.count)} request{pending.count === 1 ? '' : 's'} · oldest waiting {waited(pending.oldestAt, now)}
              </p>
            </>
          ) : (
            <p className="text-title text-muted-foreground">No withdrawal is waiting for payment.</p>
          )}
        </div>
      </div>
      <dl className="flex gap-8 text-caption">
        <div>
          <dt className="text-muted-foreground">Paid out</dt>
          <dd className="pt-0.5 text-title font-bold tabular-nums">{formatUsdt(paid.amount)} USDT</dd>
          <dd className="text-muted-foreground">
            {formatInt(paid.count)} requests{paid.fees > 0 ? ` · ${formatUsdt(paid.fees)} fees kept` : ''}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Rejected</dt>
          <dd className="pt-0.5 text-title font-bold tabular-nums">{formatInt(rejected.count)}</dd>
          <dd className="text-muted-foreground">{formatUsdt(rejected.gross)} USDT returned</dd>
        </div>
      </dl>
    </section>
  )
}

function Row({ w, canManage, canPayWithWallet, onAct }) {
  const s = WITHDRAWAL_STATUS[w.status]
  const pending = w.status === 'pending'
  const actionable = pending && canManage
  return (
    <li className={cn('space-y-3 border-b border-divider px-[18.75px] py-4 last:border-0 hover:bg-muted/30 md:space-y-0', SUBGRID)}>
      {/* Who */}
      <div className="flex min-w-0 items-center gap-3">
        <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary-soft text-caption font-bold text-primary">
          {initials(w.user?.fullName) || '?'}
        </span>
        <div className="min-w-0">
          <p className="truncate text-title font-semibold">{w.user ? <UserLink user={w.user} /> : <span className="text-subtle">Deleted user</span>}</p>
          <p className="text-caption text-muted-foreground">{w.code}</p>
        </div>
      </div>

      {/* When it was requested */}
      <p className="text-caption text-muted-foreground tabular-nums md:text-foreground">{formatDateTime24(w.date)}</p>

      {/* How much */}
      <div>
        <p className="text-title font-bold tabular-nums">
          {formatUsdt(w.net)} <span className="text-caption font-medium text-muted-foreground">USDT</span>
        </p>
        {w.fee > 0 && (
          <p className="text-caption text-muted-foreground tabular-nums">
            {formatUsdt(w.amount)} − {formatUsdt(w.fee)} fee
          </p>
        )}
      </div>

      {/* Where to: the whole address, large, so it can be checked before paying */}
      <div className="flex items-center gap-2">
        {/* Wide screens: the whole address. Narrower ones: start and end only (the full address is the tooltip and the copy button) */}
        <span className="min-w-0 font-mono text-sm leading-snug break-all" title={w.address}>
          <span aria-hidden className="xl:hidden">{`${w.address.slice(0, 10)}…${w.address.slice(-8)}`}</span>
          <span className="sr-only xl:not-sr-only">{w.address}</span>
        </span>
        <button
          type="button"
          aria-label={`Copy wallet address of ${w.code}`}
          className="flex size-11 shrink-0 items-center justify-center rounded-lg border bg-card text-primary hover:bg-primary-soft focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          onClick={() => navigator.clipboard.writeText(w.address).then(() => toast.success('Address copied'))}
        >
          <CopyIcon className="size-5" />
        </button>
      </div>

      {/* What happened / what to do */}
      <div className="flex flex-wrap items-center gap-2">
        {actionable ? (
          <>
            {canPayWithWallet && (
              <Button className={BTN} onClick={() => onAct('wallet', w)}>
                <WalletIcon aria-hidden />
                Connect wallet &amp; pay
              </Button>
            )}
            <Button variant={canPayWithWallet ? 'outline' : 'default'} className={BTN} onClick={() => onAct('paid', w)}>
              <CheckIcon aria-hidden />
              Mark paid
            </Button>
            <Button variant="outline" className={cn(BTN, 'text-destructive hover:text-destructive')} onClick={() => onAct('reject', w)}>
              <XIcon aria-hidden />
              Reject
            </Button>
          </>
        ) : (
          <div>
            <StatusBadge tone={s.tone} icon={false}>
              {s.label}
            </StatusBadge>
            {w.processedAt && <p className="pt-1 text-caption text-muted-foreground">{formatDateTime24(w.processedAt)}</p>}
            {w.txHash && (
              <a
                href={bscscanTxUrl(w.txHash)}
                target="_blank"
                rel="noreferrer"
                className="mt-0.5 inline-flex items-center gap-1 font-mono text-caption font-semibold text-primary hover:underline"
                title={w.txHash}
              >
                {shortAddress(w.txHash)}
                <ExternalLinkIcon className="size-3" aria-hidden />
                <span className="sr-only">(opens BscScan)</span>
              </a>
            )}
          </div>
        )}
      </div>
      {w.status === 'rejected' && w.rejectionReason && (
        <p className="rounded-lg bg-muted/60 px-3 py-2 text-caption text-muted-foreground md:col-span-5">
          <span className="font-semibold text-foreground">Reason shown to the user: </span>
          {w.rejectionReason}
        </p>
      )}
    </li>
  )
}

function SkeletonRows() {
  return (
    <ul aria-hidden>
      {[0, 1, 2, 3].map((i) => (
        <li key={i} className="flex items-center gap-4 border-b border-divider px-[18.75px] py-4 last:border-0">
          <span className="size-10 shrink-0 animate-pulse rounded-full bg-muted" />
          <span className="flex-1 space-y-2">
            <span className="block h-3.5 w-40 animate-pulse rounded bg-muted" />
            <span className="block h-3 w-56 animate-pulse rounded bg-muted/70" />
          </span>
          <span className="hidden h-4 w-24 animate-pulse rounded bg-muted sm:block" />
          <span className="hidden h-11 w-44 animate-pulse rounded-lg bg-muted md:block" />
        </li>
      ))}
    </ul>
  )
}

function Empty({ tab, searching, onClearSearch, onShow }) {
  const Icon = searching ? SearchIcon : tab === 'pending' ? CircleCheckIcon : BanknoteIcon
  const text = searching
    ? 'No withdrawal matches your search.'
    : tab === 'pending'
      ? 'Nothing is waiting. Every request has been handled.'
      : 'There are no requests in this list yet.'
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-14 text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Icon className="size-6" aria-hidden />
      </span>
      <p className="text-title text-muted-foreground">{text}</p>
      {searching ? (
        <Button variant="outline" className="h-10" onClick={onClearSearch}>
          Clear search
        </Button>
      ) : (
        tab === 'pending' && (
          <Button variant="outline" className="h-10" onClick={() => onShow('paid')}>
            See paid requests
          </Button>
        )
      )}
    </div>
  )
}

/** Withdrawal requests: the queue of USDT payouts to send, and the record of what was paid or declined. */
export default function AdminWithdrawalsPage() {
  const { can } = useAdminAuth()
  const canManage = can('referrals:manage')
  const [params, setParams] = useSearchParams()
  const tab = TABS.some((t) => t.key === params.get('status')) ? params.get('status') : 'pending'
  const [search, setSearch] = useState('')
  const q = useDebounced(search.trim())
  const [page, setPage] = useState(1)
  const [settling, setSettling] = useState(null) // { type: 'wallet' | 'paid' | 'reject', withdrawal }
  const [reloadKey, setReloadKey] = useState(0)
  // "Waiting 30 h" must keep moving while the page stays open
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])

  const query = useMemo(
    () => Object.fromEntries(Object.entries({ q, status: tab === 'all' ? '' : tab, page, limit: PAGE_SIZE }).filter(([, v]) => v !== '')),
    [q, tab, page],
  )
  const { data, loading, error } = useAsync(() => listWithdrawals(query), [query, reloadKey])
  const rows = data?.data ?? []
  const pagination = data?.pagination
  const totals = data?.totals
  const chain = data?.chain
  const canPayWithWallet = walletConfigured && !!chain

  const changeTab = (key) => {
    setParams(key === 'pending' ? {} : { status: key }, { replace: true })
    setPage(1)
  }
  const onSettled = () => {
    setSettling(null)
    setReloadKey((k) => k + 1)
  }
  const countOf = (key) => (key === 'all' ? Object.values(totals ?? {}).reduce((s, t) => s + t.count, 0) : totals?.[key]?.count)

  return (
    <div className="space-y-[12.5px]">
      <div>
        <h1 className="text-[26px] leading-tight font-bold tracking-[-0.01em] sm:text-heading">Withdrawals</h1>
        <p className="pt-[6.25px] text-title text-muted-foreground">Pay each request from your wallet. Rejecting returns the amount to the user.</p>
      </div>

      <Summary totals={totals} now={now} />

      <section className={card} aria-label="Withdrawal requests">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-divider px-[18.75px] py-3">
          <div role="tablist" aria-label="Request status" className="flex flex-wrap gap-1 rounded-lg bg-muted p-1">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={tab === t.key}
                onClick={() => changeTab(t.key)}
                className={cn(
                  'h-10 rounded-md px-3.5 text-title font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none',
                  tab === t.key ? 'bg-card text-foreground shadow-[0_1px_1px_rgb(0_0_0/0.08)]' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {t.label}
                {countOf(t.key) != null && (
                  <span className={cn('ml-2 rounded-full px-1.5 py-0.5 text-caption tabular-nums', tab === t.key ? 'bg-primary-soft text-primary' : 'bg-card/70')}>{formatInt(countOf(t.key))}</span>
                )}
              </button>
            ))}
          </div>
          <label className="flex h-11 w-full items-center gap-2.5 rounded-lg border bg-card px-3 focus-within:ring-3 focus-within:ring-ring/30 sm:w-[300px]">
            <SearchIcon className="size-5 shrink-0 text-subtle" aria-hidden />
            <input
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
                setPage(1)
              }}
              placeholder="Search name, code or wallet"
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-subtle"
              aria-label="Search withdrawals"
            />
          </label>
        </div>

        {error && (
          <div role="alert" className="m-4 rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-title text-danger">
            {error.message}{' '}
            <button type="button" className="font-semibold underline" onClick={() => setReloadKey((k) => k + 1)}>
              Try again
            </button>
          </div>
        )}

        <div className={cn('transition-opacity', COLUMNS, loading && data && 'opacity-50')} aria-busy={loading}>
          {/* Column names, shown only where the rows are laid out as columns */}
          <div className={cn('hidden border-b border-divider bg-muted px-[18.75px] py-3 text-sm font-semibold text-muted-foreground', SUBGRID)} aria-hidden>
            <span>Request</span>
            <span>Requested</span>
            <span>{tab === 'pending' ? 'To send' : 'Amount'}</span>
            <span>Wallet (BEP20)</span>
            <span>{tab === 'pending' ? 'Action' : 'Status'}</span>
          </div>
          {data && rows.length > 0 && (
            <ul role="list" className="md:contents">
              {rows.map((w) => (
                <Row key={w.id} w={w} canManage={canManage} canPayWithWallet={canPayWithWallet} onAct={(type, withdrawal) => setSettling({ type, withdrawal })} />
              ))}
            </ul>
          )}
        </div>
        {!data && !error && <SkeletonRows />}
        {data && rows.length === 0 && <Empty tab={tab} searching={!!q} onClearSearch={() => setSearch('')} onShow={changeTab} />}

        <div className="flex min-h-[60px] flex-wrap items-center justify-between gap-3 border-t border-divider px-5 py-3">
          <p className="text-title text-muted-foreground">{pagination?.total ? `${formatInt(pagination.total)} request${pagination.total === 1 ? '' : 's'}` : ''}</p>
          {pagination && <Pagination page={pagination.page} totalPages={pagination.totalPages} onChange={setPage} />}
        </div>
      </section>

      {settling?.type === 'wallet' && (
        <Suspense fallback={null}>
          <PayWithWalletDialog withdrawal={settling.withdrawal} chain={chain} onClose={() => setSettling(null)} onDone={onSettled} />
        </Suspense>
      )}
      {settling?.type === 'paid' && <PaidDialog withdrawal={settling.withdrawal} onClose={() => setSettling(null)} onDone={onSettled} />}
      {settling?.type === 'reject' && <RejectDialog withdrawal={settling.withdrawal} onClose={() => setSettling(null)} onDone={onSettled} />}
    </div>
  )
}
