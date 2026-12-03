import crypto, { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';

export const AUTH_REFRESH_COOKIE_NAME = 'leamjobs_refresh';
export const AUTH_REFRESH_COOKIE_PATH = '/api/auth/refresh';
export const authRefreshCookiePath = (sessionId) => `${AUTH_REFRESH_COOKIE_PATH}/${encodeURIComponent(sessionId)}`;
export const AUTH_ACCESS_TOKEN_TTL = '15m';
export const AUTH_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const hashRefreshToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

const deriveRotatedRefreshToken = (sessionId, currentToken) => {
  const proof = crypto
    .createHmac('sha256', env.JWT_SECRET)
    .update(`leamjobs-refresh-rotation:v1:${sessionId}:${currentToken}`)
    .digest('base64url');
  return `${sessionId}.${proof}`;
};

const signAccessToken = (user, sessionId) => jwt.sign(
  { sub: user.id, role: user.role, sid: sessionId },
  env.JWT_SECRET,
  {
    algorithm: 'HS256',
    expiresIn: AUTH_ACCESS_TOKEN_TTL,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
  },
);

export const createAuthenticatedSession = async (user, database = prisma) => {
  const sessionId = randomUUID();
  const token = signAccessToken(user, sessionId);
  const refreshToken = `${sessionId}.${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + AUTH_SESSION_TTL_MS);

  await database.authSession.create({
    data: {
      id: sessionId,
      userId: user.id,
      expiresAt,
      refreshTokenHash: hashRefreshToken(refreshToken),
      refreshTokenExpiresAt: expiresAt,
      refreshTokens: { create: { tokenHash: hashRefreshToken(refreshToken) } },
    },
  });

  return {
    token,
    refreshToken,
    expiresAt,
    refreshTokenExpiresAt: expiresAt,
  };
};

const sessionUserSelect = {
  id: true,
  role: true,
  isActive: true,
  isVerified: true,
  adminAccount: { select: { tier: true, suspendedAt: true } },
};

const sessionCanRefresh = (session, now) => session
  && !session.revokedAt
  && session.expiresAt > now
  && session.refreshTokenExpiresAt > now
  && session.user?.isActive
  && session.user?.isVerified !== false
  && (session.user.role !== 'ADMIN'
    || (['SUPER_ADMIN', 'STAFF_ADMIN'].includes(session.user.adminAccount?.tier)
      && session.user.adminAccount?.suspendedAt == null));

const accessResult = (session, refreshToken) => ({
  token: signAccessToken(session.user, session.id),
  refreshToken,
  expiresAt: session.refreshTokenExpiresAt,
  refreshTokenExpiresAt: session.refreshTokenExpiresAt,
});

const sessionSelect = {
  id: true,
  userId: true,
  expiresAt: true,
  revokedAt: true,
  refreshTokenHash: true,
  refreshTokenExpiresAt: true,
  user: { select: sessionUserSelect },
};

const findConsumedTokenSession = async (tokenHash, database) => database.authRefreshToken.findUnique({
  where: { tokenHash },
  select: { consumedAt: true, rotationId: true, session: { select: sessionSelect } },
});

export const refreshAuthenticatedSession = async (rawRefreshToken, expectedSessionId, rotationId, database = prisma) => {
  if (typeof rawRefreshToken !== 'string'
    || !/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/i.test(rawRefreshToken)
    || typeof expectedSessionId !== 'string'
    || rawRefreshToken.split('.')[0].toLowerCase() !== expectedSessionId.toLowerCase()
    || typeof rotationId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rotationId)) {
    return null;
  }

  const now = new Date();
  const presentedHash = hashRefreshToken(rawRefreshToken);
  const session = await database.authSession.findUnique({
    where: { refreshTokenHash: presentedHash },
    select: {
      id: true,
      userId: true,
      expiresAt: true,
      revokedAt: true,
      refreshTokenHash: true,
      refreshTokenExpiresAt: true,
      user: { select: sessionUserSelect },
    },
  });

  if (!session) {
    const consumed = await findConsumedTokenSession(presentedHash, database);
    if (!consumed || !consumed.consumedAt || !sessionCanRefresh(consumed.session, now)) return null;

    const previousSession = consumed.session;
    if (consumed.rotationId && consumed.rotationId !== rotationId) {
      await database.authSession.updateMany({
        where: { id: previousSession.id, userId: previousSession.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      return { reuseDetected: true };
    }

    if (consumed.rotationId === rotationId
      && hashRefreshToken(deriveRotatedRefreshToken(previousSession.id, rawRefreshToken)) === previousSession.refreshTokenHash) {
      return accessResult(previousSession, deriveRotatedRefreshToken(previousSession.id, rawRefreshToken));
    }

    return { stale: true };
  }

  if (!sessionCanRefresh(session, now)) return null;

  const nextRefreshToken = deriveRotatedRefreshToken(session.id, rawRefreshToken);
  const nextHash = hashRefreshToken(nextRefreshToken);
  const rotate = async (transaction) => {
    const rotated = await transaction.authSession.updateMany({
      where: {
        id: session.id,
        userId: session.userId,
        refreshTokenHash: presentedHash,
        revokedAt: null,
        expiresAt: { gt: now },
        refreshTokenExpiresAt: { gt: now },
      },
      data: {
        refreshTokenHash: nextHash,
      },
    });

    if (rotated.count !== 1) return false;

    const consumed = await transaction.authRefreshToken.updateMany({
      where: { sessionId: session.id, tokenHash: presentedHash, consumedAt: null },
      data: { consumedAt: now, rotationId },
    });
    if (consumed.count !== 1) throw new Error('The active refresh credential is missing from session history.');
    await transaction.authRefreshToken.create({
      data: { sessionId: session.id, tokenHash: nextHash },
    });
    return true;
  };
  const rotated = database.$transaction
    ? await database.$transaction(rotate)
    : await rotate(database);

  if (!rotated) {
    const consumed = await findConsumedTokenSession(presentedHash, database);
    if (consumed?.consumedAt
      && consumed.rotationId === rotationId
      && sessionCanRefresh(consumed.session, new Date())
      && consumed.session.refreshTokenHash === nextHash) {
      return accessResult(consumed.session, nextRefreshToken);
    }

    return consumed?.consumedAt ? { stale: true } : null;
  }

  return accessResult(session, nextRefreshToken);
};

export const ensureRefreshCredential = async (sessionId, userId, database = prisma) => {
  const now = new Date();
  const session = await database.authSession.findFirst({
    where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: now } },
    select: { id: true, refreshTokenHash: true, refreshTokenExpiresAt: true },
  });

  if (!session || session.refreshTokenHash) return null;

  const refreshToken = `${sessionId}.${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + AUTH_SESSION_TTL_MS);
  const initialize = async (transaction) => {
    const initialized = await transaction.authSession.updateMany({
      where: {
        id: session.id,
        userId,
        revokedAt: null,
        refreshTokenHash: null,
        expiresAt: { gt: now },
      },
      data: {
        refreshTokenHash: hashRefreshToken(refreshToken),
        refreshTokenExpiresAt: expiresAt,
        expiresAt,
      },
    });

    if (initialized.count !== 1) return false;
    await transaction.authRefreshToken.create({
      data: { sessionId: session.id, tokenHash: hashRefreshToken(refreshToken) },
    });
    return true;
  };
  const initialized = database.$transaction
    ? await database.$transaction(initialize)
    : await initialize(database);

  if (!initialized) return null;
  return { refreshToken, expiresAt };
};
