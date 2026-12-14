import {
  createPaymentVerificationMismatch,
  createSafeReconciliationError,
  sanitizePaymentVerificationMismatches,
  sanitizeSafeReconciliationError,
} from '../src/utils/paymentReconciliationDiagnostics.js';

test('verification mismatch evidence exposes only bounded payment identifiers and amount/currency values', () => {
  expect(createPaymentVerificationMismatch({
    reason: 'AMOUNT_MISMATCH',
    providerReference: 'leamjobs_ref_1',
    transactionId: '12345',
    expectedAmount: '100.00',
    actualAmount: '99.00',
    expectedCurrency: 'ngn',
    actualCurrency: 'NGN',
  })).toEqual({
    reason: 'AMOUNT_MISMATCH',
    providerReference: 'leamjobs_ref_1',
    transactionId: '12345',
    expectedAmount: '100.00',
    actualAmount: '99.00',
    expectedCurrency: 'NGN',
    actualCurrency: 'NGN',
  });

  expect(createPaymentVerificationMismatch({
    reason: 'CURRENCY_MISMATCH',
    providerReference: 'ref',
    transactionId: '123',
    expectedAmount: '1e100',
    actualAmount: '123\nsecret',
    expectedCurrency: 'NGN',
    actualCurrency: 'not-a-currency',
  })).toMatchObject({
    expectedAmount: null,
    actualAmount: null,
    actualCurrency: null,
  });
});

test('provider reconciliation diagnostics retain safe error metadata without raw messages', () => {
  const rawError = Object.assign(new Error('secret response with account 123456789'), {
    name: 'FlutterwaveRequestError',
    status: 503,
    originalHttpStatus: 400,
    providerStatus: 'error',
    providerCode: 'FLW_BAD_REQUEST',
    providerMessage: null,
    outcomeUnknown: true,
  });

  const details = createSafeReconciliationError(rawError, new Date('2026-12-13T00:00:00.000Z'));

  expect(details).toEqual({
    category: 'FLUTTERWAVE_REQUEST_ERROR',
    httpStatus: 400,
    providerStatus: 'error',
    providerCode: 'FLW_BAD_REQUEST',
    providerMessage: null,
    outcomeUnknown: true,
    recordedAt: '2026-12-13T00:00:00.000Z',
  });
  expect(JSON.stringify(details)).not.toContain('secret');
  expect(JSON.stringify(details)).not.toContain('123456789');

  expect(createSafeReconciliationError(rawError, new Date('2026-12-13T00:00:00.000Z'), {
    operation: 'SUBSCRIPTION_REFERENCE_LOOKUP',
    retryClass: 'TRANSIENT',
  })).toMatchObject({
    operation: 'SUBSCRIPTION_REFERENCE_LOOKUP',
    retryClass: 'TRANSIENT',
  });
});

test('verification mismatch history is sanitized, deduplicated and bounded', () => {
  const mismatches = sanitizePaymentVerificationMismatches({
    verificationMismatches: Array.from({ length: 25 }, (_, index) => ({
      reason: 'AMOUNT_MISMATCH',
      providerReference: `ref_${index}`,
      transactionId: String(index + 1),
      expectedAmount: '100.00',
      actualAmount: '99.00',
      expectedCurrency: 'NGN',
      actualCurrency: 'NGN',
      rawProviderBody: 'private value',
    })),
    verificationMismatch: {
      reason: 'AMOUNT_MISMATCH',
      providerReference: 'ref_24',
      transactionId: '25',
      expectedAmount: '100.00',
      actualAmount: '99.00',
      expectedCurrency: 'NGN',
      actualCurrency: 'NGN',
    },
  });

  expect(mismatches).toHaveLength(20);
  expect(JSON.stringify(mismatches)).not.toContain('rawProviderBody');
  expect(JSON.stringify(mismatches)).not.toContain('private value');
});

test('admin reconciliation error projection rejects unrecognized or sensitive metadata', () => {
  expect(sanitizeSafeReconciliationError({
    category: 'UNSAFE',
    httpStatus: 700,
    providerStatus: 'successful with details',
    providerCode: 'secret token',
    outcomeUnknown: 'yes',
    rawResponse: { secret: true },
    recordedAt: 'not-a-date',
  })).toEqual({
    category: 'RECONCILIATION_ERROR',
    httpStatus: null,
    providerStatus: null,
    providerCode: null,
    providerMessage: null,
    outcomeUnknown: false,
    operation: null,
    retryClass: null,
    recordedAt: null,
  });

  expect(createSafeReconciliationError({
    name: 'FlutterwaveRequestError',
    providerCode: 'FLWSECK_TEST-SECRET',
  }).providerCode).toBeNull();
});
