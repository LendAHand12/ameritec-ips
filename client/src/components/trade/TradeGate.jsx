import { Navigate } from 'react-router-dom'
import { Spinner } from '@/components/ui/spinner'
import { usePurchasesOpen } from '@/hooks/usePurchasesOpen'

/** Shows the Trade page only while purchases are open; otherwise sends the user to the dashboard. */
export default function TradeGate({ children }) {
  const { loading, open } = usePurchasesOpen()
  if (loading) {
    return (
      <div className="flex justify-center py-20">
        <Spinner className="size-6 text-muted-foreground" />
      </div>
    )
  }
  return open ? children : <Navigate to="/dashboard" replace />
}
