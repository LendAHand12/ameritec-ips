import fs from 'fs'
import path from 'path'
import https from 'https'
import app from './app.js'
import env from './config/env.js'
import { connectDB } from './config/db.js'
import mailer from './config/mailer.js'
import { migrateSettings } from './models/Setting.js'
import { migrateApprovals, migrateWallet } from './services/commission.service.js'
import { migrateLegacyFaces } from './face/legacy.js'
import { migrateIdentityReview } from './services/identity.service.js'
import { seedSupportArticles } from './models/SupportArticle.js'
import { startBep20Watcher } from './services/order.service.js'
import { sweepUnverifiedUploads } from './services/emailVerification.service.js'
import { initFace } from './face/routes.js'
import { startUnverifiedCleanup } from './services/accountCleanup.service.js'
import { encryptStoredTwoFactorSecrets } from './utils/secretBox.migrate.js'

/**
 * With SERVER_TLS_DIR (a folder with server.crt, server.key, callers.crt): mutual TLS 1.3, ML-KEM-768 only,
 * and only the callers its callers.crt trusts (the public proxy) get in. Without it, plain HTTP for
 * local development.
 */
function listen(onListening) {
  if (!env.serverTlsDir) return app.listen(env.port, () => onListening(`http://localhost:${env.port}`))
  const read = (name) => fs.readFileSync(path.join(env.serverTlsDir, name))
  return https
    .createServer(
      {
        key: read('server.key'),
        cert: read('server.crt'),
        ca: read('callers.crt'),
        requestCert: true,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.3',
        ecdhCurve: 'MLKEM768',
        ciphers: 'TLS_AES_256_GCM_SHA384',
      },
      app,
    )
    .listen(env.port, () => onListening(`https://localhost:${env.port} (mutual TLS 1.3, ML-KEM-768)`))
}

async function start() {
  try {
    await connectDB()
    await initFace()
    await migrateLegacyFaces()
    await migrateIdentityReview()
    await migrateSettings()
    await migrateWallet()
    await migrateApprovals()
    await seedSupportArticles()
    await encryptStoredTwoFactorSecrets()
    listen((where) => console.log(`Server running at ${where}`))
    startBep20Watcher()
    // Hourly: the ID photos of sign-ups that never confirmed their email
    setInterval(() => sweepUnverifiedUploads().catch((err) => console.error('Unverified upload sweep failed:', err.message)), 60 * 60 * 1000).unref()
    startUnverifiedCleanup()
    mailer
      .verify()
      .then(() => console.log(`SMTP ready (${env.smtp.user}@${env.smtp.host})`))
      .catch((err) => console.warn(`⚠️  SMTP not working — emails will fail: ${err.response ?? err.message}`))
  } catch (err) {
    console.error('Failed to start server:', err.message)
    process.exit(1)
  }
}

start()
