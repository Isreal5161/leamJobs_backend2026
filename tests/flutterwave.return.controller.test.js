import { jest } from '@jest/globals';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_ISSUER = 'test-issuer';
process.env.JWT_AUDIENCE = 'test-audience';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.FRONTEND_URL_PROD = 'https://leamjobs.com';
process.env.FLUTTERWAVE_RETURN_URL = '';

const mockReconcileFlutterwaveReturn = jest.fn();
class MockFlutterwaveReturnError extends Error {
  constructor(message, status = 404) {
    super(message);
    this.name = 'FlutterwaveReturnError';
    this.status = status;
  }
}

jest.unstable_mockModule('../src/config/database.js', () => ({
  prisma: {},
  checkDatabaseHealth: jest.fn(),
}));
jest.unstable_mockModule('../src/services/flutterwaveReturn.service.js', () => ({
  FlutterwaveReturnError: MockFlutterwaveReturnError,
  reconcileFlutterwaveReturn: mockReconcileFlutterwaveReturn,
}));

const { buildFlutterwaveReturnUrl, verifyFlutterwaveReturnState } = await import('../src/utils/flutterwaveReturnUrl.js');
const { default: app } = await import('../src/app.js');

const providerReference = 'leamjobs_sub_123';
const callbackUrl = new URL(buildFlutterwaveReturnUrl(providerReference, 'https://leamjobs.com'));
const query = (overrides = {}) => ({
  providerReference,
  state: callbackUrl.searchParams.get('state'),
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockReconcileFlutterwaveReturn.mockResolvedValue({
    redirectPath: `/seeker/subscription/payment-result?providerReference=${providerReference}`,
  });
});

test('Flutterwave return callback verifies server-side and redirects without requiring a session', async () => {
  const response = await request(app)
    .get('/api/payments/flutterwave/return')
    .query(query({ status: 'cancelled', tx_ref: providerReference, transaction_id: '123' }));

  expect(response.status).toBe(303);
  expect(response.headers.location).toBe(`https://leamjobs.com/seeker/subscription/payment-result?providerReference=${providerReference}`);
  expect(mockReconcileFlutterwaveReturn).toHaveBeenCalledWith(expect.objectContaining({
    providerReference,
    transactionId: '123',
    returnStatus: 'cancelled',
  }));
});

test('Flutterwave return callback also accepts a browser with an existing session', async () => {
  const response = await request(app)
    .get('/api/payments/flutterwave/return')
    .set('Authorization', 'Bearer session-token')
    .query(query({ status: 'successful', tx_ref: providerReference }));

  expect(response.status).toBe(303);
  expect(mockReconcileFlutterwaveReturn).toHaveBeenCalledWith(expect.objectContaining({
    providerReference,
    transactionId: undefined,
  }));
});

test('Flutterwave return callback reconciles when the customer token has expired', async () => {
  const response = await request(app)
    .get('/api/payments/flutterwave/return')
    .set('Authorization', 'Bearer expired-or-invalid-token')
    .query(query({ status: 'failed', tx_ref: providerReference }));

  expect(response.status).toBe(303);
  expect(mockReconcileFlutterwaveReturn).toHaveBeenCalledWith(expect.objectContaining({
    providerReference,
    transactionId: undefined,
  }));
});

test('malformed or oversized transaction IDs fall back to reference reconciliation', async () => {
  const response = await request(app)
    .get('/api/payments/flutterwave/return')
    .query(query({ transaction_id: '9'.repeat(33) }));

  expect(response.status).toBe(303);
  expect(mockReconcileFlutterwaveReturn).toHaveBeenCalledWith(expect.objectContaining({
    providerReference,
    transactionId: undefined,
  }));
});

test('repeated public callbacks remain safe to reconcile idempotently', async () => {
  const callback = () => request(app)
    .get('/api/payments/flutterwave/return')
    .query(query({ status: 'cancelled', tx_ref: providerReference, transaction_id: '123' }));

  const responses = await Promise.all([callback(), callback()]);

  expect(responses.map(({ status }) => status)).toEqual([303, 303]);
  expect(mockReconcileFlutterwaveReturn).toHaveBeenCalledTimes(2);
});

test.each([
  ['missing reference', { providerReference: undefined }],
  ['invalid reference', { providerReference: 'other customer payment', state: '0'.repeat(64) }],
  ['reference mismatch', { tx_ref: 'leamjobs_sub_someone_else' }],
  ['missing callback signature', { state: undefined }],
  ['invalid callback signature', { state: '0'.repeat(64) }],
])('rejects a public callback with %s before looking up or reconciling payment', async (_label, overrides) => {
  const response = await request(app)
    .get('/api/payments/flutterwave/return')
    .query(query(overrides));

  expect(response.status).toBe(400);
  expect(mockReconcileFlutterwaveReturn).not.toHaveBeenCalled();
});

test('signed callback URLs bind the provider reference and use the public backend route', () => {
  expect(callbackUrl.origin).toBe('https://leamjobs.com');
  expect(callbackUrl.pathname).toBe('/api/payments/flutterwave/return');
  expect(callbackUrl.searchParams.get('providerReference')).toBe(providerReference);
  expect(verifyFlutterwaveReturnState(providerReference, callbackUrl.searchParams.get('state'))).toBe(true);
  expect(verifyFlutterwaveReturnState('leamjobs_sub_another', callbackUrl.searchParams.get('state'))).toBe(false);
});

test('public return callback is rate limited independently of user authentication', async () => {
  const responses = [];
  for (let attempt = 0; attempt < 70; attempt += 1) {
    responses.push(await request(app)
      .get('/api/payments/flutterwave/return')
      .query(query()));
  }

  expect(responses.some(({ status }) => status === 429)).toBe(true);
});
