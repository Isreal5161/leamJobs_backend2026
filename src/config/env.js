/**
 * Environment configuration
 * Validates and exports all environment variables
 */

const requiredEnvVars = [
  'NODE_ENV',
  'DATABASE_URL',
  'JWT_SECRET',
  'JWT_ISSUER',
  'JWT_AUDIENCE',
  'TERMS_DOCUMENT_VERSION',
  'PRIVACY_DOCUMENT_VERSION',
];

export const parseEnabledFlag = (value) => value === 'true';

const parseTrustProxyHops = (value) => {
  if (value === undefined || value === '') return 0;
  if (!/^\d+$/.test(value)) {
    throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.');
  }
  const hops = Number(value);
  if (!Number.isSafeInteger(hops) || hops > 5) {
    throw new Error('TRUST_PROXY_HOPS must be between 0 and 5.');
  }
  return hops;
};

// Check for missing required variables
const missing = requiredEnvVars.filter((varName) => !process.env[varName]);

if (missing.length > 0) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
  console.warn(`⚠ Missing environment variables: ${missing.join(', ')}`);
}

export const env = {
  // Application
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: parseInt(process.env.PORT || '5000', 10),
  HOST: process.env.HOST || 'localhost',
  TRUST_PROXY_HOPS: parseTrustProxyHops(process.env.TRUST_PROXY_HOPS),

  // Database
  DATABASE_URL: process.env.DATABASE_URL || '',

  // JWT
  JWT_SECRET: process.env.JWT_SECRET,
  JWT_ISSUER: process.env.JWT_ISSUER || 'leamjobs-development',
  JWT_AUDIENCE: process.env.JWT_AUDIENCE || 'leamjobs-api',

  // Payout accounts (seeker payout details are encrypted at rest with this key; required before
  // payout account create/update will succeed - not added to requiredEnvVars to avoid blocking
  // startup for unrelated deployments until this feature is rolled out)
  PAYOUT_ENCRYPTION_KEY: process.env.PAYOUT_ENCRYPTION_KEY || '',
  JOB_UPDATES_EMAIL_ENCRYPTION_KEY: process.env.JOB_UPDATES_EMAIL_ENCRYPTION_KEY || '',

  // Nigerian USD domiciliary transfers require remitter details registered with Flutterwave.
  // These must be copied from approved merchant/KYC records, never inferred from a user profile.
  FLUTTERWAVE_DOM_REMITTER_NAME: process.env.FLUTTERWAVE_DOM_REMITTER_NAME || '',
  FLUTTERWAVE_DOM_REMITTER_ADDRESS: process.env.FLUTTERWAVE_DOM_REMITTER_ADDRESS || '',
  FLUTTERWAVE_DOM_REMITTER_CITY: process.env.FLUTTERWAVE_DOM_REMITTER_CITY || '',
  FLUTTERWAVE_DOM_REMITTER_COUNTRY: process.env.FLUTTERWAVE_DOM_REMITTER_COUNTRY || '',
  FLUTTERWAVE_DOM_REMITTER_ID_NUMBER: process.env.FLUTTERWAVE_DOM_REMITTER_ID_NUMBER || '',
  FLUTTERWAVE_DOM_REMITTER_ID_TYPE: process.env.FLUTTERWAVE_DOM_REMITTER_ID_TYPE || '',
  FLUTTERWAVE_DOM_REMITTER_ID_EXPIRY: process.env.FLUTTERWAVE_DOM_REMITTER_ID_EXPIRY || '',
  FLUTTERWAVE_DOM_REMITTER_MOBILE_NUMBER: process.env.FLUTTERWAVE_DOM_REMITTER_MOBILE_NUMBER || '',
  FLUTTERWAVE_DOM_REMITTER_EMAIL: process.env.FLUTTERWAVE_DOM_REMITTER_EMAIL || '',
  FLUTTERWAVE_DOM_REMITTER_OCCUPATION: process.env.FLUTTERWAVE_DOM_REMITTER_OCCUPATION || '',
  FLUTTERWAVE_DOM_REMITTER_BENEFICIARY_RELATIONSHIP: process.env.FLUTTERWAVE_DOM_REMITTER_BENEFICIARY_RELATIONSHIP || '',

  // Email
  EMAIL_ENABLED: process.env.EMAIL_ENABLED === 'true',
  EMAIL_HOST: process.env.EMAIL_HOST || process.env.SMTP_HOST || '',
  EMAIL_PORT: parseInt(process.env.EMAIL_PORT || process.env.SMTP_PORT || '465', 10),
  EMAIL_SECURE: process.env.EMAIL_SECURE !== 'false',
  EMAIL_USER: process.env.EMAIL_USER || process.env.SMTP_USER || '',
  EMAIL_PASSWORD: process.env.EMAIL_PASSWORD || process.env.SMTP_PASSWORD || '',
  EMAIL_FROM: process.env.EMAIL_FROM || 'noreply@leamjobs.com',
  EMAIL_FROM_NAME: process.env.EMAIL_FROM_NAME || 'LeamJobs',
  EMAIL_REPLY_TO: process.env.EMAIL_REPLY_TO || '',

  // Frontend URLs
  FRONTEND_URL: process.env.FRONTEND_URL || '',
  FRONTEND_URL_PROD: process.env.FRONTEND_URL_PROD || '',

  // Current legal document versions are server-controlled; client submissions must match.
  TERMS_DOCUMENT_VERSION: process.env.TERMS_DOCUMENT_VERSION || '1.0-draft',
  PRIVACY_DOCUMENT_VERSION: process.env.PRIVACY_DOCUMENT_VERSION || '1.0-draft',
  PASSWORD_RESET_EXPIRE_MINUTES: parseInt(process.env.PASSWORD_RESET_EXPIRE_MINUTES || '30', 10),

  // Google OAuth
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || '',
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || '',
  GOOGLE_REDIRECT_URI: process.env.GOOGLE_REDIRECT_URI || '',
  GOOGLE_ISSUER: process.env.GOOGLE_ISSUER || 'https://accounts.google.com',

  // Flutterwave contract funding (kept server-side; never expose these to clients)
  FLUTTERWAVE_SECRET_KEY: process.env.FLW_SECRET_KEY || process.env.FLUTTERWAVE_SECRET_KEY || '',
  FLUTTERWAVE_SECRET_HASH: process.env.FLW_SECRET_HASH || process.env.FLUTTERWAVE_SECRET_HASH || '',
  FLUTTERWAVE_BASE_URL: process.env.FLUTTERWAVE_BASE_URL || 'https://api.flutterwave.com/v3',
  FLUTTERWAVE_REDIRECT_URL: process.env.FLUTTERWAVE_REDIRECT_URL || '',
  FLUTTERWAVE_RETURN_URL: process.env.FLUTTERWAVE_RETURN_URL || '',

  // Legacy Paystack transfer support for withdrawals created before the Flutterwave switch.
  PAYSTACK_SECRET_KEY: process.env.PAYSTACK_SECRET_KEY || '',
  PAYSTACK_BASE_URL: process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co',
  PAYSTACK_COLLECTION_ENABLED: process.env.PAYSTACK_COLLECTION_ENABLED === 'true',
  PAYSTACK_CONTRACT_CALLBACK_URL: process.env.PAYSTACK_CONTRACT_CALLBACK_URL || '',

  // Freelance payment operations are opt-in; only the exact string "true" enables a flag.
  LEAMJOBS_FREELANCE_PAYMENTS_ENABLED: parseEnabledFlag(process.env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED),
  LEAMJOBS_FREELANCE_CONTRACT_FUNDING_ENABLED: parseEnabledFlag(process.env.LEAMJOBS_FREELANCE_CONTRACT_FUNDING_ENABLED),
  LEAMJOBS_FREELANCE_ESCROW_RELEASE_ENABLED: parseEnabledFlag(process.env.LEAMJOBS_FREELANCE_ESCROW_RELEASE_ENABLED),
  LEAMJOBS_FREELANCE_WITHDRAWALS_ENABLED: parseEnabledFlag(process.env.LEAMJOBS_FREELANCE_WITHDRAWALS_ENABLED),
  LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED: parseEnabledFlag(process.env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED),
};

// Validate environment
if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'production' && env.NODE_ENV !== 'test') {
  throw new Error(`Invalid NODE_ENV: ${env.NODE_ENV}`);
}

if (env.NODE_ENV === 'production') {
  if (Buffer.byteLength(env.JWT_SECRET || '', 'utf8') < 32) {
    throw new Error('JWT_SECRET must be at least 32 bytes in production.');
  }

  if (!env.FRONTEND_URL) {
    throw new Error('FRONTEND_URL is required in production for account verification and recovery links.');
  }

  for (const [name, configuredUrl] of [
    ['FRONTEND_URL', env.FRONTEND_URL],
    ['FRONTEND_URL_PROD', env.FRONTEND_URL_PROD],
  ]) {
    if (!configuredUrl) continue;

    let frontendUrl;
    try {
      frontendUrl = new URL(configuredUrl);
    } catch {
      throw new Error(`${name} must be a valid HTTPS origin in production.`);
    }
    if (frontendUrl.protocol !== 'https:' || frontendUrl.origin !== configuredUrl.replace(/\/$/, '')) {
      throw new Error(`${name} must be a valid HTTPS origin in production.`);
    }
  }

  const googleOAuthConfigured = Boolean(
    process.env.GOOGLE_CLIENT_ID
    || process.env.GOOGLE_CLIENT_SECRET
    || process.env.GOOGLE_REDIRECT_URI,
  );
  if (googleOAuthConfigured) {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REDIRECT_URI) {
      throw new Error('Google OAuth production configuration must include its client ID, secret, and redirect URI.');
    }
    let googleRedirectUrl;
    try {
      googleRedirectUrl = new URL(env.GOOGLE_REDIRECT_URI);
    } catch {
      throw new Error('GOOGLE_REDIRECT_URI must be a valid HTTPS URL in production.');
    }
    if (googleRedirectUrl.protocol !== 'https:') {
      throw new Error('GOOGLE_REDIRECT_URI must use HTTPS in production.');
    }
  }
}
