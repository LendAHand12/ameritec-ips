import { useState } from 'react'
import { Spinner } from '@/components/ui/spinner'
import FilterSelect from '@/components/admin/FilterSelect'
import Pagination from '@/components/admin/Pagination'
import { useAsync } from '@/hooks/useAsync'
import { formatInt } from '@/lib/format'
import { cn } from '@/lib/utils'

const PAGE_SIZE = 10
export const th = 'border-y border-divider bg-muted px-2.5 py-[11.25px] text-left text-caption font-semibold whitespace-nowrap text-muted-foreground'
export const td = 'border-b border-divider px-2.5 py-[11.25px] whitespace-nowrap'

/**
 * One user's history (orders, commissions or withdrawals) as a paged table with an optional status filter.
 * `load` takes { userId, status, page, limit } and returns the admin list response ({ data, pagination }).
 */
export default function UserHistoryTable({ userId, load, reloadKey = 0, columns, minWidth = 900, renderRow, statusOptions, statusLabel = 'Status', noun, empty }) {
  const [status, setStatus] = useState('')
  const [page, setPage] = useState(1)

  const { data, loading, error } = useAsync(
    () => load(Object.fromEntries(Object.entries({ userId, status, page, limit: PAGE_SIZE }).filter(([, v]) => v !== ''))),
    [userId, status, page, reloadKey],
  )
  const rows = data?.data ?? []
  const pagination = data?.pagination

  return (
    <section className="overflow-hidden rounded-[11.25px] border bg-card shadow-[0_1.25px_1.25px_rgb(0_0_0/0.04)]">
      {statusOptions && (
        <div className="flex flex-wrap items-center gap-[8.75px] border-b border-divider bg-muted px-[18.75px] py-[13.75px]">
          <div className="w-full sm:w-60">
            <FilterSelect
              label={statusLabel}
              allLabel={`All ${statusLabel}es`}
              options={statusOptions}
              value={status}
              onChange={(v) => {
                setStatus(v)
                setPage(1)
              }}
            />
          </div>
          {status && (
            <button
              type="button"
              onClick={() => {
                setStatus('')
                setPage(1)
              }}
              className="h-[42.5px] px-3 text-title font-semibold whitespace-nowrap text-primary hover:underline"
            >
              Reset Filter
            </button>
          )}
        </div>
      )}

      <div className={cn('overflow-x-auto transition-opacity', loading && data && 'opacity-50')}>
        <table className="w-full border-collapse" style={{ minWidth }}>
          <thead>
            <tr>
              {columns.map((label, i) => (
                <th key={label} className={cn(th, i === 0 && 'pl-5')}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>{rows.map(renderRow)}</tbody>
        </table>
        {!data && loading && <Spinner className="mx-auto my-16 size-6 text-muted-foreground" />}
        {error && !data && <p className="py-12 text-center text-destructive">{error.message}</p>}
        {data && !rows.length && <p className="py-12 text-center text-title text-muted-foreground">{status ? `No ${noun} match this filter.` : empty}</p>}
      </div>

      <div className="flex min-h-[60px] flex-wrap items-center justify-between gap-3 px-5 py-3">
        <p className="text-title text-muted-foreground">{pagination?.total ? `${formatInt(pagination.total)} ${noun}` : ''}</p>
        {pagination && <Pagination page={pagination.page} totalPages={pagination.totalPages} onChange={setPage} />}
      </div>
    </section>
  )
}
