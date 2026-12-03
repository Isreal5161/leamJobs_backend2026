import { jest } from '@jest/globals';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_ISSUER = 'test-issuer';
process.env.JWT_AUDIENCE = 'test-audience';
process.env.TERMS_DOCUMENT_VERSION = '1.0';
process.env.PRIVACY_DOCUMENT_VERSION = '1.0';

const validPasswordHash = '$2b$12$sNpkk72oSrd6qBz8m8PQp.kR0/4D8N.gWbZ13kVnTSS7e1S1sxZ3O';

const mockPrisma = {
  authSession: {
    create: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findFirst: jest.fn().mockImplementation(async ({ where }) => ({
      id: where.id,
      userId: where.userId,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      refreshTokenHash: 'existing-refresh-token-hash',
      refreshTokenExpiresAt: new Date(Date.now() + 60_000),
      user: { isActive: true, role: where.id },
    })),
  },
  authRefreshToken: {
    create: jest.fn().mockResolvedValue({}),
  },

  user: {
    findUnique: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
  },
  employerProfile: {
    create: jest.fn().mockResolvedValue({}),
  },
  emailVerificationCode: {
    findUnique: jest.fn().mockResolvedValue(null),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    create: jest.fn().mockResolvedValue({ id: 'verification-1' }),
  },
  emailDelivery: {
    create: jest.fn().mockResolvedValue({ id: 'email-1' }),
  },
  emailTemplate: {
    findUnique: jest.fn().mockResolvedValue({ isActive: false }),
  },
  wallet: {
    upsert: jest.fn(),
  },
  userLegalAcceptance: {
    createMany: jest.fn().mockResolvedValue({ count: 2 }),
  },
  $transaction: jest.fn(),
  $queryRaw: jest.fn().mockResolvedValue([]),
};

jest.unstable_mockModule('../src/config/database.js', () => ({
  prisma: mockPrisma,
  checkDatabaseHealth: jest.fn(),
}));

const { default: app } = await import('../src/app.js');
const { loginUser } = await import('../src/services/auth.service.js');

const createToken = (role = 'SEEKER', subject = 'user-123') =>
  jwt.sign({ sub: subject, role, sid: role }, process.env.JWT_SECRET, {
    algorithm: 'HS256',
    issuer: process.env.JWT_ISSUER,
    audience: process.env.JWT_AUDIENCE,
    expiresIn: '1h',
  });

describe('Employer authentication and authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.user.findUnique.mockReset();
    mockPrisma.$transaction.mockImplementation(async (callback) => callback(mockPrisma));
  });

  test('valid SEEKER login returns role SEEKER', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'seeker-123',
      email: 'seeker@example.com',
      passwordHash: validPasswordHash,
      role: 'SEEKER',
      isActive: true,
      isVerified: true,
    });
    mockPrisma.user.update.mockResolvedValue({
      id: 'seeker-123',
      email: 'seeker@example.com',
      role: 'SEEKER',
      isActive: true,
      isVerified: true,
      lastLogin: new Date('2026-09-10T00:00:00.000Z'),
    });

    const result = await loginUser({ email: 'seeker@example.com', password: 'Password1!' });

    expect(result.user.role).toBe('SEEKER');
    expect(result.token).toBeTruthy();
  });

  test('valid EMPLOYER login returns role EMPLOYER', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'employer-123',
      email: 'employer@example.com',
      passwordHash: validPasswordHash,
      role: 'EMPLOYER',
      isActive: true,
      isVerified: true,
    });
    mockPrisma.user.update.mockResolvedValue({
      id: 'employer-123',
      email: 'employer@example.com',
      role: 'EMPLOYER',
      isActive: true,
      isVerified: true,
      lastLogin: new Date('2026-09-10T00:00:00.000Z'),
    });

    const result = await loginUser({ email: 'employer@example.com', password: 'Password1!' });

    expect(result.user.role).toBe('EMPLOYER');
    expect(result.token).toBeTruthy();
  });

  test('verified users can restore their session through /auth/me', async () => {
    const user = {
      id: 'verified-seeker',
      firstName: 'Verified',
      lastName: 'Seeker',
      email: 'verified@example.com',
      phone: null,
      role: 'SEEKER',
      isActive: true,
      isVerified: true,
      createdAt: new Date('2026-09-10T00:00:00.000Z'),
    };
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const legacySession = {
      id: sessionId,
      userId: user.id,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      refreshTokenHash: null,
      refreshTokenExpiresAt: null,
      user: { isActive: true, isVerified: true, role: 'SEEKER', adminAccount: null },
    };
    mockPrisma.authSession.findFirst
      .mockResolvedValueOnce(legacySession)
      .mockResolvedValueOnce(legacySession);
    mockPrisma.user.findUnique.mockResolvedValueOnce(user);

    const response = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${jwt.sign({
        sub: user.id,
        role: 'SEEKER',
        sid: sessionId,
      }, process.env.JWT_SECRET, {
        algorithm: 'HS256',
        issuer: process.env.JWT_ISSUER,
        audience: process.env.JWT_AUDIENCE,
        expiresIn: '1h',
      })}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      id: user.id,
      role: 'SEEKER',
      isVerified: true,
    });
    expect(response.headers['set-cookie'][0]).toContain(`/api/auth/refresh/${sessionId}`);
    expect(mockPrisma.authSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: sessionId, refreshTokenHash: null }),
    }));
    expect(mockPrisma.authRefreshToken.create).toHaveBeenCalledTimes(1);
  });

  test.each(['SEEKER', 'EMPLOYER'])('%s unverified login returns a verification-required contract without a token or account details', async (role) => {
    const userId = `pending-${role.toLowerCase()}`;
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({ id: userId })
      .mockResolvedValueOnce({
        id: userId,
        email: 'pending@example.com',
        passwordHash: validPasswordHash,
        role,
        isActive: false,
        isVerified: false,
      });

    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'pending@example.com', password: 'Password1!', role });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      success: false,
      error: {
        code: 'EMAIL_VERIFICATION_REQUIRED',
        message: 'Please verify your email address before signing in.',
      },
    });
    expect(response.body.token).toBeUndefined();
    expect(response.body.user).toBeUndefined();
    expect(response.body.error.role).toBeUndefined();
    expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
  }, 30_000);

  test('login rejects an old password if a reset commits before session creation', async () => {
    const user = {
      id: 'reset-race-user',
      email: 'reset-race@example.com',
      passwordHash: validPasswordHash,
      role: 'SEEKER',
      isActive: true,
      isVerified: true,
    };
    const resetPasswordHash = await bcrypt.hash('NewPassword1!', 12);
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(user)
      .mockResolvedValueOnce({ ...user, passwordHash: resetPasswordHash });

    await expect(loginUser({
      email: user.email,
      password: 'Password1!',
    })).rejects.toMatchObject({ status: 401, name: 'AuthenticationError' });

    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
  }, 30_000);

  test.each([
    ['SEEKER', 'EMPLOYER'],
    ['EMPLOYER', 'SEEKER'],
  ])('%s account directs valid credentials to the %s login flow', async (actualRole, expectedRole) => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'role-user-123',
      email: 'role@example.com',
      passwordHash: validPasswordHash,
      role: actualRole,
      isActive: true,
      isVerified: true,
    });

    await expect(loginUser({ email: 'role@example.com', password: 'Password1!', role: expectedRole })).rejects.toMatchObject({
      status: 403,
      name: 'RoleMismatchError',
      publicCode: 'ROLE_MISMATCH',
      publicDetails: { role: actualRole },
    });
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
    expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
  });

  test.each([
    ['SEEKER', 'EMPLOYER'],
    ['EMPLOYER', 'SEEKER'],
  ])('valid %s credentials return a structured role conflict to the %s login page', async (actualRole, expectedRole) => {
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({ id: 'role-user-123' })
      .mockResolvedValueOnce({
        id: 'role-user-123',
        email: 'role@example.com',
        passwordHash: validPasswordHash,
        role: actualRole,
        isActive: true,
        isVerified: true,
      });

    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'role@example.com', password: 'Password1!', role: expectedRole });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      success: false,
      error: {
        code: 'ROLE_MISMATCH',
        details: { role: actualRole },
      },
    });
    expect(response.body.token).toBeUndefined();
    expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
  });

  test('wrong password on the other role login stays generic and does not reveal the account role', async () => {
    mockPrisma.user.findUnique
      .mockResolvedValueOnce({ id: 'role-user-123' })
      .mockResolvedValueOnce({
        id: 'role-user-123',
        email: 'role@example.com',
        passwordHash: validPasswordHash,
        role: 'SEEKER',
        isActive: true,
        isVerified: true,
      });

    await expect(loginUser({
      email: 'role@example.com',
      password: 'WrongPassword1!',
      role: 'EMPLOYER',
    })).rejects.toMatchObject({
      status: 401,
      name: 'AuthenticationError',
      message: 'Invalid email or password',
    });
  });

  test('invalid credentials fail', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);

    await expect(loginUser({ email: 'missing@example.com', password: 'Password1!' })).rejects.toMatchObject({
      status: 401,
      name: 'AuthenticationError',
    });
  }, 30_000);

  test('login HTTP responses do not distinguish a missing account from a wrong password', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    const missingAccount = await request(app)
      .post('/api/auth/login')
      .send({ email: 'missing@example.com', password: 'Password1!' });

    mockPrisma.user.findUnique
      .mockResolvedValueOnce({ id: 'existing-user' })
      .mockResolvedValueOnce({
        id: 'existing-user',
        email: 'existing@example.com',
        passwordHash: validPasswordHash,
        role: 'SEEKER',
        isActive: true,
        isVerified: true,
      });
    const wrongPassword = await request(app)
      .post('/api/auth/login')
      .send({ email: 'existing@example.com', password: 'WrongPassword1!', role: 'EMPLOYER' });

    expect(missingAccount.status).toBe(401);
    expect(wrongPassword.status).toBe(401);
    expect(missingAccount.body).toEqual(wrongPassword.body);
    expect(missingAccount.body.message).toBe('Invalid email or password.');
  }, 30_000);

  test('public registration requires an explicit role and rejects missing role', async () => {
    const response = await request(app)
      .post('/api/auth/register')
      .send({
        firstName: 'No',
        lastName: 'Role',
        email: 'norole@example.com',
        password: 'Password1!',
        phone: '+2348000000000',
      });

    expect(response.status).toBe(400);
    expect(response.body).toEqual(expect.objectContaining({
      message: 'Validation failed',
    }));
  });

  test('public registration rejects invalid role values', async () => {
    const response = await request(app)
      .post('/api/auth/register')
      .send({
        firstName: 'Bad',
        lastName: 'Role',
        email: 'badrole@example.com',
        password: 'Password1!',
        phone: '+2348000000000',
        role: 'MANAGER',
      });

    expect(response.status).toBe(400);
    expect(response.body).toEqual(expect.objectContaining({
      message: 'Validation failed',
    }));
  });

  test('EMPLOYER registration persists EMPLOYER role in the database record', async () => {
    const createdUser = {
      id: 'employer-created-123',
      email: 'employer-create@example.com',
      firstName: 'Employer',
      lastName: 'User',
      role: 'EMPLOYER',
      isActive: false,
      isVerified: false,
    };
    mockPrisma.user.create.mockResolvedValue(createdUser);
    mockPrisma.user.findUnique.mockResolvedValue(createdUser);

    const response = await request(app)
      .post('/api/auth/register')
      .send({
        firstName: 'Employer',
        lastName: 'User',
        email: 'employer-create@example.com',
        password: 'Password1!',
        phone: '+2348000000000',
        companyName: 'Employer Company',
        role: 'EMPLOYER',
        termsAccepted: true,
        privacyAccepted: true,
        acceptedTermsVersion: '1.0',
        acceptedPrivacyVersion: '1.0',
      });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      success: true,
      message: 'If registration can be completed for this email, we will send the next steps.',
    });
    expect(mockPrisma.user.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        role: 'EMPLOYER',
      }),
    }));
    expect(mockPrisma.wallet.upsert).not.toHaveBeenCalled();
  });

  test('SEEKER token is rejected from the Employer endpoint', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'seeker-123', isActive: true, role: 'SEEKER' });
    const response = await request(app)
      .get('/api/employer/me')
      .set('Authorization', `Bearer ${createToken('SEEKER', 'seeker-123')}`);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ message: 'Forbidden' });
  });

  test('EMPLOYER token is allowed on the Employer endpoint', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'employer-123',
      isActive: true,
      role: 'EMPLOYER',
      phone: '+2348000000000',
      employerProfile: { companyName: 'Employer Company' },
    });
    const response = await request(app)
      .get('/api/employer/me')
      .set('Authorization', `Bearer ${createToken('EMPLOYER', 'employer-123')}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      data: {
        id: 'employer-123',
        role: 'EMPLOYER',
      },
    });
  });

  test('client-supplied userId cannot override the authenticated identity', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'employer-123',
      isActive: true,
      role: 'EMPLOYER',
      phone: '+2348000000000',
      employerProfile: { companyName: 'Employer Company' },
    });
    const response = await request(app)
      .get('/api/employer/me?userId=other-user-456')
      .set('Authorization', `Bearer ${createToken('EMPLOYER', 'employer-123')}`);

    expect(response.status).toBe(200);
    expect(response.body.data.id).toBe('employer-123');
    expect(response.body.data.id).not.toBe('other-user-456');
  });

  test('client-supplied role cannot elevate a SEEKER to Employer access', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'seeker-123', isActive: true, role: 'SEEKER' });
    const response = await request(app)
      .get('/api/employer/me?role=EMPLOYER')
      .set('Authorization', `Bearer ${createToken('SEEKER', 'seeker-123')}`);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ message: 'Forbidden' });
  });

  test('unauthenticated requests are rejected on the Employer endpoint', async () => {
    const response = await request(app).get('/api/employer/me');

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ message: 'Invalid authentication token' });
  });

  test('ADMIN token is rejected from the Employer endpoint', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'admin-123', isActive: true, role: 'ADMIN' });
    const response = await request(app)
      .get('/api/employer/me')
      .set('Authorization', `Bearer ${createToken('ADMIN', 'admin-123')}`);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ message: 'Forbidden' });
  });

  test('EMPLOYER token is rejected from the Seeker endpoint', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ id: 'employer-123', isActive: true, role: 'EMPLOYER' });
    const response = await request(app)
      .get('/api/seeker/profile')
      .set('Authorization', `Bearer ${createToken('EMPLOYER', 'employer-123')}`);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ message: 'Forbidden' });
  });

  test('public registration rejects ADMIN as a role', async () => {
    const response = await request(app)
      .post('/api/auth/register')
      .send({
        firstName: 'Admin',
        lastName: 'User',
        email: 'admin@example.com',
        password: 'Password1!',
        phone: '+2348000000000',
        role: 'ADMIN',
      });

    expect(response.status).toBe(400);
    expect(response.body).toEqual(expect.objectContaining({
      message: 'Validation failed',
    }));
  });

  test('expired or modified JWTs are rejected', async () => {
    const expiredToken = jwt.sign({ sub: 'user-123', role: 'EMPLOYER' }, process.env.JWT_SECRET, {
      algorithm: 'HS256',
      issuer: process.env.JWT_ISSUER,
      audience: process.env.JWT_AUDIENCE,
      expiresIn: -1,
    });

    const expiredResponse = await request(app)
      .get('/api/employer/me')
      .set('Authorization', `Bearer ${expiredToken}`);

    expect(expiredResponse.status).toBe(401);

    const modifiedToken = `${createToken('EMPLOYER', 'employer-123')}.tampered`;
    const modifiedResponse = await request(app)
      .get('/api/employer/me')
      .set('Authorization', `Bearer ${modifiedToken}`);

    expect(modifiedResponse.status).toBe(401);
  });
});
