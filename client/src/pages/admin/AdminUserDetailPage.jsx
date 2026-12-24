import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeftIcon, BanknoteIcon, CoinsIcon, ReceiptIcon, UserIcon, WalletIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@/components/ui/spinner'
import UserCommissionsTab from '@/components/admin/user/UserCommissionsTab'
import UserOrdersTab from '@/components/admin/user/UserOrdersTab'
import UserProfileTab from '@/components/admin/user/UserProfileTab'
import UserWithdrawalsTab from '@/components/admin/user/UserWithdrawalsTab'
import StatusBadge from '@/components/dashboard/StatusBadge'
import { useAdminAuth } from '@/hooks/useAdminAuth'
import { ACCOUNT_STATUS, KYC_STATUS } from '@/lib/adminUsers'
import { formatShares, formatUsdt } from '@/lib/format'
import { cn } from '@/lib/utils'
import * as adminService from '@/services/admin.service'

const initialsOf = (name = '') =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase()

/** A user's own page: profile and account actions, plus their transactions, commissions and withdrawals. */
export default function AdminUserDetailPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const outlet = useOutletContext()
  const { can } = useAdminAuth()
  const [searchParams, setSearchParams] = useSearchParams()
  const [user, setUser] = useState(null)
  const tabRefs = useRef({})

  // Tabs the signed-in admin may see: orders and money have their own permissions
  const tabs = useMemo(
    () =>
      [
        { key: 'profile', label: 'Profile', icon: UserIcon },
        can('orders:view') && { key: 'transactions', label: 'Transactions', icon: ReceiptIcon },
        can('referrals:view') && { key: 'commissions', label: 'Commissions', icon: CoinsIcon },
        can('referrals:view') && { key: 'withdrawals', label: 'Withdrawals', icon: BanknoteIcon },
      ].filter(Boolean),
    [can],
  )
  const requested = searchParams.get('tab')
  const tab = tabs.some((t) => t.key === requested) ? requested : 'profile'
  const selectTab = (key) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        key === 'profile' ? next.delete('tab') : next.set('tab', key)
        return next
      },
      { replace: true },
    )
  // Arrow keys move between tabs (WAI-ARIA tabs pattern)
  const onTabKeyDown = (e) => {
    const i = tabs.findIndex((t) => t.key === tab)
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length] : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs.at(-1) : null
    if (!next) return
    e.preventDefault()
    selectTab(next.key)
    tabRefs.current[next.key]?.focus()
  }

  useEffect(() => {
    setUser(null)
    adminService
      .getUser(id)
      .then(({ data }) => setUser(data))
      .catch((err) => {
        toast.error(err.message)
        navigate('/admin/users', { replace: true })
      })
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Reload holdings and wallet after something that changes them. */
  const reloadUser = useCallback(() => adminService.getUser(id).then(({ data }) => setUser(data)).catch(() => {}), [id])
  const onChanged = useCallback(() => outlet?.refreshStats?.(), [outlet])
  const openUser = useCallback((userId) => navigate(`/admin/users/${userId}`), [navigate])
  // Back to the list the admin came from (keeps its filters); straight to the list if this page was opened directly
  const goBack = () => (location.key !== 'default' ? navigate(-1) : navigate('/admin/users'))

  if (!user) {
    return (
      <div className="flex justify-center py-24">
        <Spinner className="size-6 text-muted-foreground" />
      </div>
    )
  }

  const kyc = KYC_STATUS[user.kycStatus]
  const account = ACCOUNT_STATUS[user.accountStatus]
  const kpis = [
    user.holdings && { label: 'Total shares', value: formatShares(user.holdings.totalShares), icon: ReceiptIcon },
    user.holdings && { label: 'Invested (USDT)', value: formatUsdt(user.holdings.totalInvested), icon: BanknoteIcon },
    user.wallet && { label: 'Commission available', value: formatUsdt(user.wallet.available), icon: CoinsIcon },
    user.wallet && { label: 'Withdrawn (USDT)', value: formatUsdt(user.wallet.withdrawn), icon: WalletIcon },
  ].filter(Boolean)

  return (
    <>
      <button
        type="button"
        onClick={goBack}
        className="-ml-1 inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-1 text-title font-semibold text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/30 focus-visible:outline-none"
      >
        <ArrowLeftIcon className="size-4" />
        Users &amp; KYC
      </button>

      {/* Identity header */}
      <header className="mt-1 flex flex-wrap items-center gap-4">
        <span aria-hidden className="flex size-[60px] shrink-0 items-center justify-center rounded-2xl bg-primary-soft text-subheading font-bold text-primary">
          {initialsOf(user.fullName) || '?'}
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[26px] leading-tight font-bold tracking-[-0.01em] sm:text-heading">{user.fullName}</h1>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1.5">
            <span className="text-title font-semibold">{user.applicationId}</span>
            <StatusBadge tone={kyc.tone} icon={false}>
              {kyc.label}
            </StatusBadge>
            <StatusBadge tone={account.tone} icon={false}>
              {account.label}
            </StatusBadge>
            {user.deletedAt && (
              <StatusBadge tone="danger" icon={false}>
                Deleted
              </StatusBadge>
            )}
            <span className="text-caption text-muted-foreground">
              {user.email} · {user.referralCode}
            </span>
          </div>
        </div>
      </header>

      {kpis.length > 0 && (
        <div className="mt-[18.75px] grid grid-cols-2 gap-[11.25px] xl:grid-cols-4">
          {kpis.map(({ label, value, icon }) => {
            const Icon = icon
            return (
              <article key={label} className="flex items-center gap-[12.5px] rounded-lg border bg-card px-3 py-[15px] shadow-[0_1.25px_1.25px_rgb(0_0_0/0.04)] sm:px-[17.5px]">
                <span className="flex size-[37.5px] shrink-0 items-center justify-center rounded-[8.75px] bg-primary-soft text-primary">
                  <Icon className="size-[21.25px]" />
                </span>
                <div className="min-w-0 space-y-[5px]">
                  <p className="text-caption text-muted-foreground">{label}</p>
                  <p className="truncate text-title font-bold tabular-nums">{value}</p>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {/* Tabs: the current one lives in the URL (?tab=), so it can be linked to and Back works */}
      <div role="tablist" aria-label="User sections" onKeyDown={onTabKeyDown} className="mt-[12.5px] mb-[17.5px] flex overflow-x-auto rounded-lg border bg-card p-[5px]">
        {tabs.map(({ key, label, icon }) => {
          const Icon = icon
          const active = tab === key
          return (
            <button
              key={key}
              ref={(el) => (tabRefs.current[key] = el)}
              id={`user-tab-${key}`}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={`user-panel-${key}`}
              tabIndex={active ? 0 : -1}
              onClick={() => selectTab(key)}
              className={cn(
                'flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-[7.5px] px-4 text-title whitespace-nowrap text-muted-foreground transition-colors outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/40',
                active && 'bg-primary-soft font-bold text-foreground hover:bg-primary-soft',
              )}
            >
              <Icon className="size-4" aria-hidden />
              {label}
            </button>
          )
        })}
      </div>

      <div role="tabpanel" id={`user-panel-${tab}`} aria-labelledby={`user-tab-${tab}`} tabIndex={-1} className="outline-none">
        {tab === 'profile' && (
          <UserProfileTab user={user} setUser={setUser} reloadUser={reloadUser} onChanged={onChanged} onOpenUser={openUser} startEditing={!!location.state?.edit} />
        )}
        {tab === 'transactions' && <UserOrdersTab userId={user._id} onChanged={() => { reloadUser(); onChanged() }} />}
        {tab === 'commissions' && <UserCommissionsTab userId={user._id} />}
        {tab === 'withdrawals' && <UserWithdrawalsTab userId={user._id} />}
      </div>
    </>
  )
}
