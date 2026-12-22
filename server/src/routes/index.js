import { Router } from 'express'
import authRoutes from './auth.routes.js'
import adminRoutes from './admin.routes.js'
import tradeRoutes from './trade.routes.js'
import referralRoutes from './referral.routes.js'
import supportRoutes from './support.routes.js'
import accountRoutes from './account.routes.js'
import notificationRoutes from './notification.routes.js'
import { getSettings } from '../models/Setting.js'

const router = Router()

router.get('/health', (req, res) => res.json({ status: 'ok' }))
// What the public pages need to know before showing a form (is sign-up open?)
router.get('/public/status', async (req, res) => {
  const { access } = await getSettings()
  res.json({ registrationOpen: access.registrationOpen, purchasesOpen: access.purchasesOpen })
})
router.use('/auth', authRoutes)
router.use('/admin', adminRoutes)
router.use('/trade', tradeRoutes)
router.use('/referrals', referralRoutes)
router.use('/support', supportRoutes)
router.use('/account', accountRoutes)
router.use('/notifications', notificationRoutes)

export default router
