import crypto from 'node:crypto';
import { jest } from '@jest/globals';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_ISSUER = 'test-issuer';
process.env.JWT_AUDIENCE = 'test-audience';
process.env.FRONTEND_URL = 'https://leamjobs.com';
process.env.EMAIL_VERIFICATION_EXPIRE_MINUTES = '15';
process.env.EMAIL_VERIFICATION_MAX_ATTEMPTS = '5';
process.env.EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS = '60';
process.env.TERMS_DOCUMENT_VERSION = '1.0';
process.env.PRIVACY_DOCUMENT_VERSION = '1.0';

const validPasswordHash = '$2b$12$nhfTVb9Q68D9Ba7lekU84OktU/FXE2WcEd5//HUWj.mi0SN8Fk11K';

const mockPrisma = {
  authSession: {
    create: jest.fn().mockResolvedValue({}),
  },
  adminAccount: { findUnique: jest.fn() },
  user: {
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  wallet: {
    upsert: jest.fn(),
  },
  employerProfile: {
    create: jest.fn(),
  },
  userLegalAcceptance: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
  emailVerificationCode: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    upsert: jest.fn(),
  },
  $queryRaw: jest.fn().mockResolvedValue([]),
  $transaction: jest.fn(),
};

const mockQueueEmail = jest.fn().mockResolvedValue({ id: 'delivery-1' });
const mockDispatchEmailDelivery = jest.fn().mockResolvedValue({ processed: true, status: 'SENT' });
const mockQueueWelcomeEmail = jest.fn().mockResolvedValue({ id: 'welcome-1' });
const hashCode = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

jest.unstable_mockModule('../src/config/database.js', () => ({ prisma: mockPrisma }));
jest.unstable_mockModule('../src/services/adminCommunications.service.js', () => ({
  queueWelcomeEmail: mockQueueWelcomeEmail,
}));
jest.unstable_mockModule('../src/services/email.service.js', () => ({
  EMAIL_TYPES: { EMAIL_VERIFICATION_CODE: 'EMAIL_VERIFICATION_CODE' },
  queueEmail: mockQueueEmail,
  dispatchEmailDelivery: mockDispatchEmailDelivery,
  createMarketingUnsubscribeToken: (userId) => `token:${userId}`,
  createUnsubscribeToken: (userId) => `unsubscribe:${userId}`,
  verifyUnsubscribeToken: () => true,
}));

const { DuplicateEmailError, registerUser, loginUser } = await import('../src/services/auth.service.js');
const { createEmailVerificationChallenge, verifyEmailWithCode, resendEmailVerification } = await import('../src/services/emailVerification.service.js');

beforeEach(() => {
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(mockPrisma));
});

afterEach(() => {
  jest.clearAllMocks();
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(mockPrisma));
});

test('registration creates a pending unverified user and queues an email verification challenge', async () => {
  const createdUser = {
    id: 'user-1',
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada@example.com',
    passwordHash: validPasswordHash,
    phone: '+2348000000000',
    role: 'SEEKER',
    isActive: false,
    isVerified: false,
  };

  mockPrisma.user.create.mockResolvedValue(createdUser);
  mockPrisma.wallet.upsert.mockResolvedValue({ id: 'wallet-1', userId: 'user-1' });
  mockPrisma.user.findUnique.mockResolvedValue(createdUser);
  mockPrisma.emailVerificationCode.findUnique = jest.fn().mockResolvedValue(null);
  mockPrisma.emailVerificationCode.updateMany = jest.fn().mockResolvedValue({ count: 1 });
  mockPrisma.emailVerificationCode.create = jest.fn().mockResolvedValue({ id: 'verification-1', userId: 'user-1' });

  const created = await registerUser({
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada@example.com',
    password: 'ValidPassword1!',
    phone: '+2348000000000',
    role: 'SEEKER',
    termsAccepted: true,
    privacyAccepted: true,
    acceptedTermsVersion: '1.0',
    acceptedPrivacyVersion: '1.0',
  });

  expect(created.isActive).toBe(false);
  expect(created.isVerified).toBe(false);
  expect(mockPrisma.user.create).toHaveBeenCalledTimes(1);
  expect(mockPrisma.wallet.upsert).toHaveBeenCalledWith({
    where: { userId_currency: { userId: 'user-1', currency: 'NGN' } },
    create: { userId: 'user-1', currency: 'NGN' },
    update: {},
  });
  expect(mockPrisma.userLegalAcceptance.createMany).toHaveBeenCalledWith({
    data: [
      { userId: 'user-1', documentType: 'TERMS', version: '1.0', registrationMethod: 'PASSWORD' },
      { userId: 'user-1', documentType: 'PRIVACY', version: '1.0', registrationMethod: 'PASSWORD' },
    ],
    skipDuplicates: true,
  });
  expect(mockQueueEmail).toHaveBeenCalledWith(expect.objectContaining({
    emailType: 'EMAIL_VERIFICATION_CODE',
    recipientEmail: 'ada@example.com',
  }));
  expect(mockDispatchEmailDelivery).toHaveBeenCalledWith('delivery-1');
});

test.each(['SEEKER', 'EMPLOYER'])('duplicate registration for an existing %s account reveals no account details', async (existingRole) => {
  mockPrisma.user.create.mockRejectedValue(Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: { target: ['email'] },
  }));
  mockPrisma.user.findUnique.mockResolvedValue({ role: existingRole });

  await expect(registerUser({
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'existing@example.com',
    password: 'ValidPassword1!',
    role: existingRole === 'EMPLOYER' ? 'SEEKER' : 'EMPLOYER',
    ...(existingRole === 'SEEKER' ? { companyName: 'Example Company' } : {}),
    termsAccepted: true,
    privacyAccepted: true,
    acceptedTermsVersion: '1.0',
    acceptedPrivacyVersion: '1.0',
  })).rejects.toMatchObject({
    status: 409,
    name: 'DuplicateEmailError',
    message: 'An account with this email already exists',
  });
  expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
  expect(mockQueueEmail).not.toHaveBeenCalled();
  const duplicateError = new DuplicateEmailError();
  expect(duplicateError).not.toHaveProperty('publicCode');
  expect(duplicateError).not.toHaveProperty('publicDetails');
});

test('employer registration stores the company profile without creating a wallet', async () => {
  const createdEmployer = {
    id: 'employer-1',
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada.employer@example.com',
    role: 'EMPLOYER',
    isActive: false,
    isVerified: false,
  };
  mockPrisma.user.create.mockResolvedValue(createdEmployer);
  mockPrisma.emailVerificationCode.findUnique = jest.fn().mockResolvedValue(null);
  mockPrisma.emailVerificationCode.updateMany = jest.fn().mockResolvedValue({ count: 1 });
  mockPrisma.emailVerificationCode.create = jest.fn().mockResolvedValue({ id: 'verification-employer', userId: createdEmployer.id });

  await expect(registerUser({
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: createdEmployer.email,
    password: 'ValidPassword1!',
    companyName: 'Lovelace Analytics',
    role: 'EMPLOYER',
    termsAccepted: true,
    privacyAccepted: true,
    acceptedTermsVersion: '1.0',
    acceptedPrivacyVersion: '1.0',
  })).resolves.toMatchObject({ id: createdEmployer.id, role: 'EMPLOYER' });

  expect(mockPrisma.wallet.upsert).not.toHaveBeenCalled();
  expect(mockPrisma.employerProfile.create).toHaveBeenCalledWith({
    data: { userId: createdEmployer.id, companyName: 'Lovelace Analytics' },
  });
  expect(mockPrisma.userLegalAcceptance.createMany).toHaveBeenCalledWith({
    data: [
      { userId: createdEmployer.id, documentType: 'TERMS', version: '1.0', registrationMethod: 'PASSWORD' },
      { userId: createdEmployer.id, documentType: 'PRIVACY', version: '1.0', registrationMethod: 'PASSWORD' },
    ],
    skipDuplicates: true,
  });
});

test('wallet initialization failure rolls seeker registration back before email verification', async () => {
  const transactionState = { users: [] };
  const transaction = {
    user: {
      create: jest.fn(async ({ data }) => {
        const user = { id: 'rollback-seeker', ...data };
        transactionState.users.push(user);
        return user;
      }),
    },
    wallet: {
      upsert: jest.fn().mockRejectedValue(new Error('wallet initialization failed')),
    },
  };
  mockPrisma.$transaction.mockImplementation(async (callback) => {
    try {
      return await callback(transaction);
    } catch (error) {
      transactionState.users.length = 0;
      throw error;
    }
  });

  await expect(registerUser({
    firstName: 'Rollback',
    lastName: 'Seeker',
    email: 'rollback@example.com',
    password: 'ValidPassword1!',
    role: 'SEEKER',
    termsAccepted: true,
    privacyAccepted: true,
    acceptedTermsVersion: '1.0',
    acceptedPrivacyVersion: '1.0',
  })).rejects.toThrow('wallet initialization failed');

  expect(transactionState.users).toEqual([]);
  expect(mockQueueEmail).not.toHaveBeenCalled();
});

test('valid credentials for an unverified registration return verification-required without creating a session', async () => {
  mockPrisma.user.findUnique.mockResolvedValue({
    id: 'user-2',
    email: 'pending@example.com',
    passwordHash: validPasswordHash,
    role: 'EMPLOYER',
    isActive: false,
    isVerified: false,
  });
  mockPrisma.emailVerificationCode.findUnique.mockResolvedValue({ id: 'verification-pending', userId: 'user-2' });

  await expect(loginUser({ email: 'pending@example.com', password: 'ValidPassword1!' })).rejects.toMatchObject({
    status: 403,
    name: 'EmailVerificationRequiredError',
    publicCode: 'EMAIL_VERIFICATION_REQUIRED',
  });
  expect(mockPrisma.user.update).not.toHaveBeenCalled();
  expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
});

test('legacy active users without a verification record must verify before receiving a session', async () => {
  mockPrisma.user.findUnique.mockResolvedValue({
    id: 'legacy-user',
    email: 'legacy@example.com',
    passwordHash: validPasswordHash,
    role: 'SEEKER',
    isActive: true,
    isVerified: false,
  });
  mockPrisma.emailVerificationCode.findUnique.mockResolvedValue(null);
  await expect(loginUser({ email: 'legacy@example.com', password: 'ValidPassword1!' })).rejects.toMatchObject({
    status: 403,
    name: 'EmailVerificationRequiredError',
    publicCode: 'EMAIL_VERIFICATION_REQUIRED',
  });
  expect(mockPrisma.user.update).not.toHaveBeenCalled();
  expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
});

test('valid credentials for an unverified account submitted through the wrong role login identify the correct portal without creating a session', async () => {
  mockPrisma.user.findUnique.mockResolvedValue({
    id: 'unverified-seeker',
    email: 'pending@example.com',
    passwordHash: validPasswordHash,
    role: 'SEEKER',
    isActive: false,
    isVerified: false,
  });

  await expect(loginUser({
    email: 'pending@example.com',
    password: 'ValidPassword1!',
    role: 'EMPLOYER',
  })).rejects.toMatchObject({
    status: 403,
    name: 'RoleMismatchError',
    publicCode: 'ROLE_MISMATCH',
    publicDetails: { role: 'SEEKER' },
  });
  expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
});

test('incorrect credentials for an unverified account remain a generic authentication failure', async () => {
  mockPrisma.user.findUnique.mockResolvedValue({
    id: 'unverified-seeker',
    email: 'pending@example.com',
    passwordHash: validPasswordHash,
    role: 'SEEKER',
    isActive: false,
    isVerified: false,
  });

  await expect(loginUser({
    email: 'pending@example.com',
    password: 'WrongPassword1!',
    role: 'SEEKER',
  })).rejects.toMatchObject({
    status: 401,
    name: 'AuthenticationError',
    message: 'Invalid email or password',
  });
  expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
});

test('staff administrators use the existing login flow without a client-selected tier', async () => {
  const staff = {
    id: 'staff-admin',
    email: 'staff@example.com',
    passwordHash: validPasswordHash,
    role: 'ADMIN',
    isActive: true,
    isVerified: true,
  };
  mockPrisma.user.findUnique.mockResolvedValue(staff);
  mockPrisma.user.update.mockResolvedValue({ ...staff, lastLogin: new Date() });
  mockPrisma.adminAccount.findUnique.mockResolvedValue({ tier: 'STAFF_ADMIN', suspendedAt: null });

  const result = await loginUser({ email: staff.email, password: 'ValidPassword1!' });

  expect(result.user.role).toBe('ADMIN');
  expect(result.token).toBeTruthy();
  expect(mockPrisma.authSession.create).toHaveBeenCalledWith({
    data: {
      id: expect.any(String),
      userId: staff.id,
      expiresAt: expect.any(Date),
      refreshTokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      refreshTokenExpiresAt: expect.any(Date),
      refreshTokens: { create: { tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    },
  });
  await expect(loginUser({
    email: staff.email,
    password: 'ValidPassword1!',
    role: 'SUPER_ADMIN',
  })).rejects.toMatchObject({ status: 401 });
}, 30_000);

test('suspended staff are rejected by the existing login endpoint service', async () => {
  const staff = {
    id: 'suspended-staff',
    email: 'suspended@example.com',
    passwordHash: validPasswordHash,
    role: 'ADMIN',
    isActive: true,
    isVerified: true,
  };
  mockPrisma.user.findUnique.mockResolvedValue(staff);
  mockPrisma.adminAccount.findUnique.mockResolvedValue({
    tier: 'STAFF_ADMIN',
    suspendedAt: new Date(),
  });

  await expect(loginUser({ email: staff.email, password: 'ValidPassword1!' })).rejects.toMatchObject({
    status: 401,
    name: 'AuthenticationError',
  });
  expect(mockPrisma.authSession.create).not.toHaveBeenCalled();
});

test('a correct verification code verifies the user and activates the account', async () => {
  const code = '123456';
  const codeHash = hashCode(code);
  mockPrisma.user.findUnique.mockResolvedValue({
    id: 'user-3',
    email: 'verify@example.com',
    firstName: 'Jane',
    lastName: 'User',
    role: 'SEEKER',
    isVerified: false,
    isActive: false,
  });
  mockPrisma.emailVerificationCode.findUnique.mockResolvedValue({
    id: 'verification-2',
    userId: 'user-3',
    codeHash,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    usedAt: null,
    attempts: 0,
    maxAttempts: 5,
  });
  mockPrisma.emailVerificationCode.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.$transaction.mockImplementation(async (callback) => callback({
    authSession: mockPrisma.authSession,
    emailVerificationCode: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'verification-2',
        userId: 'user-3',
        codeHash,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        usedAt: null,
        attempts: 0,
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({ id: 'verification-2', usedAt: new Date() }),
    },
    user: {
      update: jest.fn().mockResolvedValue({
        id: 'user-3',
        email: 'verify@example.com',
        firstName: 'Jane',
        lastName: 'User',
        role: 'SEEKER',
        isActive: true,
        isVerified: true,
      }),
    },
  }));

  const value = await verifyEmailWithCode({ email: 'verify@example.com', code });

  expect(value.success).toBe(true);
  expect(value.token).toBeTruthy();
  expect(value.refreshToken).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/i);
  expect(value.user).toMatchObject({ role: 'SEEKER', isVerified: true, isActive: true });
  expect(mockPrisma.authSession.create).toHaveBeenCalledWith({
    data: {
      id: expect.any(String),
      userId: 'user-3',
      expiresAt: expect.any(Date),
      refreshTokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      refreshTokenExpiresAt: expect.any(Date),
      refreshTokens: { create: { tokenHash: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    },
  });
  expect(mockPrisma.user.update).not.toHaveBeenCalled();
});

test('resend enforces the cooldown before sending a new code', async () => {
  mockPrisma.user.findUnique.mockResolvedValue({
    id: 'user-4',
    email: 'resend@example.com',
    firstName: 'Re',
    lastName: 'Send',
    role: 'SEEKER',
    isActive: false,
    isVerified: false,
  });
  mockPrisma.$transaction.mockImplementation(async (callback) => callback({
    emailVerificationCode: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'verification-3',
        userId: 'user-4',
        lastSentAt: new Date(Date.now() - 30 * 1000),
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'verification-4', userId: 'user-4' }),
    },
  }));

  const result = await resendEmailVerification({ email: 'resend@example.com' });

  expect(result).toEqual({
    success: true,
    message: 'If this email needs verification, a code has been sent.',
  });
  expect(mockQueueEmail).not.toHaveBeenCalled();
});

test('resend creates and queues a verification code when an unverified account has no existing challenge', async () => {
  mockPrisma.user.findUnique.mockResolvedValue({
    id: 'legacy-user',
    email: 'legacy@example.com',
    firstName: 'Legacy',
    role: 'SEEKER',
    isVerified: false,
    isActive: true,
  });
  const transaction = {
    emailVerificationCode: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'verification-legacy', userId: 'legacy-user' }),
    },
  };
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(transaction));

  const result = await resendEmailVerification({ email: 'legacy@example.com' });

  expect(result).toEqual({
    success: true,
    message: 'If this email needs verification, a code has been sent.',
  });
  expect(transaction.emailVerificationCode.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ userId: 'legacy-user', attempts: 0, usedAt: null }),
  }));
  expect(mockQueueEmail).toHaveBeenCalledWith(expect.objectContaining({
    recipientUserId: 'legacy-user',
    recipientEmail: 'legacy@example.com',
  }));
  expect(mockDispatchEmailDelivery).toHaveBeenCalledWith('delivery-1');
});

test('verification resend response is the same for unknown and already verified email addresses', async () => {
  mockPrisma.user.findUnique
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({
      id: 'verified-user',
      email: 'verified@example.com',
      isVerified: true,
    });

  const unknownResult = await resendEmailVerification({ email: 'unknown@example.com' });
  const verifiedResult = await resendEmailVerification({ email: 'verified@example.com' });

  expect(unknownResult).toEqual(verifiedResult);
});

test('verification failures use the same response for unknown users and incorrect codes', async () => {
  const user = {
    id: 'existing-user',
    email: 'existing@example.com',
    isVerified: false,
  };
  mockPrisma.user.findUnique
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(user);
  mockPrisma.emailVerificationCode.findUnique.mockResolvedValue({
    id: 'challenge-1',
    userId: user.id,
    codeHash: hashCode('654321'),
    expiresAt: new Date(Date.now() + 60_000),
    usedAt: null,
    attempts: 0,
    maxAttempts: 5,
  });

  const missingUserError = await verifyEmailWithCode({ email: 'missing@example.com', code: '123456' }).catch((error) => error);
  const incorrectCodeError = await verifyEmailWithCode({ email: user.email, code: '123456' }).catch((error) => error);

  expect(missingUserError).toMatchObject({
    status: 400,
    publicMessage: 'The verification request could not be completed. Check the code or request a new one.',
  });
  expect(incorrectCodeError).toMatchObject({
    status: 400,
    publicMessage: missingUserError.publicMessage,
  });
});

// This test is intentionally aligned to the backend-only requirement: no plaintext code should be exposed.
test('verification challenge creation stores only a hash and never logs or returns the plaintext code', async () => {
  const user = {
    id: 'user-5',
    email: 'safe@example.com',
    firstName: 'Safe',
    lastName: 'User',
    role: 'SEEKER',
    isActive: false,
    isVerified: false,
  };
  mockPrisma.user.findUnique.mockResolvedValue(user);
  const transaction = {
    emailVerificationCode: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({ id: 'verification-5', userId: 'user-5' }),
    },
  };
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(transaction));

  const infoLog = jest.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const result = await createEmailVerificationChallenge('user-5', 'safe@example.com');
    const generatedCode = mockQueueEmail.mock.calls.at(-1)[0].context.code;
    expect(result.code).toBeUndefined();
    expect(result.message).toContain('sent');
    expect(transaction.emailVerificationCode.create.mock.calls.at(-1)[0].data.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(infoLog.mock.calls)).not.toContain(generatedCode);
  } finally {
    infoLog.mockRestore();
  }
});

test('two concurrent verification attempts only consume one challenge', async () => {
  const code = '123456';
  const user = {
    id: 'user-concurrent',
    email: 'concurrent@example.com',
    firstName: 'Con',
    lastName: 'Current',
    role: 'SEEKER',
    isVerified: false,
    isActive: false,
  };
  mockPrisma.user.findUnique.mockResolvedValue(user);
  mockPrisma.emailVerificationCode.findUnique.mockResolvedValue({
    id: 'verification-concurrent',
    userId: 'user-concurrent',
    codeHash: hashCode(code),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    usedAt: null,
    attempts: 0,
    maxAttempts: 5,
  });

  let updateCalls = 0;
  mockPrisma.$transaction.mockImplementation(async (callback) => callback({
    authSession: mockPrisma.authSession,
    emailVerificationCode: {
      updateMany: jest.fn().mockImplementation(async () => {
        updateCalls += 1;
        return { count: updateCalls === 1 ? 1 : 0 };
      }),
    },
    user: {
      update: jest.fn().mockResolvedValue({
        id: 'user-concurrent',
        email: 'concurrent@example.com',
        firstName: 'Con',
        lastName: 'Current',
        role: 'SEEKER',
        isVerified: true,
        isActive: true,
      }),
    },
  }));

  const results = await Promise.allSettled([
    verifyEmailWithCode({ email: 'concurrent@example.com', code }),
    verifyEmailWithCode({ email: 'concurrent@example.com', code }),
  ]);

  const fulfilled = results.filter((result) => result.status === 'fulfilled' && result.value.success).length;
  const rejected = results.filter((result) => result.status === 'rejected').length;
  expect(fulfilled).toBe(1);
  expect(rejected + fulfilled).toBe(2);
  expect(updateCalls).toBeGreaterThanOrEqual(2);
});

test('concurrent invalid codes atomically stop at the challenge attempt limit', async () => {
  const user = {
    id: 'user-invalid-race',
    email: 'invalid-race@example.com',
    isVerified: false,
  };
  mockPrisma.user.findUnique.mockResolvedValue(user);
  mockPrisma.emailVerificationCode.findUnique.mockResolvedValue({
    id: 'verification-invalid-race',
    userId: user.id,
    codeHash: hashCode('654321'),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    usedAt: null,
    attempts: 4,
    maxAttempts: 5,
  });

  const state = { attempts: 4, usedAt: null };
  let successfulIncrements = 0;
  const updateMany = jest.fn(async ({ where, data }) => {
    if (data.attempts?.increment) {
      if (state.usedAt || state.attempts >= where.attempts.lt) return { count: 0 };
      state.attempts += data.attempts.increment;
      successfulIncrements += 1;
      return { count: 1 };
    }
    if (data.usedAt && !state.usedAt) {
      state.usedAt = data.usedAt;
      return { count: 1 };
    }
    return { count: 0 };
  });
  const transaction = {
    emailVerificationCode: {
      updateMany,
      findUnique: jest.fn(async () => ({ attempts: state.attempts })),
    },
  };
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(transaction));

  const results = await Promise.allSettled([
    verifyEmailWithCode({ email: user.email, code: '111111' }),
    verifyEmailWithCode({ email: user.email, code: '222222' }),
    verifyEmailWithCode({ email: user.email, code: '333333' }),
  ]);

  expect(results.every((result) => result.status === 'rejected')).toBe(true);
  expect(state.attempts).toBe(5);
  expect(state.usedAt).toBeInstanceOf(Date);
  expect(successfulIncrements).toBe(1);
  expect(updateMany).toHaveBeenCalledTimes(4);
});

test('two concurrent resend requests only allow one update and the other is rejected by cooldown', async () => {
  const user = {
    id: 'user-resend',
    email: 'resend-concurrent@example.com',
    firstName: 'Res',
    lastName: 'Send',
    role: 'SEEKER',
    isVerified: false,
    isActive: false,
  };
  mockPrisma.user.findUnique.mockResolvedValue(user);

  const state = {
    lastSentAt: new Date(Date.now() - 120 * 1000),
    lock: false,
  };

  mockPrisma.$transaction.mockImplementation(async (callback) => {
    const tx = {
      emailVerificationCode: {
        findUnique: jest.fn().mockImplementation(async () => ({
          id: 'verification-resend',
          userId: 'user-resend',
          lastSentAt: state.lastSentAt,
        })),
        updateMany: jest.fn().mockImplementation(async () => {
          const cooldownThreshold = new Date(Date.now() - 60 * 1000);
          if (state.lock || (state.lastSentAt && new Date(state.lastSentAt).getTime() > cooldownThreshold.getTime())) {
            return { count: 0 };
          }

          state.lock = true;
          try {
            state.lastSentAt = new Date();
            return { count: 1 };
          } finally {
            state.lock = false;
          }
        }),
        create: jest.fn().mockImplementation(async () => {
          const error = new Error('Unique constraint failed');
          error.code = 'P2002';
          throw error;
        }),
      },
    };
    return callback(tx);
  });

  const results = await Promise.all([
    createEmailVerificationChallenge('user-resend', 'resend-concurrent@example.com'),
    createEmailVerificationChallenge('user-resend', 'resend-concurrent@example.com'),
  ]);

  expect(results.filter((result) => result.success)).toHaveLength(1);
  expect(results.some((result) => result.message.includes('Please wait'))).toBe(true);
  expect(new Date(state.lastSentAt).getTime()).toBeGreaterThan(Date.now() - 60 * 1000);
});
