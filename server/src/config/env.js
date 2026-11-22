import 'dotenv/config'

const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT ?? 5000),
  clientUrl: process.env.CLIENT_URL ?? 'http://localhost:5173',
  appName: process.env.APP_NAME ?? 'Ameritec IPS',
  mongodbUri: process.env.MONGODB_URI,
  jwt: {
    secret: process.env.JWT_SECRET,
    expiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
  },
  adminJwtExpiresIn: process.env.ADMIN_JWT_EXPIRES_IN ?? '8h',
  // Only these IPs can sign in to the admin portal; empty = no restriction
  adminIpWhitelist: (process.env.ADMIN_IP_WHITELIST ?? '')
    .split(',')
    .map((ip) => ip.trim().replace(/^::ffff:/i, ''))
    .filter(Boolean),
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
    // After the payout wallet is changed, withdrawals stay blocked this long (hours) so a hijacked session can't drain it at once
    walletCooldownHours: Number(process.env.WITHDRAWAL_WALLET_COOLDOWN_HOURS ?? 48),
  },
  // Largest balance adjustment a non-super admin may make in one go (USDT)
  adminAdjustLimitUsdt: Number(process.env.ADMIN_ADJUST_LIMIT_USDT ?? 1000),
  // Unverified sign-ups (and their ID photos) are deleted after this many days
  unverifiedAccountDays: Number(process.env.UNVERIFIED_ACCOUNT_DAYS ?? 3),
  // Key for encrypting 2FA secrets in the database (any long random string). Falls back to a key derived from JWT_SECRET.
  dataKey: process.env.DATA_ENCRYPTION_KEY,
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
    maxSizeMB: Number(process.env.KYC_MAX_SIZE_MB ?? 5),
  },
}

if (!env.jwt.secret) throw new Error('JWT_SECRET is not set')
if (env.jwt.secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters')

// Refuse to run a misconfigured production: these settings silently weaken security
if (env.isProd) {
  const problems = []
  if (!env.clientUrl.startsWith('https://')) problems.push('CLIENT_URL must be an https:// URL')
  if (!env.adminIpWhitelist.length) problems.push('ADMIN_IP_WHITELIST must list the IPs allowed to sign in to the admin portal')
  if (problems.length) throw new Error('Unsafe production configuration: ' + problems.join('; '))
} else if (process.env.NODE_ENV !== 'development') {
  console.warn('⚠️  NODE_ENV is not "production": cookies are not Secure and the admin IP whitelist is relaxed. Set NODE_ENV=production when deploying.')
}

export default env
