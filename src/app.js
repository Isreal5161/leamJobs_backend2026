import { randomUUID } from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { env } from './config/env.js';
import { checkDatabaseHealth } from './config/database.js';
import adminRouter from './routes/admin.routes.js';
import authRouter from './routes/auth.routes.js';
import employerRouter from './routes/employer.routes.js';
import publicJobsRouter from './routes/publicJobs.routes.js';
import publicRouter from './routes/public.routes.js';
import seekerRouter from './routes/seeker.routes.js';
import { flutterwaveWebhook, paystackContractReturn } from './controllers/contract.controller.js';
import { paystackWithdrawalWebhook } from './controllers/withdrawal.controller.js';
import { readAboutTeamImageController, readSiteContent } from './controllers/siteContent.controller.js';
import { authBodyIpLimiter } from './middleware/authRateLimit.middleware.js';
import { flutterwavePaymentReturn } from './controllers/flutterwaveReturn.controller.js';

const app = express();

app.set('trust proxy', env.TRUST_PROXY_HOPS);
app.use((req, res, next) => {
  req.id = randomUUID();
  res.set('X-Request-Id', req.id);
  next();
});

// Avoid imposing HTTPS on hosting subdomains that may not have valid certificates.
app.use(helmet({
  hsts: {
    maxAge: 31536000,
    includeSubDomains: false,
  },
}));

// CORS configuration
const normalizeOrigin = (configuredOrigin) => {
  try {
    return new URL(configuredOrigin).origin;
  } catch {
    return configuredOrigin;
  }
};

const corsOptions = {
  origin: [
    env.FRONTEND_URL,
    env.FRONTEND_URL_PROD,
    'https://leamjobs.com',
    'https://www.leamjobs.com',
    ...(env.NODE_ENV === 'development' || env.NODE_ENV === 'test' ? ['http://localhost:5173', 'http://localhost:4173'] : []),
  ].filter(Boolean).map(normalizeOrigin),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Refresh-Request', 'X-Refresh-Attempt'],
  exposedHeaders: ['Retry-After', 'RateLimit-Reset', 'X-Request-Id'],
};

app.use(cors(corsOptions));

// Apply request limits before parsing untrusted bodies.
const ipRateLimitExemptPrefixes = ['/api/auth'];
export const generalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  skip: (req) => ipRateLimitExemptPrefixes.some((prefix) => (
    req.path === prefix || req.path.startsWith(`${prefix}/`)
  )),
  handler: (req, res) => {
    const resetTime = req.rateLimit?.resetTime;
    const retryAfter = resetTime instanceof Date
      ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
      : 900;
    console.warn('API rate limit reached', {
      requestId: req.id,
      method: req.method,
      path: req.path,
    });
    res.set('Retry-After', String(retryAfter));
    return res.status(429).send('Too many requests from this IP, please try again later.');
  },
});
app.use(generalApiLimiter);

const flutterwaveReturnLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    console.warn('Flutterwave return rate limit reached', {
      requestId: req.id,
      method: req.method,
      path: req.path,
    });
    return res.status(429).json({
      success: false,
      message: 'Payment status is being checked too often. Please try again later.',
    });
  },
});

app.post('/api/payments/paystack/webhook', express.raw({ type: 'application/json', limit: '1mb' }), paystackWithdrawalWebhook);
app.post('/api/payments/paystack/withdrawal-webhook', express.raw({ type: 'application/json', limit: '1mb' }), paystackWithdrawalWebhook);

app.use('/api/auth', authBodyIpLimiter, express.json({ limit: '32kb' }), express.urlencoded({ limit: '32kb', extended: true }));

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.get('/api/payments/paystack/contract-return', paystackContractReturn);

// Health check route - basic application health
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Database health check route
app.get('/api/health/db', async (req, res) => {
  try {
    const dbHealth = await checkDatabaseHealth();
    
    if (dbHealth.success) {
      res.json(dbHealth);
    } else {
      res.status(503).json(dbHealth);
    }
  } catch (error) {
    console.error('Error checking database health:', error);
    res.status(503).json({
      success: false,
      database: 'disconnected',
      error: 'Unable to check database health',
    });
  }
});

app.use('/api/admin', adminRouter);
app.get('/api/content', readSiteContent);
app.get('/api/content/about/team-images/:imageId', readAboutTeamImageController);
app.use('/api/auth', authRouter);
app.use('/api/employer', employerRouter);
app.use('/api/jobs', publicJobsRouter);
app.use('/api/public', publicRouter);
app.use('/api/seeker', seekerRouter);
app.get('/api/payments/flutterwave/return', flutterwaveReturnLimiter, flutterwavePaymentReturn);
app.post('/api/payments/flutterwave/webhook', flutterwaveWebhook);

// API v1 routes (will be added as features are implemented)
app.use('/api/v1', (req, res) => {
  res.status(404).json({ message: "We couldn't find what you're looking for.", status: 404 });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ message: "We couldn't find what you're looking for.", status: 404 });
});

const technicalErrorPattern = /(prisma|sql|database|stack|internal server|econn|enotfound|socket|syntaxerror|typeerror|referenceerror| at \w+\s*\()/i;

const safeErrorMessage = (error, status) => {
  if (status === 401) {
    if (error?.name === 'AuthenticationError') return 'Invalid email or password.';
    return 'Your session has expired. Please sign in again.';
  }
  if (status === 403 && [
    'EMAIL_VERIFICATION_REQUIRED',
    'ROLE_MISMATCH',
    'EMPLOYER_NOT_VERIFIED',
    'SELF_ANONYMIZATION_FORBIDDEN',
    'ADMIN_ACCOUNT_PROTECTED',
    'ACCOUNT_ROLE_NOT_ALLOWED',
  ].includes(error?.publicCode)) {
    const message = String(error?.publicMessage ?? error?.message ?? '').trim();
    if (message && !technicalErrorPattern.test(message)) return message;
  }
  if (status === 403) return "You don't have permission to perform this action.";
  if (status === 408) return 'The request took too long to complete. Please try again.';

  const message = String(error?.publicMessage ?? error?.message ?? '').trim();
  if (error?.publicMessage) return message;
  if (technicalErrorPattern.test(message)) return status >= 500 ? 'Something went wrong on our side. Please try again shortly.' : 'Something went wrong. Please try again.';
  if (status === 404 && message) return message;
  if (status === 404) return "We couldn't find what you're looking for.";
  if (status >= 500) return 'Something went wrong on our side. Please try again shortly.';
  return message || 'Something went wrong. Please try again.';
};

const redactOAuthDiagnostic = (value) => String(value ?? '')
  .replace(/\b(authorization|cookie|set-cookie)(\s*[:=]\s*)[^\r\n]*/gi, '$1$2[REDACTED]')
  .replace(
    /(["']?\b(?:code_verifier|client_secret|access_token|id_token|refresh_token|code|state|nonce)\b["']?)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s&;,)]+)/gi,
    '$1$2[REDACTED]',
  )
  .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');

// Global error handler
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  const message = safeErrorMessage(err, status);
  const errorCode = typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code)
    ? err.code
    : undefined;
  if (req.method === 'GET' && req.path === '/api/auth/google/callback') {
    console.error('Google OAuth callback diagnostic', {
      errorName: typeof err.name === 'string' ? err.name : 'Error',
      errorMessage: redactOAuthDiagnostic(err.message),
      ...(err.code !== undefined ? { errorCode: String(err.code) } : {}),
      errorStack: redactOAuthDiagnostic(err.stack),
    });
  }
  console.error('Request failed', {
    method: req.method,
    path: req.path,
    status,
    errorName: typeof err.name === 'string' ? err.name : 'Error',
    ...(errorCode ? { errorCode } : {}),
  });

  res.status(status).json({
    ...(err.publicCode
      ? { success: false, error: { code: err.publicCode, message, ...(err.publicDetails ? { details: err.publicDetails } : {}) } }
      : { message, status }),
  });
});


export default app;
