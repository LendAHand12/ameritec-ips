import { useAsync } from '@/hooks/useAsync'
import { getPublicStatus } from '@/services/auth.service'

/**
 * Whether an admin currently has share purchases open. `loading` is true until the server answers;
 * a failed request counts as open (the server still rejects purchases when they're closed).
 */
export function usePurchasesOpen() {
  const { data, loading } = useAsync(getPublicStatus, [])
  return { loading, open: data ? data.purchasesOpen : true }
}
