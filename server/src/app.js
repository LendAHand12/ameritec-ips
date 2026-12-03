import express from 'express'
import cors from 'cors'
import cookieParser from 'cookie-parser'
import morgan from 'morgan'
import helmet from 'helmet'
import env from './config/env.js'
import routes from './routes/index.js'
import faceRoutes from './face/routes.js'
import faceSessionRoutes from './face/session.js'
import { sealedSessionRoutes } from './face/sealed.js'
import { errorHandler, notFound } from './middlewares/errorHandler.js'

const app = express()

if (env.isProd) app.set('trust proxy', 1)

app.disable('x-powered-by')
// The API also serves private images / PDFs to the web app, which may be on another origin
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))
app.use(cors({ origin: env.clientUrl, credentials: true }))
app.use(cookieParser())
// No address, user agent or query string in the log: method, path, status, size and time
morgan.token('path', (req) => req.originalUrl.split('?')[0])
app.use(morgan(env.isProd ? ':method :path :status :res[content-length] - :response-time ms' : 'dev'))
// The face check's sealed routes parse their own bodies, so they come before the parsers below
app.use(faceRoutes)
app.use(faceSessionRoutes)
app.use(sealedSessionRoutes)
app.use(express.json({ limit: '1mb' }))

app.use('/api', routes)

app.use(notFound)
app.use(errorHandler)

export default app
