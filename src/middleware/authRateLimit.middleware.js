import crypto from 'node:crypto';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';

const WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MESSAGE = 'Too many authentication attempts. Please try again later.';

// Count successes and failures; pair identity buckets with IP buckets to deter account targeting
// without allowing one source IP to lock an account for every other user.
const getIdentity = (req) => {
  const email = req.body?.email ?? req.query?.email;
  if (typeof email === 'string' && email.trim()) {
    return email.trim().toLowerCase();
  }

  const token = req.body?.token;
  if (typeof token === 'string' && token) {
    return token;
  }

  const pendingId = req.body?.pendingId ?? req.query?.pendingId;
  if (typeof pendingId === 'string' && pendingId.trim()) {
    return pendingId.trim();
  }

  if (typeof req.params?.sessionId === 'string' && req.params.sessionId) {
    return req.params.sessionId;
  }

  if (req.path.startsWith('/refresh/')) {
    const cookie = req.headers.cookie?.split(';').map((value) => value.trim())
      .find((value) => value.startsWith('leamjobs_refresh='));
    if (cookie) return cookie.slice('leamjobs_refresh='.length).split('.')[0];
  }

  return '';
};

const createLimiter = ({ max, keyGenerator, skipSuccessfulRequests = false }) => rateLimit({
  windowMs: WINDOW_MS,
  max,
  keyGenerator,
  skipSuccessfulRequests,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    const resetTime = req.rateLimit?.resetTime;
    const retryAfter = resetTime instanceof Date
      ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
      : Math.ceil(WINDOW_MS / 1000);

    console.warn('Authentication rate limit reached', {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl?.split('?')[0] ?? req.path,
    });
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({
      success: false,
      error: {
        code: 'AUTH_RATE_LIMITED',
        message: RATE_LIMIT_MESSAGE,
      },
    });
  },
});

const ipLimiter = (max) => createLimiter({ max });

export const authBodyIpLimiter = ipLimiter(100);

const accountAndIpLimiter = (max, options = {}) => createLimiter({
  max,
  ...options,
  keyGenerator: (req) => {
    const identity = getIdentity(req);
    const identityHash = identity
      ? crypto.createHash('sha256').update(identity).digest('hex')
      : 'missing-identity';
    return `${ipKeyGenerator(req.ip)}:${identityHash}`;
  },
});

const pair = (ipMax, accountAndIpMax, options) => [
  createLimiter({ max: ipMax, ...options }),
  accountAndIpLimiter(accountAndIpMax, options),
];

const makeJsonRateLimitHandler = (code, message) => (req, res) => {
  const resetTime = req.rateLimit?.resetTime;
  const retryAfter = resetTime instanceof Date
    ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
    : Math.ceil(WINDOW_MS / 1000);
  console.warn('Protected API rate limit reached', {
    requestId: req.id,
    method: req.method,
    path: req.originalUrl?.split('?')[0] ?? req.path,
  });
  res.set('Retry-After', String(retryAfter));
  return res.status(429).json({ success: false, error: { code, message } });
};

export const unauthenticatedProtectedApiLimiter = rateLimit({
  windowMs: WINDOW_MS,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  handler: makeJsonRateLimitHandler('RATE_LIMITED', 'Too many requests. Please try again later.'),
});

export const authenticatedApiLimiter = rateLimit({
  windowMs: WINDOW_MS,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `user:${req.user.sub}`,
  handler: makeJsonRateLimitHandler('RATE_LIMITED', 'Too many requests. Please try again later.'),
});

export const authRateLimiters = {
  register: pair(20, 5),
  login: pair(30, 8, { skipSuccessfulRequests: true }),
  forgotPassword: pair(20, 3),
  resetPassword: pair(30, 6),
  verifyEmail: pair(30, 8),
  resendEmailVerification: pair(20, 3),
  adminInvitationAccept: pair(30, 8),
  googleStart: ipLimiter(30),
  googleCallback: ipLimiter(30),
  googleComplete: pair(20, 5),
  refresh: pair(60, 12),
};
