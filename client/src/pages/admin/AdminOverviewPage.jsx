import DailyReconciliation from '@/components/admin/overview/DailyReconciliation'
// The longer-range charts (users, volume, allocation) live on in components/admin/overview/TrendsOverview.jsx;
// render <TrendsOverview /> here (or behind a tab) to bring them back.

/** Admin home: one day's money in and out, shares sold per class and price, and the ledger behind them. */
export default function AdminOverviewPage() {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-[26px] leading-tight font-bold tracking-[-0.01em] sm:text-heading">Overview</h1>
        <p className="pt-[6.25px] text-title text-muted-foreground">Monitor Ameritec IPS Pre-IPO operations and reconcile each day&apos;s money.</p>
      </div>
      <DailyReconciliation />
    </div>
  )
}
