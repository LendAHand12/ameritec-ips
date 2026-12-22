import { Router } from 'express'
import * as trade from '../controllers/trade.controller.js'
import { protect } from '../middlewares/auth.js'
import { requirePurchasesOpen } from '../middlewares/access.js'
import { validate } from '../middlewares/validate.js'
import { authLimiter } from '../middlewares/rateLimit.js'
import { sealed } from '../face/sealed.js'
import { createOrderSchema, listOrdersQuerySchema, setPayerSchema, submitPaymentSchema } from '../validators/trade.validator.js'

const router = Router()

router.use(protect)

router.get('/config', trade.getTradeConfig)
router.get('/portfolio', trade.getPortfolio)
router.get('/zelle-qr', trade.getZelleQr)
router.get('/orders', validate(listOrdersQuerySchema, 'query'), trade.listMyOrders)
router.post('/orders', requirePurchasesOpen, authLimiter, sealed(), validate(createOrderSchema), trade.createOrder)
router.get('/orders/:id', trade.getMyOrder)
router.post('/orders/:id/start-payment', requirePurchasesOpen, authLimiter, sealed(), trade.startPayment)
router.post('/orders/:id/payer', authLimiter, sealed(), validate(setPayerSchema), trade.setPayer)
router.post('/orders/:id/pay', authLimiter, sealed(), validate(submitPaymentSchema), trade.submitPayment)
router.post('/orders/:id/refresh', trade.refreshPayment)
router.post('/orders/:id/cancel', sealed(), trade.cancelOrder)
router.get('/orders/:id/certificate', trade.downloadCertificate)

export default router
