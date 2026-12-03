import crypto from 'node:crypto';
import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-refresh-session-secret';
process.env.JWT_ISSUER = 'test-issuer';
process.env.JWT_AUDIENCE = 'test-audience';

jest.unstable_mockModule('../src/config/database.js', () => ({ prisma: {} }));

const { AUTH_SESSION_TTL_MS, authRefreshCookiePath, createAuthenticatedSession, ensureRefreshCredential, refreshAuthenticatedSession } =
  await import('../src/services/authSession.service.js');

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const activeUser = {
  id: 'user-refresh-1',
  role: 'SEEKER',
  isActive: true,
  isVerified: true,
  adminAccount: null,
};

const createRefreshDatabase = (initialSession) => {
  const session = { ...initialSession };
  const history = new Map();
  if (session.refreshTokenHash) {
    history.set(session.refreshTokenHash, {
      sessionId: session.id,
      tokenHash: session.refreshTokenHash,
      consumedAt: null,
      rotationId: null,
    });
  }
  const authSession = {
    findUnique: jest.fn(async ({ where }) => {
      if (where.refreshTokenHash && session.refreshTokenHash === where.refreshTokenHash) return { ...session };
      return null;
    }),
    updateMany: jest.fn(async ({ where, data }) => {
      if (where.refreshTokenHash && session.refreshTokenHash !== where.refreshTokenHash) return { count: 0 };
      if (where.id && session.id !== where.id) return { count: 0 };
      if (where.userId && session.userId !== where.userId) return { count: 0 };
      Object.assign(session, data);
      return { count: 1 };
    }),
  };
  const authRefreshToken = {
    findUnique: jest.fn(async ({ where }) => {
      const entry = history.get(where.tokenHash);
      return entry ? { ...entry, session: { ...session } } : null;
    }),
    updateMany: jest.fn(async ({ where, data }) => {
      const entry = history.get(where.tokenHash);
      if (!entry || entry.consumedAt !== null) return { count: 0 };
      Object.assign(entry, data);
      return { count: 1 };
    }),
    create: jest.fn(async ({ data }) => {
      history.set(data.tokenHash, { ...data, consumedAt: null });
      return data;
    }),
  };
  let transactionTail = Promise.resolve();
  const database = {
    authSession,
    authRefreshToken,
    session,
    $transaction: (operation) => {
      const result = transactionTail.then(() => operation({ authSession, authRefreshToken }));
      transactionTail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
  return database;
};

test('new sessions use a short access token and store only a hashed, expiring refresh credential', async () => {
  const authSession = { create: jest.fn().mockResolvedValue({}) };
  const session = await createAuthenticatedSession(activeUser, { authSession });
  const claims = jwt.verify(session.token, process.env.JWT_SECRET, {
    issuer: process.env.JWT_ISSUER,
    audience: process.env.JWT_AUDIENCE,
    algorithms: ['HS256'],
  });
  const createData = authSession.create.mock.calls[0][0].data;

  expect(claims.sub).toBe(activeUser.id);
  expect(claims.exp - claims.iat).toBeLessThanOrEqual(15 * 60);
  expect(session.refreshToken).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/i);
  expect(session.refreshTokenExpiresAt.getTime() - Date.now()).toBeLessThanOrEqual(AUTH_SESSION_TTL_MS);
  expect(createData.refreshTokenHash).toBe(hash(session.refreshToken));
  expect(createData.refreshTokenHash).not.toContain(session.refreshToken);
  expect(createData.refreshTokenExpiresAt).toEqual(createData.expiresAt);
  expect(createData.refreshTokens.create.tokenHash).toBe(hash(session.refreshToken));
  expect(authRefreshCookiePath(jwt.decode(session.token).sid)).toBe(`/api/auth/refresh/${jwt.decode(session.token).sid}`);
});

test('refresh rotates atomically and concurrent use of the immediately previous token returns the same successor', async () => {
  const attemptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const originalToken = `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}.${'x'.repeat(43)}`;
  const database = createRefreshDatabase({
    id: originalToken.split('.')[0],
    userId: activeUser.id,
    expiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenExpiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenHash: hash(originalToken),
    revokedAt: null,
    user: activeUser,
  });

  const [first, concurrent] = await Promise.all([
    refreshAuthenticatedSession(originalToken, database.session.id, attemptId, database),
    refreshAuthenticatedSession(originalToken, database.session.id, attemptId, database),
  ]);

  expect(first).not.toBeNull();
  expect(concurrent).not.toBeNull();
  expect(first.refreshToken).toBe(concurrent.refreshToken);
  expect(database.session.refreshTokenHash).toBe(hash(first.refreshToken));
  expect(database.authRefreshToken.updateMany).toHaveBeenCalledWith({
    where: { sessionId: database.session.id, tokenHash: hash(originalToken), consumedAt: null },
    data: { consumedAt: expect.any(Date), rotationId: attemptId },
  });
  expect(jwt.decode(first.token)).toMatchObject({ sub: activeUser.id, sid: database.session.id });
});

test('an expired or revoked refresh session is rejected', async () => {
  const token = `${'1'.repeat(8)}-${'2'.repeat(4)}-${'3'.repeat(4)}-${'4'.repeat(4)}-${'5'.repeat(12)}.${'y'.repeat(43)}`;
  const expiredDatabase = createRefreshDatabase({
    id: token.split('.')[0],
    userId: activeUser.id,
    expiresAt: new Date(Date.now() - 1),
    refreshTokenExpiresAt: new Date(Date.now() - 1),
    refreshTokenHash: hash(token),
    revokedAt: null,
    user: activeUser,
  });
  const revokedDatabase = createRefreshDatabase({
    ...expiredDatabase.session,
    expiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenExpiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    revokedAt: new Date(),
  });

  const attemptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  expect(await refreshAuthenticatedSession(token, token.split('.')[0], attemptId, expiredDatabase)).toBeNull();
  expect(await refreshAuthenticatedSession(token, token.split('.')[0], attemptId, revokedDatabase)).toBeNull();
});

test.each([
  ['inactive accounts', { ...activeUser, isActive: false }],
  ['unverified accounts', { ...activeUser, isVerified: false }],
  ['suspended admin accounts', {
    ...activeUser,
    role: 'ADMIN',
    adminAccount: { tier: 'STAFF_ADMIN', suspendedAt: new Date() },
  }],
  ['admins without an eligible tier', {
    ...activeUser,
    role: 'ADMIN',
    adminAccount: { tier: 'SUPPORT', suspendedAt: null },
  }],
])('%s cannot refresh an existing session', async (_label, user) => {
  const token = `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}.${'r'.repeat(43)}`;
  const database = createRefreshDatabase({
    id: token.split('.')[0],
    userId: user.id,
    expiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenExpiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenHash: hash(token),
    revokedAt: null,
    user,
  });

  expect(await refreshAuthenticatedSession(
    token,
    database.session.id,
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    database,
  )).toBeNull();
  expect(database.session.refreshTokenHash).toBe(hash(token));
  expect(database.session.revokedAt).toBeNull();
});

test('a delayed retry with the same attempt id returns the same successor without revoking the session', async () => {
  const attemptId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const originalToken = `${'f'.repeat(8)}-${'a'.repeat(4)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(12)}.${'z'.repeat(43)}`;
  const database = createRefreshDatabase({
    id: originalToken.split('.')[0],
    userId: activeUser.id,
    expiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenExpiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenHash: hash(originalToken),
    revokedAt: null,
    user: activeUser,
  });
  const firstRotation = await refreshAuthenticatedSession(originalToken, database.session.id, attemptId, database);

  const retry = await refreshAuthenticatedSession(originalToken, database.session.id, attemptId, database);
  expect(retry.refreshToken).toBe(firstRotation.refreshToken);
  expect(database.session.revokedAt).toBeNull();
  expect(database.session.refreshTokenHash).toBe(hash(firstRotation.refreshToken));
});

test('an older token retry is recognized, while replay with another attempt id revokes that session', async () => {
  const firstAttemptId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const secondAttemptId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const replayAttemptId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const originalToken = `${'0'.repeat(8)}-${'a'.repeat(4)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(12)}.${'q'.repeat(43)}`;
  const database = createRefreshDatabase({
    id: originalToken.split('.')[0],
    userId: activeUser.id,
    expiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenExpiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenHash: hash(originalToken),
    revokedAt: null,
    user: activeUser,
  });
  const first = await refreshAuthenticatedSession(originalToken, database.session.id, firstAttemptId, database);
  const second = await refreshAuthenticatedSession(first.refreshToken, database.session.id, secondAttemptId, database);

  expect(await refreshAuthenticatedSession(originalToken, database.session.id, firstAttemptId, database)).toEqual({ stale: true });
  expect(database.session.refreshTokenHash).toBe(hash(second.refreshToken));
  expect(database.session.revokedAt).toBeNull();

  expect(await refreshAuthenticatedSession(originalToken, database.session.id, replayAttemptId, database)).toEqual({ reuseDetected: true });
  expect(database.session.revokedAt).toBeInstanceOf(Date);
});

test('refresh credentials cannot be used with another session identifier', async () => {
  const token = `${'9'.repeat(8)}-${'8'.repeat(4)}-${'7'.repeat(4)}-${'6'.repeat(4)}-${'5'.repeat(12)}.${'m'.repeat(43)}`;
  const database = createRefreshDatabase({
    id: token.split('.')[0],
    userId: activeUser.id,
    expiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenExpiresAt: new Date(Date.now() + AUTH_SESSION_TTL_MS),
    refreshTokenHash: hash(token),
    revokedAt: null,
    user: activeUser,
  });

  expect(await refreshAuthenticatedSession(
    token,
    `${'1'.repeat(8)}-${'2'.repeat(4)}-${'3'.repeat(4)}-${'4'.repeat(4)}-${'5'.repeat(12)}`,
    'ffffffff-ffff-4fff-8fff-ffffffffffff',
    database,
  )).toBeNull();
});

test('legacy authenticated sessions receive one refresh credential on /auth/me bootstrap', async () => {
  const id = 'legacy-session';
  const database = {
    authSession: {
      findFirst: jest.fn().mockResolvedValue({ id, refreshTokenHash: null }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    authRefreshToken: { create: jest.fn().mockResolvedValue({}) },
  };

  const credential = await ensureRefreshCredential(id, activeUser.id, database);
  const update = database.authSession.updateMany.mock.calls[0][0];

  expect(credential.refreshToken.startsWith(`${id}.`)).toBe(true);
  expect(credential.refreshToken.slice(id.length + 1)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(update.data.refreshTokenHash).toBe(hash(credential.refreshToken));
  expect(update.data.expiresAt).toEqual(credential.expiresAt);
  expect(database.authRefreshToken.create).toHaveBeenCalledWith({
    data: { sessionId: id, tokenHash: hash(credential.refreshToken) },
  });
});
