import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_ISSUER = 'test-issuer';
process.env.JWT_AUDIENCE = 'test-audience';
process.env.FRONTEND_URL = 'https://leamjobs.test';
process.env.FRONTEND_URL_PROD = '';
process.env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED = 'false';
process.env.LEAMJOBS_FREELANCE_CONTRACT_FUNDING_ENABLED = 'true';
process.env.LEAMJOBS_FREELANCE_ESCROW_RELEASE_ENABLED = 'true';
process.env.LEAMJOBS_FREELANCE_WITHDRAWALS_ENABLED = 'true';

const mockPrisma = {
  authSession: {
    findFirst: jest.fn().mockImplementation(async ({ where }) => ({
      userId: where.userId,
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      user: { isActive: true, role: where.id },
    })),
  },

  withdrawal: { findUnique: jest.fn().mockResolvedValue(null) },
  subscriptionPlan: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() },
  subscription: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  payment: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  subscriptionEvent: { create: jest.fn() },
  user: { findUnique: jest.fn() },
  $transaction: jest.fn(async (callback) => callback(mockPrisma)),
  $queryRaw: jest.fn().mockResolvedValue([]),
};
const mockPaystack = {
  initializePaystackPayment: jest.fn(),
  verifyPaystackTransaction: jest.fn(),
  assertPaystackWebhookSignature: jest.fn(),
  isPaystackConfigured: jest.fn(() => true),
  createPaystackTransferRecipient: jest.fn(),
  createPaystackTransfer: jest.fn(),
  getPaystackTransferByReference: jest.fn(),
  getPaystackTransferByCode: jest.fn(),
  normalizePaystackTransferStatus: jest.fn(),
};
let createdPayment = null;

jest.unstable_mockModule('../src/config/database.js', () => ({ prisma: mockPrisma, checkDatabaseHealth: jest.fn() }));
jest.unstable_mockModule('../src/services/paystack.service.js', () => mockPaystack);
jest.unstable_mockModule('../src/services/flutterwave.service.js', () => ({
  FLUTTERWAVE_CHECKOUT_SESSION_MS: 15 * 60 * 1000,
  FLUTTERWAVE_CHECKOUT_SESSION_MINUTES: 15,
  FlutterwaveRequestError: class FlutterwaveRequestError extends Error {},
  sanitizeFlutterwaveProviderMessage: (value) => typeof value === 'string' ? value : null,
  getFlutterwaveTransactionByReference: jest.fn().mockRejectedValue(Object.assign(new Error('endpoint not found'), {
    originalHttpStatus: 404,
    referenceEndpointUnavailable: true,
  })),
  getFlutterwaveTransactionsByReference: jest.fn().mockResolvedValue({ transactions: [], totalPages: 1 }),
  getFlutterwaveBanks: jest.fn(),
  resolveFlutterwaveBankAccount: jest.fn(),
  initializeFlutterwavePayment: jest.fn(),
  verifyFlutterwaveTransaction: jest.fn(),
  assertFlutterwaveWebhookSignature: jest.fn(),
  createFlutterwaveTransfer: jest.fn(),
  getFlutterwaveTransferById: jest.fn(),
  isFlutterwaveConfigured: jest.fn(),
  normalizeFlutterwaveTransferStatus: jest.fn(),
}));
const {
  getFlutterwaveTransactionByReference,
  getFlutterwaveTransactionsByReference,
  initializeFlutterwavePayment,
  verifyFlutterwaveTransaction,
} = await import('../src/services/flutterwave.service.js');
const { initializePaystackPayment, verifyPaystackTransaction } = await import('../src/services/paystack.service.js');
const {
  cancelSeekerSubscriptionPayment,
  processPendingSeekerSubscriptionReconciliation,
  verifySeekerSubscriptionPayment: verifySubscriptionPayment,
} = await import('../src/services/seekerSubscription.service.js');
const { default: app } = await import('../src/app.js');

const seekerId = '11111111-1111-4111-8111-111111111111';
const otherSeekerId = '22222222-2222-4222-8222-222222222222';
const adminId = '99999999-9999-4999-8999-999999999999';
const planId = '33333333-3333-4333-8333-333333333333';
const paymentProviderRef = 'leamjobs_sub_123';
const token = (role, subject) => jwt.sign({ sub: subject, role, sid: role }, process.env.JWT_SECRET, { algorithm: 'HS256', issuer: process.env.JWT_ISSUER, audience: process.env.JWT_AUDIENCE, expiresIn: '1h' });

const subscriptionPlan = {
  id: planId,
  key: 'PROFESSIONAL',
  displayName: 'Professional',
  description: 'Career visibility tools',
  price: '49.00',
  currency: 'NGN',
  billingInterval: 'MONTHLY',
  isActive: true,
  isPublic: true,
  displayOrder: 1,
  benefits: ['Boost'],
  createdAt: new Date(),
  updatedAt: new Date(),
};

const paymentRecord = {
  id: 'payment-1',
  userId: seekerId,
  subscriptionId: 'sub-1',
  providerReference: paymentProviderRef,
  transactionId: null,
  idempotencyKey: 'payment-key',
  amount: '49.00',
  currency: 'NGN',
  status: 'SUCCESSFUL',
  paymentType: 'SUBSCRIPTION',
  provider: 'FLUTTERWAVE',
  metadata: { planId, checkoutUrl: 'https://checkout.test' },
  verifiedAt: new Date(),
  createdAt: new Date(),
};

const pendingPayment = (overrides = {}) => ({
  ...paymentRecord,
  transactionId: null,
  status: 'PENDING',
  metadata: { userId: seekerId, planId, planKey: subscriptionPlan.key, subscriptionId: 'sub-1', customerEmail: 'seeker@example.com' },
  subscription: {
    id: 'sub-1',
    userId: seekerId,
    planId,
    status: 'PENDING',
    priceSnapshot: '49.00',
    currencySnapshot: 'NGN',
    billingIntervalSnapshot: 'MONTHLY',
    plan: subscriptionPlan,
  },
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.payment.findMany.mockReset().mockResolvedValue([]);
  createdPayment = null;
  mockPrisma.subscriptionPlan.findMany.mockResolvedValue([subscriptionPlan]);
  mockPrisma.subscriptionPlan.findFirst.mockResolvedValue(subscriptionPlan);
  mockPrisma.subscriptionPlan.findUnique.mockResolvedValue(subscriptionPlan);
  mockPrisma.user.findUnique.mockImplementation(async ({ where }) => ({
    id: where.id,
    isActive: true,
    role: 'SEEKER',
    email: 'seeker@example.com',
    firstName: 'Seeker',
    lastName: 'User',
  }));
  mockPrisma.subscription.findFirst.mockResolvedValue(null);
  mockPrisma.subscription.findUnique.mockResolvedValue({
    id: 'sub-1',
    userId: seekerId,
    planId,
    status: 'PENDING',
    priceSnapshot: '49.00',
    currencySnapshot: 'NGN',
    billingIntervalSnapshot: 'MONTHLY',
    startDate: new Date(),
    endDate: null,
    nextRenewalAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    updatedAt: new Date(),
    plan: subscriptionPlan,
    payments: [{ ...paymentRecord, status: 'PENDING' }],
  });
  mockPrisma.subscription.create.mockResolvedValue({ id: 'sub-1', userId: seekerId, planId, status: 'PENDING', priceSnapshot: '49.00', currencySnapshot: 'NGN', billingIntervalSnapshot: 'MONTHLY', startDate: new Date(), endDate: null, nextRenewalAt: null, createdAt: new Date(), updatedAt: new Date() });
  mockPrisma.payment.create.mockImplementation(async ({ data }) => {
    createdPayment = { ...paymentRecord, ...data, id: 'payment-1', status: 'PENDING' };
    return createdPayment;
  });
  mockPrisma.payment.findFirst.mockResolvedValue({ ...paymentRecord, status: 'PENDING', metadata: { planId, checkoutUrl: 'https://checkout.test' } });
  mockPrisma.payment.findUnique.mockImplementation(async ({ where }) => (
    createdPayment && where?.id === createdPayment.id
      ? createdPayment
      : { ...paymentRecord, status: 'PENDING', metadata: { planId, checkoutUrl: 'https://checkout.test' } }
  ));
  mockPrisma.payment.findMany.mockResolvedValue([]);
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    createdPayment = { ...(createdPayment ?? paymentRecord), ...data, id: 'payment-1' };
    return createdPayment;
  });
  mockPrisma.payment.updateMany.mockImplementation(async ({ where, data }) => {
    if (createdPayment && where?.id === createdPayment.id) {
      createdPayment = { ...createdPayment, ...data };
    }
    return { count: 1 };
  });
  mockPrisma.subscription.update.mockImplementation(async ({ data }) => ({ id: 'sub-1', userId: seekerId, planId, status: data.status ?? 'ACTIVE', priceSnapshot: '49.00', currencySnapshot: 'NGN', billingIntervalSnapshot: 'MONTHLY', createdAt: new Date(), updatedAt: new Date(), plan: subscriptionPlan }));
  mockPrisma.subscription.updateMany.mockImplementation(async ({ data }) => {
    mockPrisma.subscription.findUnique.mockResolvedValue({ id: 'sub-1', userId: seekerId, planId, status: data.status, priceSnapshot: '49.00', currencySnapshot: 'NGN', billingIntervalSnapshot: 'MONTHLY', startDate: data.startDate, endDate: data.endDate, createdAt: new Date(), updatedAt: new Date(), plan: subscriptionPlan, payments: [{ ...paymentRecord, status: 'SUCCESSFUL' }] });
    return { count: 1 };
  });
  mockPrisma.subscriptionEvent.create.mockResolvedValue({ id: 'event-1' });
  initializeFlutterwavePayment.mockResolvedValue({ checkoutUrl: 'https://checkout.test', providerReference: paymentProviderRef });
  getFlutterwaveTransactionsByReference.mockResolvedValue({ transactions: [], totalPages: 1 });
  getFlutterwaveTransactionByReference.mockResolvedValue({ transactions: [], totalPages: 0 });
  initializePaystackPayment.mockResolvedValue({ checkoutUrl: 'https://checkout.paystack.test', providerReference: paymentProviderRef });
  verifyFlutterwaveTransaction.mockResolvedValue({ id: 123, tx_ref: paymentProviderRef, amount: 49, currency: 'NGN', status: 'successful' });
  verifyPaystackTransaction.mockResolvedValue({ id: 123, reference: paymentProviderRef, amount: 4900, currency: 'NGN', status: 'success' });
});

test('unauthenticated user cannot start a subscription purchase', async () => {
  const response = await request(app).post('/api/seeker/subscriptions/checkout').send({ planId });
  expect(response.status).toBe(401);
});

test('non-seeker cannot start a subscription purchase', async () => {
  mockPrisma.user.findUnique.mockResolvedValue({ id: adminId, isActive: true, role: 'EMPLOYER' });
  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('EMPLOYER', adminId)}`)
    .send({ planId });

  expect(response.status).toBe(403);
});

test('USD subscription checkout uses Flutterwave and a persisted USD payment intent', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  mockPrisma.subscriptionPlan.findUnique.mockResolvedValue({ ...subscriptionPlan, currency: 'USD' });

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId });

  expect(response.status).toBe(200);
  expect(mockPrisma.subscription.create).toHaveBeenCalled();
  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ provider: 'FLUTTERWAVE', currency: 'USD' }),
  }));
  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({ currency: 'USD' }));
  expect(initializePaystackPayment).not.toHaveBeenCalled();
});

test('authenticated seeker can request cancellation without prematurely terminating the subscription', async () => {
  let currentPayment = pendingPayment();
  mockPrisma.payment.findFirst.mockImplementation(async () => currentPayment);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ where, data }) => {
    if (where.id === currentPayment.id && where.status === currentPayment.status) {
      currentPayment = { ...currentPayment, ...data };
      return { count: 1 };
    }
    return { count: 0 };
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/payment/cancel')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef });

  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ success: true, data: { status: 'PROCESSING', cancellationRequested: true } });
  expect(mockPrisma.payment.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: {
      userId: seekerId,
      providerReference: paymentProviderRef,
      paymentType: 'SUBSCRIPTION',
      provider: { in: ['FLUTTERWAVE', 'PAYSTACK'] },
    },
  }));
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalled();
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledTimes(1);
  expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: 'payment-1', status: 'PENDING' }),
    data: expect.objectContaining({
      status: 'PROCESSING',
      metadata: expect.objectContaining({ cancellationProviderReconciliationPending: true }),
    }),
  }));
  expect(mockPrisma.subscriptionEvent.create).not.toHaveBeenCalled();
});

test.each([
  ['failed', 'FAILED'],
  ['cancelled', 'FAILED'],
])('cancellation immediately resolves a provider-confirmed %s transaction', async (providerStatus, expectedStatus) => {
  let currentPayment = pendingPayment();
  mockPrisma.payment.findFirst.mockImplementation(async () => currentPayment);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data, status: data.status ?? currentPayment.status };
    return { count: 1 };
  });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({
    transactions: [{ id: 123, tx_ref: paymentProviderRef }],
    totalPages: 1,
  });
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 123,
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: providerStatus,
  });

  const result = await cancelSeekerSubscriptionPayment({ userId: seekerId, providerReference: paymentProviderRef });

  expect(result.status).toBe(expectedStatus);
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(paymentProviderRef);
  expect(verifyFlutterwaveTransaction).toHaveBeenCalledWith('123');
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'ACTIVE' }),
  }));
});

test('cancellation request preserves the first cancellation timestamp on repeated requests', async () => {
  const cancellationRequestedAt = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const currentPayment = pendingPayment({
    status: 'PROCESSING',
    metadata: {
      ...pendingPayment().metadata,
      cancellationRequestedAt,
      cancellationProviderReconciliationPending: true,
    },
  });
  mockPrisma.payment.findFirst.mockResolvedValue(currentPayment);
  mockPrisma.payment.findUnique.mockResolvedValue(currentPayment);
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });

  const result = await cancelSeekerSubscriptionPayment({ userId: seekerId, providerReference: paymentProviderRef });

  expect(result).toMatchObject({ status: 'PROCESSING', cancellationRequested: true });
  const resetCancellationTimestamp = mockPrisma.payment.updateMany.mock.calls.some(([args]) => (
    args.data.metadata?.cancellationRequestedAt
    && args.data.metadata.cancellationRequestedAt !== cancellationRequestedAt
  ));
  expect(resetCancellationTimestamp).toBe(false);
});

test('seeker cannot cancel another user payment and client ownership fields are rejected', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(null);

  const otherUserResponse = await request(app)
    .post('/api/seeker/subscriptions/payment/cancel')
    .set('Authorization', `Bearer ${token('SEEKER', otherSeekerId)}`)
    .send({ providerReference: paymentProviderRef });
  expect(otherUserResponse.status).toBe(404);
  expect(mockPrisma.payment.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ userId: otherSeekerId, providerReference: paymentProviderRef }),
  }));

  const manipulatedResponse = await request(app)
    .post('/api/seeker/subscriptions/payment/cancel')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, userId: otherSeekerId, status: 'CANCELLED' });
  expect(manipulatedResponse.status).toBe(400);
  expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
});

test.each([
  ['successful payment', { status: 'SUCCESSFUL', subscription: { ...pendingPayment().subscription, status: 'ACTIVE' } }],
  ['active subscription', { subscription: { ...pendingPayment().subscription, status: 'ACTIVE' } }],
])('%s cannot be cancelled', async (_label, overrides) => {
  mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment(overrides));

  const response = await request(app)
    .post('/api/seeker/subscriptions/payment/cancel')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef });

  expect(response.status).toBe(409);
  expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
  expect(mockPrisma.subscriptionEvent.create).not.toHaveBeenCalled();
});

test('already cancelled checkout cancellation is idempotent and does not record another event', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment({
    status: 'CANCELLED',
    subscription: { ...pendingPayment().subscription, status: 'CANCELLED' },
  }));

  const response = await request(app)
    .post('/api/seeker/subscriptions/payment/cancel')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef });

  expect(response.status).toBe(200);
  expect(response.body.data.status).toBe('CANCELLED');
  expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalled();
  expect(mockPrisma.subscriptionEvent.create).not.toHaveBeenCalled();
});

test('an existing cancellation request remains processing and blocks a second request', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment({
    status: 'PROCESSING',
    metadata: {
      ...pendingPayment().metadata,
      cancellationProviderReconciliationPending: true,
    },
  }));

  const response = await request(app)
    .post('/api/seeker/subscriptions/payment/cancel')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef });

  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({ status: 'PROCESSING', cancellationRequested: true });
  expect(mockPrisma.payment.updateMany).toHaveBeenCalled();
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalled();
});

test('unknown plan is rejected before payment initialization', async () => {
  mockPrisma.subscriptionPlan.findUnique.mockResolvedValue(null);

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId: '11111111-1111-4111-8111-111111111111' });

  expect(response.status).toBe(404);
  expect(response.body.message).toMatch(/plan/i);
});

test('new subscription checkout uses Flutterwave and the trusted database price', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  let transactionActive = false;
  mockPrisma.$transaction.mockImplementation(async (callback) => {
    transactionActive = true;
    try {
      return await callback(mockPrisma);
    } finally {
      transactionActive = false;
    }
  });
  initializeFlutterwavePayment.mockImplementation(async () => {
    expect(transactionActive).toBe(false);
    return { checkoutUrl: 'https://checkout.test', providerReference: paymentProviderRef };
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId, amount: '999.99', currency: 'USD' });

  expect(response.status).toBe(200);
  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ provider: 'FLUTTERWAVE', currency: 'NGN' }),
  }));
  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({
    amount: '49.00',
    currency: 'NGN',
  }));
  const callbackUrl = new URL(initializeFlutterwavePayment.mock.calls[0][0].redirectUrl);
  expect(callbackUrl.pathname).toBe('/api/payments/flutterwave/return');
  expect(callbackUrl.searchParams.get('providerReference')).toBe(initializeFlutterwavePayment.mock.calls[0][0].txRef);
  expect(callbackUrl.searchParams.get('state')).toMatch(/^[a-f0-9]{64}$/);
  expect(response.body.data.checkoutUrl).toBe('https://checkout.test');
  expect(initializePaystackPayment).not.toHaveBeenCalled();
  expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'payment-1', status: 'PENDING' },
    data: expect.objectContaining({
      status: 'PROCESSING',
      metadata: expect.objectContaining({
        checkoutInitializationStartedAt: expect.any(String),
        checkoutExpiresAt: expect.any(String),
      }),
    }),
  }));
  expect(transactionActive).toBe(false);
});

test('checkout initialization does not overwrite a payment confirmed by a webhook while Flutterwave responds', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  initializeFlutterwavePayment.mockImplementation(async () => {
    createdPayment = {
      ...createdPayment,
      status: 'SUCCESSFUL',
      transactionId: '123',
      metadata: { ...createdPayment.metadata, providerStatus: 'successful' },
    };
    mockPrisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      userId: seekerId,
      planId,
      status: 'ACTIVE',
      priceSnapshot: '49.00',
      currencySnapshot: 'NGN',
      billingIntervalSnapshot: 'MONTHLY',
      startDate: new Date(),
      endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      updatedAt: new Date(),
      plan: subscriptionPlan,
    });
    return { checkoutUrl: 'https://checkout.test', providerReference: paymentProviderRef };
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId });

  expect(response.status).toBe(200);
  expect(response.body.data.checkoutUrl).toBeNull();
  expect(response.body.data.payment.status).toBe('SUCCESSFUL');
  expect(response.body.data.subscription.status).toBe('ACTIVE');
  expect(mockPrisma.payment.update).not.toHaveBeenCalled();
});

test('definitive Flutterwave initialization failure marks the pending intent failed without activating access', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  initializeFlutterwavePayment.mockRejectedValue(Object.assign(new Error('Flutterwave unavailable'), { status: 502 }));

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId, idempotencyKey: 'checkout-init-failure' });

  expect(response.status).toBe(502);
  expect(mockPrisma.payment.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
    where: { id: 'payment-1', status: 'PROCESSING' },
    data: expect.objectContaining({ status: 'FAILED' }),
  }));
  expect(mockPrisma.subscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'sub-1', status: 'PENDING' },
    data: { status: 'FAILED' },
  }));
});

test('ambiguous Flutterwave initialization remains recoverable and is not marked failed', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  initializeFlutterwavePayment.mockRejectedValue(Object.assign(new Error('Flutterwave outcome unknown'), {
    status: 502,
    outcomeUnknown: true,
  }));

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId, idempotencyKey: 'checkout-init-unknown' });

  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({
    initializing: true,
    payment: { provider: 'FLUTTERWAVE', status: 'PROCESSING', providerReference: expect.stringMatching(/^leamjobs_sub_/) },
  });
  expect(mockPrisma.payment.updateMany).toHaveBeenCalledTimes(1);
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalled();
});

test('checkout uses the supplied idempotency key to reuse one same-user same-plan intent', async () => {
  const idempotencyKey = 'checkout-attempt-1';
  const existingPayment = {
    ...paymentRecord,
    idempotencyKey,
    transactionId: null,
    status: 'PENDING',
    metadata: { userId: seekerId, planId, subscriptionId: 'sub-1', checkoutUrl: 'https://checkout.test' },
    subscription: { id: 'sub-1', userId: seekerId, planId, status: 'PENDING', plan: subscriptionPlan },
  };
  mockPrisma.payment.findFirst
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(existingPayment);

  const first = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId, idempotencyKey });
  const second = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId, idempotencyKey });

  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(second.body.data.alreadyInitialized).toBe(true);
  expect(second.body.data.checkoutUrl).toBe('https://checkout.test');
  expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
  expect(initializeFlutterwavePayment).toHaveBeenCalledTimes(1);
  expect(initializePaystackPayment).not.toHaveBeenCalled();
});

test('safe retry starts a new checkout only after final empty reconciliation of the abandoned reference', async () => {
  const oldPayment = pendingPayment({
    status: 'PROCESSING',
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      localResolution: 'CHECKOUT_ABANDONED',
      checkoutExpiresAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
      reconciliationNextRetryAt: new Date(Date.now() - 60_000).toISOString(),
    },
    subscription: {
      ...pendingPayment().subscription,
      status: 'FAILED',
    },
  });
  let currentOldPayment = oldPayment;
  mockPrisma.payment.findFirst.mockImplementation(async ({ where }) => (
    where?.providerReference === oldPayment.providerReference ? currentOldPayment : null
  ));
  mockPrisma.payment.findUnique.mockImplementation(async ({ where }) => (
    where?.id === oldPayment.id ? currentOldPayment : createdPayment
  ));
  mockPrisma.payment.updateMany.mockImplementation(async ({ where, data }) => {
    if (where?.id === oldPayment.id && where.status === currentOldPayment.status) {
      currentOldPayment = { ...currentOldPayment, ...data, status: data.status ?? currentOldPayment.status };
    }
    return { count: 1 };
  });
  mockPrisma.payment.findMany
    .mockResolvedValueOnce([oldPayment])
    .mockImplementationOnce(async () => [])
    .mockImplementationOnce(async () => [{
      status: currentOldPayment.status,
      metadata: currentOldPayment.metadata,
      provider: currentOldPayment.provider,
      transactionId: currentOldPayment.transactionId,
      createdAt: currentOldPayment.createdAt,
    }]);

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId, idempotencyKey: 'replacement-attempt' });

  expect(response.status).toBe(200);
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(paymentProviderRef);
  expect(currentOldPayment.status).toBe('FAILED');
  expect(currentOldPayment.metadata).toMatchObject({
    localResolution: 'CHECKOUT_ABANDONED',
    providerLookupResult: 'EMPTY',
    reconciliationSearchCompleteAt: expect.any(String),
  });
  expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
  expect(initializeFlutterwavePayment).toHaveBeenCalledTimes(1);
});

test('checkout retry stays blocked when the last provider observation is still pending', async () => {
  const oldPayment = pendingPayment({
    status: 'PROCESSING',
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      localResolution: 'CHECKOUT_ABANDONED',
      providerStatus: 'pending',
      checkoutExpiresAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
      reconciliationSearchCompleteAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
      reconciliationNextRetryAt: new Date(Date.now() - 60_000).toISOString(),
    },
    subscription: {
      ...pendingPayment().subscription,
      status: 'FAILED',
    },
  });
  let currentOldPayment = oldPayment;
  mockPrisma.payment.findFirst.mockImplementation(async ({ where }) => (
    where?.providerReference === oldPayment.providerReference ? currentOldPayment : null
  ));
  mockPrisma.payment.findUnique.mockImplementation(async ({ where }) => (
    where?.id === oldPayment.id ? currentOldPayment : createdPayment
  ));
  mockPrisma.payment.updateMany.mockImplementation(async ({ where, data }) => {
    if (where?.id === oldPayment.id && where.status === currentOldPayment.status) {
      currentOldPayment = { ...currentOldPayment, ...data, status: data.status ?? currentOldPayment.status };
    }
    return { count: 1 };
  });
  mockPrisma.payment.findMany
    .mockResolvedValueOnce([oldPayment])
    .mockImplementationOnce(async () => [currentOldPayment])
    .mockImplementationOnce(async () => [currentOldPayment]);
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({
    transactions: [{ id: '123', tx_ref: paymentProviderRef }],
    totalPages: 1,
  });
  verifyFlutterwaveTransaction.mockResolvedValueOnce({
    id: '123',
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: 'pending',
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId, idempotencyKey: 'replacement-while-pending' });

  expect(response.status).toBe(409);
  expect(currentOldPayment.status).toBe('PROCESSING');
  expect(currentOldPayment.metadata).toMatchObject({
    localResolution: 'CHECKOUT_ABANDONED',
    providerStatus: 'pending',
  });
  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test('new subscription checkout is blocked while an earlier payment may still succeed, including legacy abandoned failures', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  mockPrisma.payment.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: 'previous-payment' }])
    .mockResolvedValueOnce([]);

  const response = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId, idempotencyKey: 'fresh-attempt-key' });

  expect(response.status).toBe(409);
  expect(response.body.message).toMatch(/still being confirmed|still being reconciled/i);
  expect(mockPrisma.subscription.create).not.toHaveBeenCalled();
  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
  expect(mockPrisma.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({
      status: { in: ['PENDING', 'PROCESSING', 'FAILED', 'CANCELLED'] },
    }),
  }));
});

test('idempotency key cannot be reused by another user or for a different plan', async () => {
  const idempotencyKey = 'checkout-attempt-owner';
  const existingPayment = {
    ...paymentRecord,
    idempotencyKey,
    transactionId: null,
    status: 'PENDING',
    metadata: { userId: seekerId, planId, subscriptionId: 'sub-1', checkoutUrl: 'https://checkout.test' },
    subscription: { id: 'sub-1', userId: seekerId, planId, status: 'PENDING', plan: subscriptionPlan },
  };
  mockPrisma.payment.findFirst.mockResolvedValue(existingPayment);

  const otherUserResponse = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', adminId)}`)
    .send({ planId, idempotencyKey });

  expect(otherUserResponse.status).toBe(409);

  const otherPlanId = '44444444-4444-4444-8444-444444444444';
  mockPrisma.subscriptionPlan.findUnique.mockResolvedValue({ ...subscriptionPlan, id: otherPlanId, key: 'PREMIUM' });
  const otherPlanResponse = await request(app)
    .post('/api/seeker/subscriptions/checkout')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ planId: otherPlanId, idempotencyKey });

  expect(otherPlanResponse.status).toBe(409);
  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test('scheduled subscription reconciliation selects only due pending Flutterwave attempts', async () => {
  const result = await processPendingSeekerSubscriptionReconciliation({ batchSize: 3, now: new Date() });

  expect(result).toEqual({ processed: 0, pending: 0, terminal: 0, deferred: 0 });
  expect(mockPrisma.payment.findMany).toHaveBeenCalledTimes(1);
  expect(mockPrisma.payment.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
    where: expect.objectContaining({
      paymentType: 'SUBSCRIPTION',
      provider: 'FLUTTERWAVE',
      status: { in: ['PENDING', 'PROCESSING'] },
    }),
    take: 30,
  }));
});

test('scheduler reconciles legacy abandoned terminal subscription payments', async () => {
  const oldPayment = pendingPayment({
    status: 'FAILED',
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      localResolution: 'CHECKOUT_ABANDONED',
      checkoutExpiresAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
    },
    subscription: {
      ...pendingPayment().subscription,
      status: 'FAILED',
    },
  });
  createdPayment = oldPayment;
  mockPrisma.payment.findFirst.mockResolvedValue(oldPayment);
  mockPrisma.payment.findUnique.mockImplementation(async () => createdPayment);
  mockPrisma.payment.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([oldPayment]);
  mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: oldPayment.id }]);
  mockPrisma.payment.updateMany.mockImplementation(async ({ where, data }) => {
    if (where?.id === createdPayment.id && where.status === createdPayment.status) {
      createdPayment = { ...createdPayment, ...data, status: data.status ?? createdPayment.status };
    }
    return { count: 1 };
  });

  const result = await processPendingSeekerSubscriptionReconciliation({ now: new Date() });

  expect(result).toMatchObject({ processed: 1, pending: 1, deferred: 0 });
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(paymentProviderRef);
  expect(createdPayment.status).toBe('FAILED');
  expect(createdPayment.metadata).toMatchObject({
    localResolution: 'CHECKOUT_ABANDONED',
    providerLookupResult: 'EMPTY',
    abandonmentGraceElapsedAt: expect.any(String),
  });
});

test('scheduler defers reconciliation until the exponential retry time is due', async () => {
  const now = new Date();
  const futureRetry = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
  mockPrisma.payment.findMany
    .mockResolvedValueOnce([pendingPayment({
      updatedAt: new Date(Date.now() - 60_000),
      metadata: {
        ...pendingPayment().metadata,
        reconciliationLastAttemptAt: new Date(now.getTime() - 60_000).toISOString(),
        reconciliationNextRetryAt: futureRetry,
      },
    })])
    .mockResolvedValueOnce([]);

  const result = await processPendingSeekerSubscriptionReconciliation({ now });

  expect(result).toMatchObject({ processed: 0, pending: 1, deferred: 1 });
  expect(getFlutterwaveTransactionByReference).not.toHaveBeenCalled();
  expect(verifyFlutterwaveTransaction).not.toHaveBeenCalled();
});

test('scheduled reconciliation resolves an expired checkout after an authoritative empty lookup', async () => {
  const now = new Date();
  const abandonedCandidate = pendingPayment({
    createdAt: new Date(now.getTime() - (24 * 60 * 60 * 1000) - (16 * 60 * 1000)),
    metadata: {
      ...pendingPayment().metadata,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(now.getTime() - (24 * 60 * 60 * 1000) - 60_000).toISOString(),
      reconciliationAttemptCount: 1,
      reconciliationLastAttemptAt: new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(),
      reconciliationNextRetryAt: new Date(now.getTime() + 4 * 60 * 60 * 1000).toISOString(),
    },
  });
  createdPayment = abandonedCandidate;
  mockPrisma.payment.findFirst.mockResolvedValue(abandonedCandidate);
  mockPrisma.payment.findMany
    .mockResolvedValueOnce([abandonedCandidate])
    .mockResolvedValueOnce([]);
  mockPrisma.subscription.updateMany.mockResolvedValue({ count: 1 });

  const result = await processPendingSeekerSubscriptionReconciliation({ now });

  expect(result).toEqual({ processed: 1, pending: 1, terminal: 0, deferred: 0 });
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(paymentProviderRef);
  expect(getFlutterwaveTransactionsByReference).not.toHaveBeenCalled();
  expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: 'payment-1', status: 'PENDING' }),
    data: expect.objectContaining({
      status: 'FAILED',
      metadata: expect.objectContaining({
        localResolution: 'CHECKOUT_ABANDONED',
        localResolutionReason: 'checkout_expired_no_provider_transaction',
        providerLookupResult: 'EMPTY',
        reconciliationSearchCompleteAt: expect.any(String),
      }),
    }),
  }));
  expect(mockPrisma.subscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'sub-1', userId: seekerId, status: 'PENDING' },
    data: { status: 'FAILED' },
  }));
  expect(mockPrisma.subscriptionEvent.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ eventType: 'PAYMENT_FAILED' }),
  }));
  expect(verifyFlutterwaveTransaction).not.toHaveBeenCalled();
});

test('late successful Flutterwave payment after local abandonment is recorded for review without subscription activation', async () => {
  const abandonedPayment = pendingPayment({
    status: 'FAILED',
    metadata: {
      ...pendingPayment().metadata,
      localResolution: 'CHECKOUT_ABANDONED',
      verificationFailure: 'checkout_abandoned_after_reconciliation_window',
    },
    subscription: {
      ...pendingPayment().subscription,
      status: 'CANCELLED',
      cancellationReason: 'CHECKOUT_ABANDONED',
    },
  });
  createdPayment = abandonedPayment;
  mockPrisma.payment.findFirst.mockResolvedValue(abandonedPayment);
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 123,
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: 'successful',
  });

  const result = await verifySubscriptionPayment({
    userId: seekerId,
    providerReference: paymentProviderRef,
    transactionId: '123',
    returnFailureState: true,
    recordCancelledPaymentForReview: true,
  });

  expect(result).toMatchObject({
    payment: { status: 'SUCCESSFUL', manualReviewRequired: true },
    subscription: { status: 'CANCELLED' },
    manualReviewRequired: true,
  });
  expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      status: 'SUCCESSFUL',
      metadata: expect.objectContaining({
        manualReviewRequired: true,
        manualReviewReason: 'PAYMENT_CONFIRMED_AFTER_SUBSCRIPTION_CANCELLATION',
      }),
    }),
  }));
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'ACTIVE' }),
  }));
});

test('successful payment verification activates subscription and records event', async () => {
  const pending = pendingPayment({ metadata: { ...pendingPayment().metadata, checkoutUrl: 'https://checkout.test' } });
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockResolvedValue({
    ...pending,
    subscription: {
      ...pending.subscription,
      startDate: new Date(),
      endDate: null,
      nextRenewalAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      updatedAt: new Date(),
      payments: [{ ...paymentRecord, status: 'PENDING' }],
    },
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123' });

  expect(response.status).toBe(200);
  expect(response.body.data.subscription.status).toBe('ACTIVE');
  expect(mockPrisma.subscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'sub-1', status: 'PENDING' },
    data: expect.objectContaining({ status: 'ACTIVE', startDate: expect.any(Date), endDate: expect.any(Date) }),
  }));
  expect(new Date(response.body.data.subscription.endDate).getTime()).toBeGreaterThan(new Date(response.body.data.subscription.startDate).getTime());
  expect(mockPrisma.subscriptionEvent.create).toHaveBeenCalled();
  expect(mockPrisma.payment.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { userId: seekerId, paymentType: 'SUBSCRIPTION', providerReference: paymentProviderRef },
  }));
});

test('Paystack callback reference is verified in kobo before activating the subscription', async () => {
  const pending = pendingPayment({ provider: 'PAYSTACK' });
  createdPayment = pending;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockResolvedValue({
    ...pending,
    subscription: {
      ...pending.subscription,
      startDate: new Date(),
      endDate: null,
      nextRenewalAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      createdAt: new Date(),
      updatedAt: new Date(),
      payments: [{ ...paymentRecord, provider: 'PAYSTACK', status: 'PENDING' }],
    },
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef });

  expect(response.status).toBe(200);
  expect(response.body.data.subscription.status).toBe('ACTIVE');
  expect(verifyPaystackTransaction).toHaveBeenCalledWith(paymentProviderRef);
  expect(verifyFlutterwaveTransaction).not.toHaveBeenCalled();
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL', transactionId: '123' }),
  }));
});

test.each([
  ['minor-unit amount mismatch', { amount: 4901, currency: 'NGN' }],
  ['currency mismatch', { amount: 4900, currency: 'USD' }],
])('rejects Paystack %s without activating subscription', async (_label, providerFields) => {
  const pending = pendingPayment({ provider: 'PAYSTACK' });
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockResolvedValue({
    ...pending,
    subscription: {
      ...pending.subscription,
      payments: [{ ...paymentRecord, provider: 'PAYSTACK', status: 'PENDING' }],
    },
  });
  verifyPaystackTransaction.mockResolvedValue({
    id: 123,
    reference: paymentProviderRef,
    status: 'success',
    amount: providerFields.amount,
    currency: providerFields.currency,
    customer: { email: 'seeker@example.com' },
    metadata: { userId: seekerId, planId, subscriptionId: 'sub-1', planKey: 'PROFESSIONAL' },
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef });

  expect(response.status).toBe(422);
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'ACTIVE' }),
  }));
  expect(mockPrisma.payment.update).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL' }),
  }));
});

test('transaction ID alone is resolved through Flutterwave and then bound to the owned payment reference', async () => {
  const pending = pendingPayment();
  mockPrisma.payment.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(pending);
  mockPrisma.payment.findUnique.mockResolvedValue(pending);

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ transactionId: '123' });

  expect(response.status).toBe(200);
  expect(verifyFlutterwaveTransaction).toHaveBeenCalledWith('123');
  expect(mockPrisma.payment.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
    where: { userId: seekerId, paymentType: 'SUBSCRIPTION', providerReference: paymentProviderRef },
  }));
});

test('stored transaction ID mismatch is rejected before provider verification', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment({ transactionId: '123' }));

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '456' });

  expect(response.status).toBe(409);
  expect(verifyFlutterwaveTransaction).not.toHaveBeenCalled();
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalled();
});

test.each([
  ['amount', { amount: 50 }, true],
  ['currency', { currency: 'USD' }, true],
  ['reference', { tx_ref: 'another-payment-reference' }, false],
  ['provider transaction ID', { id: 456 }, false],
  ['customer email', { customer: { email: 'other@example.com' } }, true],
  ['plan metadata', { meta: { userId: seekerId, planId: '55555555-5555-4555-8555-555555555555', subscriptionId: 'sub-1' } }, true],
  ['user metadata', { meta: { userId: adminId, planId, subscriptionId: 'sub-1' } }, true],
  ['subscription metadata', { meta: { userId: seekerId, planId, subscriptionId: 'other-subscription' } }, true],
])('records successful Flutterwave %s mismatch for review without activating subscription', async (_label, providerOverrides, verifiedSuccessMismatch) => {
  const pending = pendingPayment();
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockResolvedValue(pending);
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 123,
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: 'successful',
    customer: { email: 'seeker@example.com' },
    meta: { userId: seekerId, planId, subscriptionId: 'sub-1', planKey: 'PROFESSIONAL' },
    ...providerOverrides,
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123' });

  expect(response.status).toBe(verifiedSuccessMismatch ? 200 : 422);
  if (verifiedSuccessMismatch) {
    expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: 'SUCCESSFUL',
        metadata: expect.objectContaining({
          manualReviewRequired: true,
          verificationMismatch: expect.objectContaining({ transactionId: '123' }),
        }),
      }),
    }));
    expect(response.body.data.payment).not.toHaveProperty('verificationMismatch');
    expect(response.body.data.payment).not.toHaveProperty('verificationMismatches');
  }
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'ACTIVE' }),
  }));
});

test('provider pending response preserves pending subscription and returns pending state', async () => {
  const pending = pendingPayment();
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  verifyFlutterwaveTransaction.mockResolvedValue({ id: 123, tx_ref: paymentProviderRef, status: 'pending' });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123' });

  expect(response.status).toBe(200);
  expect(response.body.data.pending).toBe(true);
  expect(response.body.data.payment.status).toBe('PENDING');
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'ACTIVE' }),
  }));
});

test('unrecognized Flutterwave payment status remains unresolved instead of becoming failed', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment());
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 123,
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: 'awaiting_settlement',
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123', returnFailureState: true });

  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({
    pending: true,
    payment: { status: 'PENDING' },
    subscription: { status: 'PENDING' },
  });
  expect(mockPrisma.payment.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'FAILED' }),
  }));
});

test('reference-only callback remains pending when Flutterwave transaction ID is not available yet', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment());

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, returnFailureState: true });

  expect(response.status).toBe(200);
  expect(response.body.data.pending).toBe(true);
  expect(response.body.data.payment.status).toBe('PENDING');
  expect(verifyFlutterwaveTransaction).not.toHaveBeenCalled();
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'ACTIVE' }),
  }));
});

test('expired Flutterwave checkout becomes FAILED after grace and an authoritative empty lookup', async () => {
  const pending = pendingPayment({
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutUrl: 'https://checkout.test',
      checkoutInitializationStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      checkoutExpiresAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
    },
  });
  let status = 'PENDING';
  let metadata = pending.metadata;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => ({ ...pending, status, metadata }));
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    if (data.status) status = data.status;
    metadata = data.metadata;
    return { count: 1 };
  });
  mockPrisma.subscription.updateMany.mockResolvedValue({ count: 1 });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, returnFailureState: true });

  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({
    failed: true,
    locallyAbandoned: false,
    payment: {
      status: 'FAILED',
      locallyAbandoned: false,
      checkoutSessionExpiredAt: expect.any(String),
    },
  });
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(paymentProviderRef);
  expect(mockPrisma.subscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    data: { status: 'FAILED' },
  }));
});

test('an empty provider lookup during the 5-minute grace period leaves a subscription payment unresolved', async () => {
  const pending = pendingPayment({
    createdAt: new Date(Date.now() - 19 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
    },
  });
  let currentPayment = pending;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data, status: data.status ?? currentPayment.status };
    return { count: 1 };
  });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });

  const result = await verifySubscriptionPayment({
    userId: seekerId,
    providerReference: paymentProviderRef,
    forceReferenceLookup: true,
  });

  expect(result.pending).toBe(true);
  expect(result.payment.status).toBe('PROCESSING');
  expect(currentPayment.status).toBe('PROCESSING');
  expect(currentPayment.metadata.localResolution).toBeUndefined();
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: { status: 'FAILED' },
  }));
});

test('subscription cancellation grace does not allow retry while the hosted checkout remains active', async () => {
  const pending = pendingPayment({
    status: 'PROCESSING',
    createdAt: new Date(Date.now() - 10 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      cancellationRequestedAt: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
      cancellationProviderReconciliationPending: true,
    },
  });
  let currentPayment = pending;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data, status: data.status ?? currentPayment.status };
    return { count: 1 };
  });
  mockPrisma.subscription.updateMany.mockResolvedValue({ count: 1 });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });

  const result = await verifySubscriptionPayment({
    userId: seekerId,
    providerReference: paymentProviderRef,
    forceReferenceLookup: true,
  });

  expect(result.payment.status).toBe('PROCESSING');
  expect(result.pending).toBe(true);
  expect(currentPayment.metadata.cancellationProviderReconciliationPending).toBe(true);
  expect(currentPayment.metadata.checkoutSessionExpiredAt).toBeUndefined();
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: { status: 'FAILED' },
  }));
});

test('empty lookup started before the deadline cannot resolve when it completes after the deadline', async () => {
  const lookupStartedAt = Date.now();
  const deadline = lookupStartedAt + 1_000;
  jest.useFakeTimers();
  jest.setSystemTime(lookupStartedAt);

  try {
    const pending = pendingPayment({
      status: 'PROCESSING',
      createdAt: new Date(lookupStartedAt - 25 * 60 * 1000),
      metadata: {
        ...pendingPayment().metadata,
        checkoutUrl: 'https://checkout.test',
        checkoutExpiresAt: new Date(lookupStartedAt - 10 * 60 * 1000).toISOString(),
        cancellationRequestedAt: new Date(lookupStartedAt - 5 * 60 * 1000 + 1_000).toISOString(),
        cancellationProviderReconciliationPending: true,
        reconciliationNextRetryAt: null,
      },
    });
    let currentPayment = pending;
    mockPrisma.payment.findFirst.mockResolvedValue(pending);
    mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
    mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
      currentPayment = { ...currentPayment, ...data, status: data.status ?? currentPayment.status };
      return { count: 1 };
    });
    getFlutterwaveTransactionByReference.mockImplementationOnce(async () => {
      jest.setSystemTime(deadline + 1);
      return { transactions: [], totalPages: 0 };
    });

    const result = await verifySubscriptionPayment({
      userId: seekerId,
      providerReference: paymentProviderRef,
      forceReferenceLookup: true,
    });

    expect(result.payment.status).toBe('PROCESSING');
    expect(result.pending).toBe(true);
    expect(currentPayment.metadata.reconciliationLastLookupStartedAt)
      .toBe(new Date(lookupStartedAt).toISOString());
    expect(Date.parse(currentPayment.metadata.reconciliationNextRetryAt)).toBeGreaterThan(deadline + 1);
    expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'FAILED' },
    }));
  } finally {
    jest.useRealTimers();
  }
});

test('cancelled subscription checkout safely resolves an empty lookup after expiry and grace', async () => {
  const now = Date.now();
  const cancellationRequestedAt = new Date(now - 6 * 60 * 1000);
  const pending = pendingPayment({
    status: 'PROCESSING',
    createdAt: new Date(now - 20 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(now - 5 * 60 * 1000).toISOString(),
      cancellationRequestedAt: cancellationRequestedAt.toISOString(),
      cancellationProviderReconciliationPending: true,
    },
  });
  let currentPayment = pending;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data, status: data.status ?? currentPayment.status };
    return { count: 1 };
  });
  mockPrisma.subscription.updateMany.mockResolvedValue({ count: 1 });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });

  const result = await verifySubscriptionPayment({
    userId: seekerId,
    providerReference: paymentProviderRef,
    forceReferenceLookup: true,
  });

  expect(result.payment.status).toBe('FAILED');
  expect(result.failed).toBe(true);
  expect(currentPayment.metadata.cancellationProviderReconciliationPending).toBe(false);
  expect(currentPayment.metadata.checkoutSessionExpiredAt).toEqual(expect.any(String));
  expect(currentPayment.metadata.abandonmentGraceElapsedAt)
    .toBe(new Date(cancellationRequestedAt.getTime() + 5 * 60 * 1000).toISOString());
  expect(Date.parse(currentPayment.metadata.reconciliationLastLookupStartedAt))
    .toBeGreaterThanOrEqual(Date.parse(currentPayment.metadata.abandonmentGraceElapsedAt));
  expect(mockPrisma.subscription.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    data: { status: 'FAILED' },
  }));
});

test('provider rate limits schedule a bounded retry and retain safe operation diagnostics', async () => {
  const pending = pendingPayment({
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutExpiresAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
    },
  });
  let currentPayment = pending;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data, status: data.status ?? currentPayment.status };
    return { count: 1 };
  });
  getFlutterwaveTransactionByReference.mockRejectedValueOnce(Object.assign(
    new Error('private provider response must not be stored'),
    {
      status: 503,
      originalHttpStatus: 429,
      providerStatus: 'error',
      providerCode: 'RATE_LIMITED',
      retryAfterMs: 120_000,
      outcomeUnknown: false,
    },
  ));

  await expect(verifySubscriptionPayment({ userId: seekerId, providerReference: paymentProviderRef }))
    .rejects.toMatchObject({ status: 503 });

  expect(currentPayment.status).toBe('PENDING');
  expect(currentPayment.metadata.reconciliationAttemptCount).toBe(1);
  expect(Date.parse(currentPayment.metadata.reconciliationNextRetryAt)).toBeGreaterThanOrEqual(Date.now() + 115_000);
  expect(currentPayment.metadata.reconciliationLastError).toMatchObject({
    category: 'RECONCILIATION_ERROR',
    httpStatus: 429,
    providerCode: 'RATE_LIMITED',
    operation: 'SUBSCRIPTION_REFERENCE_LOOKUP',
    retryClass: 'TRANSIENT',
  });
  expect(JSON.stringify(currentPayment.metadata.reconciliationLastError)).not.toContain('private provider response');
});

test('reference reconciliation verifies all matching transactions and selects the successful one', async () => {
  const pending = pendingPayment({
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutUrl: 'https://checkout.test',
      checkoutInitializationStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      checkoutExpiresAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
    },
  });
  let currentPayment = pending;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data };
    return currentPayment;
  });
  getFlutterwaveTransactionsByReference.mockResolvedValue({
    transactions: [
      { id: 124, tx_ref: paymentProviderRef },
      { id: 123, tx_ref: paymentProviderRef },
    ],
    totalPages: 1,
  });
  getFlutterwaveTransactionByReference.mockRejectedValueOnce(Object.assign(
    new Error('No transaction was found for this id'),
    {
      originalHttpStatus: 400,
      providerMessage: 'No transaction was found for this id',
      transactionNotFound: true,
    },
  ));
  verifyFlutterwaveTransaction.mockImplementation(async (id) => ({
    id: Number(id),
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: String(id) === '124' ? 'pending' : 'successful',
  }));

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, returnFailureState: true });

  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({
    payment: { status: 'SUCCESSFUL', transactionId: '123' },
    subscription: { status: 'ACTIVE' },
  });
  expect(verifyFlutterwaveTransaction).toHaveBeenNthCalledWith(3, '123');
});

test('historical reference search uses bounded contiguous windows, paginates, and deduplicates transaction IDs', async () => {
  const pending = pendingPayment({
    createdAt: new Date(Date.now() - 70 * 24 * 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutInitializationStartedAt: new Date(Date.now() - 70 * 24 * 60 * 60 * 1000).toISOString(),
      checkoutExpiresAt: new Date(Date.now() - 69 * 24 * 60 * 60 * 1000).toISOString(),
    },
  });
  let currentPayment = pending;
  const currentSubscription = { ...pending.subscription };
  const dateCalls = [];
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data, status: data.status ?? currentPayment.status };
    return { count: 1 };
  });
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data };
    return currentPayment;
  });
  mockPrisma.subscription.updateMany.mockImplementation(async ({ data }) => {
    Object.assign(currentSubscription, data);
    return { count: 1 };
  });
  mockPrisma.subscription.findUnique.mockImplementation(async () => currentSubscription);
  getFlutterwaveTransactionsByReference.mockImplementation(async ({ from, to, page }) => {
    dateCalls.push({ from, to, page });
    if (page === 1 && dateCalls.length === 1) {
      return { transactions: [{ id: 123, tx_ref: paymentProviderRef }], totalPages: 2 };
    }
    if (page === 2 || (page === 1 && dateCalls.length === 3)) {
      return { transactions: [{ id: 123, tx_ref: paymentProviderRef }], totalPages: page === 2 ? 2 : 1 };
    }
    return { transactions: [], totalPages: 0 };
  });
  getFlutterwaveTransactionByReference.mockRejectedValueOnce(Object.assign(
    new Error('No transaction was found for this id'),
    {
      originalHttpStatus: 400,
      providerMessage: 'No transaction was found for this id',
      transactionNotFound: true,
    },
  ));
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 123,
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: 'successful',
  });

  const result = await verifySubscriptionPayment({
    userId: seekerId,
    providerReference: paymentProviderRef,
    returnFailureState: true,
  });

  expect(result.payment.status).toBe('SUCCESSFUL');
  expect(verifyFlutterwaveTransaction).toHaveBeenCalledTimes(1);
  expect(dateCalls.length).toBeGreaterThan(3);
  for (const { from, to } of dateCalls) {
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
    expect(days).toBeLessThanOrEqual(30);
  }
  const windows = [...new Map(dateCalls.map(({ from, to }) => [`${from}:${to}`, { from, to }])).values()];
  expect(windows.length).toBe(3);
  for (let index = 1; index < windows.length; index += 1) {
    expect(Date.parse(`${windows[index].from}T00:00:00Z`) - Date.parse(`${windows[index - 1].to}T00:00:00Z`))
      .toBe(86_400_000);
  }
});

test('authentication errors are not mistaken for reference-not-found and never abandon the payment', async () => {
  const pending = pendingPayment({
    createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutExpiresAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
    },
  });
  createdPayment = pending;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => createdPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    createdPayment = { ...createdPayment, ...data, status: data.status ?? createdPayment.status };
    return { count: 1 };
  });
  getFlutterwaveTransactionByReference.mockRejectedValueOnce(Object.assign(
    new Error('No transaction was found for this id'),
    {
      originalHttpStatus: 401,
      providerMessage: 'No transaction was found for this id',
      transactionNotFound: false,
    },
  ));

  await expect(verifySubscriptionPayment({
    userId: seekerId,
    providerReference: paymentProviderRef,
    forceReferenceLookup: true,
  })).rejects.toMatchObject({ status: 503 });

  expect(getFlutterwaveTransactionsByReference).not.toHaveBeenCalled();
  expect(createdPayment.status).toBe('PENDING');
  expect(createdPayment.metadata.localResolution).not.toBe('CHECKOUT_ABANDONED');
});

test('multiple successful reference matches activate once and flag additional charges for review', async () => {
  const pending = pendingPayment({
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
    metadata: {
      ...pendingPayment().metadata,
      checkoutUrl: 'https://checkout.test',
      checkoutInitializationStartedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      checkoutExpiresAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
    },
  });
  let currentPayment = pending;
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data };
    return currentPayment;
  });
  getFlutterwaveTransactionsByReference.mockResolvedValue({
    transactions: [
      { id: 123, tx_ref: paymentProviderRef },
      { id: 124, tx_ref: paymentProviderRef },
    ],
    totalPages: 1,
  });
  getFlutterwaveTransactionByReference.mockRejectedValueOnce(Object.assign(
    new Error('reference endpoint not supported'),
    { originalHttpStatus: 404, referenceEndpointUnavailable: true },
  ));
  verifyFlutterwaveTransaction.mockImplementation(async (id) => ({
    id: Number(id),
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: 'successful',
  }));

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, returnFailureState: true });

  expect(response.status).toBe(200);
  expect(response.body.data).toMatchObject({
    manualReviewRequired: true,
    payment: {
      status: 'SUCCESSFUL',
      manualReviewRequired: true,
    },
    subscription: { status: 'ACTIVE' },
  });
  expect(currentPayment.metadata.manualReviewReason).toBe('MULTIPLE_PROVIDER_SUCCESSES');
  expect(currentPayment.metadata.additionalProviderTransactionIds).toEqual(['124']);
  expect(mockPrisma.subscription.updateMany).toHaveBeenCalledTimes(1);
});

test('verified cancelled payment returns a safe cancellation state without activating', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment());
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 123,
    tx_ref: paymentProviderRef,
    amount: 49,
    currency: 'NGN',
    status: 'cancelled',
  });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123', returnFailureState: true });

  expect(response.status).toBe(200);
  expect(response.body.data.cancelled).toBe(true);
  expect(response.body.data.failed).toBeUndefined();
  expect(response.body.data.failureType).toBe('cancelled');
  expect(response.body.data.payment.status).toBe('FAILED');
  expect(response.body.data.subscription.status).toBe('CANCELLED');
  expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      status: 'FAILED',
      metadata: expect.objectContaining({
        providerStatus: 'cancelled',
        verificationFailure: 'provider_payment_cancelled',
      }),
    }),
  }));
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'ACTIVE' }),
  }));
});

test('failed provider payment never activates the pending subscription', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue(pendingPayment());
  verifyFlutterwaveTransaction.mockResolvedValue({ id: 123, tx_ref: paymentProviderRef, amount: 49, currency: 'NGN', status: 'failed' });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123' });

  expect(response.status).toBe(422);
  expect(mockPrisma.subscription.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'ACTIVE' }),
  }));
});

test('concurrent verification requests can activate a pending subscription only once', async () => {
  const pending = pendingPayment();
  mockPrisma.payment.findFirst.mockResolvedValue(pending);
  let paymentSuccessful = false;
  mockPrisma.payment.findUnique.mockImplementation(async () => paymentSuccessful
    ? { ...pending, status: 'SUCCESSFUL', subscription: { ...pending.subscription, status: 'ACTIVE' } }
    : pending);
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    if (data.status === 'SUCCESSFUL') paymentSuccessful = true;
    return { ...pending, ...data, id: 'payment-1' };
  });
  let activationClaimed = false;
  mockPrisma.subscription.updateMany.mockImplementation(async () => {
    if (activationClaimed) {
      paymentSuccessful = true;
      return { count: 0 };
    }
    activationClaimed = true;
    return { count: 1 };
  });

  const sendVerification = () => request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123' });
  const responses = await Promise.all([sendVerification(), sendVerification()]);

  expect(responses.map(({ status }) => status)).toEqual([200, 200]);
  expect(mockPrisma.subscription.updateMany).toHaveBeenCalledTimes(1);
  expect(mockPrisma.payment.update).toHaveBeenCalledTimes(1);
  expect(responses.filter(({ body }) => body.data?.payment?.status === 'SUCCESSFUL')).toHaveLength(1);
});

test.each(['EXPIRED', 'CANCELLED', 'FAILED', 'ACTIVE'])('stale verification cannot activate a %s subscription', async (status) => {
  const subscription = {
    id: 'sub-1', userId: seekerId, planId, status, priceSnapshot: '49.00', currencySnapshot: 'NGN', billingIntervalSnapshot: 'MONTHLY',
    startDate: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000), endDate: new Date(Date.now() - 24 * 60 * 60 * 1000),
    createdAt: new Date(), updatedAt: new Date(), plan: subscriptionPlan, payments: [{ ...paymentRecord, status: 'PENDING' }],
  };
  mockPrisma.payment.findFirst.mockResolvedValue({ ...paymentRecord, status: 'PENDING', subscription });
  mockPrisma.payment.findUnique.mockResolvedValue({ ...paymentRecord, status: 'PENDING', subscription });
  mockPrisma.subscription.updateMany.mockResolvedValue({ count: 0 });

  const response = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123' });

  expect(response.status).toBe(409);
  expect(mockPrisma.payment.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCESSFUL' }) }));
});

test('duplicate verification is idempotent and does not create a second activation', async () => {
  mockPrisma.payment.findFirst.mockResolvedValue({ ...paymentRecord, transactionId: '123', status: 'SUCCESSFUL' });
  mockPrisma.subscription.findUnique.mockResolvedValue({ id: 'sub-1', status: 'ACTIVE', userId: seekerId, planId, priceSnapshot: '49.00', currencySnapshot: 'NGN', billingIntervalSnapshot: 'MONTHLY' });

  const first = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123' });

  const second = await request(app)
    .post('/api/seeker/subscriptions/verify')
    .set('Authorization', `Bearer ${token('SEEKER', seekerId)}`)
    .send({ providerReference: paymentProviderRef, transactionId: '123' });

  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(second.body.data.payment.status).toBe('SUCCESSFUL');
});
