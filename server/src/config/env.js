import 'dotenv/config'

const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT ?? 5000),
  // The pki service's folder for this server (server.crt, server.key, callers.crt): mutual TLS. Unset: plain HTTP
  serverTlsDir: process.env.SERVER_TLS_DIR,
  clientUrl: process.env.CLIENT_URL ?? 'http://localhost:5173',
  appName: process.env.APP_NAME ?? 'Ameritec IPS',
  mongodbUri: process.env.MONGODB_URI,
  jwt: {
    secret: process.env.JWT_SECRET,
    expiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
  },
  adminJwtExpiresIn: process.env.ADMIN_JWT_EXPIRES_IN ?? '8h',
  smtp: {
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT ?? 465),
    secure: process.env.SMTP_SECURE !== 'false',
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  mail: {
    from: process.env.MAIL_FROM,
  },
  withdrawal: {
    // Smallest commission payout a user can request
    minUsdt: Number(process.env.MIN_WITHDRAWAL_USDT ?? 10),
  },
  // The face check (face/), as facetec's gateway: keys made on first start, the face engine, limits
  face: {
    keyDir: process.env.FACE_KEY_DIR ?? 'storage/keys',
    // The pki service's certificates for this server: ca.crt, client.crt, client.key
    tlsDir: process.env.FACE_TLS_DIR ?? 'storage/tls',
    engineUrl: process.env.FACE_ENGINE_URL?.replace(/\/+$/, ''),
    // The name the engine's certificate must carry, when FACE_ENGINE_URL reaches it by another one
    // (npm run dev: https://localhost:9000, the certificate names face-engine)
    engineTlsName: process.env.FACE_ENGINE_TLS_NAME || undefined,
    // Only the test stack sets it: the face engine stand-in (facetec-stub) is refused otherwise
    allowStub: process.env.ALLOW_FACE_STUB === '1',
    passKey: process.env.FACE_PASS_KEY,
    matchThreshold: Number(process.env.MATCH_THRESHOLD ?? 0.55),
    nonceTtlSeconds: Number(process.env.NONCE_TTL_SECONDS ?? 120),
    maxPayloadBytes: Number(process.env.MAX_PAYLOAD_BYTES ?? 524288),
    maxInFlight: Number(process.env.MAX_IN_FLIGHT ?? 24),
    templateTtlDays: Number(process.env.TEMPLATE_TTL_DAYS ?? 90),
  },
  // Requests per address per 15 minutes: sign-up and sign-in calls, and the calls that take a code
  rateLimit: {
    auth: Number(process.env.AUTH_RATE_LIMIT ?? 30),
    otp: Number(process.env.OTP_RATE_LIMIT ?? 10),
    sealed: Number(process.env.SEALED_RATE_LIMIT ?? 300),
  },
  // Admin alerts (new payments to verify). Leave empty to disable.
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN,
    chatId: process.env.TELEGRAM_CHAT_ID,
  },
  upload: {
    dir: process.env.UPLOAD_DIR ?? 'uploads',
    maxSizeMB: Number(process.env.UPLOAD_MAX_SIZE_MB ?? 10),
  },
  bsc: {
    rpcUrl: process.env.BSC_RPC_URL ?? 'https://bsc-dataseed.binance.org',
    // Binance-Peg USDT (BEP20) on BNB Smart Chain mainnet
    usdtContract: process.env.BSC_USDT_CONTRACT ?? '0x55d398326f99059fF775485246999027B3197955',
    minConfirmations: Number(process.env.BSC_MIN_CONFIRMATIONS ?? 5),
  },
  certificates: {
    dir: process.env.CERTIFICATE_DIR ?? 'storage/certificates',
  },
  settingsDir: process.env.SETTINGS_FILE_DIR ?? 'storage/settings',
  supportDir: process.env.SUPPORT_FILE_DIR ?? 'storage/support',
  kyc: {
    dir: process.env.KYC_DIR ?? 'storage/kyc',
    maxSizeMB: Number(process.env.KYC_MAX_SIZE_MB ?? 10),
  },
}

if (!env.jwt.secret) throw new Error('JWT_SECRET is not set')
if (!/^[0-9a-f]{64}$/i.test(env.face.passKey ?? '')) throw new Error('FACE_PASS_KEY must be 32 bytes as 64 hex characters')

export default env
