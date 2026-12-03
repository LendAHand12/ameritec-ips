import { useLocation } from 'react-router-dom'
import { ScanFaceIcon } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'

/**
 * Withdrawing commission needs a face check from the last 10 minutes: on the face page, which comes
 * back to this page. The server tells whether it is recent enough (FACE_CHECK_REQUIRED).
 */
export default function FaceCheck({ error, disabled }) {
  const { pathname } = useLocation()
  return (
    <div className="space-y-2">
      <p className="text-caption font-semibold">Confirm with your face</p>
      <p className="text-caption text-muted-foreground">
        A face check from the last 10 minutes confirms this. If you haven’t done one, check your face, then try again here.
      </p>
      <a href={`/app?check=1&next=${encodeURIComponent(pathname)}`} className={buttonVariants({ variant: 'outline', className: 'w-full' })} aria-disabled={disabled}>
        <ScanFaceIcon />
        Check my face
      </a>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  )
}
