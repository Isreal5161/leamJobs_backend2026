import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { prisma } from '../config/database.js';
import { authenticatedApiLimiter, unauthenticatedProtectedApiLimiter } from './authRateLimit.middleware.js';

const validRoles = new Set(['SEEKER', 'EMPLOYER', 'ADMIN']);

export const authenticate = async (req, res, next) => {
  const authorization = req.headers.authorization;

  const rejectAuthentication = (reason) => {
    console.warn('Authentication rejected', {
      requestId: req.id ?? req.headers['x-request-id'] ?? null,
      method: req.method,
      path: req.path,
      reason,
    });
    return unauthenticatedProtectedApiLimiter(req, res, () => (
      res.status(401).json({ message: 'Invalid authentication token' })
    ));
  };

  if (!authorization || !/^Bearer\s+\S+$/.test(authorization)) {
    return rejectAuthentication('missing_or_malformed_token');
  }

  const token = authorization.replace(/^Bearer\s+/, '');
  let claims;

  try {
    claims = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    });

    if (
      typeof claims !== 'object' ||
      typeof claims.sub !== 'string' ||
      claims.sub.trim() === '' ||
      typeof claims.role !== 'string' ||
      !validRoles.has(claims.role)
    ) {
      return rejectAuthentication('invalid_token_claims');
    }

  } catch {
    return rejectAuthentication('token_verification_failed');
  }

  try {
    if (typeof claims.sid !== 'string' || claims.sid.trim() === '') {
      return rejectAuthentication('missing_session_id');
    }

    const session = await prisma.authSession.findFirst({
      where: { id: claims.sid, userId: claims.sub },
      select: {
        userId: true,
        expiresAt: true,
        revokedAt: true,
        user: {
          select: {
            isActive: true,
            isVerified: true,
            role: true,
            adminAccount: { select: { tier: true, suspendedAt: true } },
          },
        },
      },
    });

    if (!session
      || session.userId !== claims.sub
      || session.revokedAt
      || session.expiresAt <= new Date()
      || !session.user?.isActive
      || session.user?.isVerified === false
      || session.user.role !== claims.role
      || (session.user.role === 'ADMIN' && session.user.adminAccount?.suspendedAt != null)) {
      return rejectAuthentication('session_invalid');
    }

    req.user = claims;
    if (req.originalUrl?.split('?')[0] === '/api/auth/logout') return next();
    return authenticatedApiLimiter(req, res, next);
  } catch (error) {
    return next(error);
  }
};