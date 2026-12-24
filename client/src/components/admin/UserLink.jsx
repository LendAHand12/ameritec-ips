import { Link } from 'react-router-dom'
import { useAdminAuth } from '@/hooks/useAdminAuth'
import { cn } from '@/lib/utils'

/** Path of a user's profile in the admin portal (their own page: details, transactions, commissions, withdrawals). */
const userProfilePath = (id) => `/admin/users/${id}`

/**
 * A user's name that opens their profile. Plain text when the admin can't view users or there is no id
 * (e.g. a deleted user), so it can replace any name without a permission check at the call site.
 */
export default function UserLink({ user, id, className, children }) {
  const { can } = useAdminAuth()
  const userId = id ?? user?.id ?? user?._id
  const label = children ?? user?.fullName
  if (!userId || !can('users:view')) return <span className={className}>{label}</span>
  return (
    <Link to={userProfilePath(userId)} className={cn('hover:text-primary hover:underline', className)}>
      {label}
    </Link>
  )
}
