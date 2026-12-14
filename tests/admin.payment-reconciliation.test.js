import { jest } from '@jest/globals';

const mockPaymentFindUnique = jest.fn();
const mockPaymentUpdateMany = jest.fn();
const mockQueryRaw = jest.fn();
const mockReconcileFlutterwaveContractReturn = jest.fn();
const mockVerifySeekerSubscriptionPayment = jest.fn();

jest.unstable_mockModule('../src/config/database.js', () => ({
  prisma: {
    payment: {
      findUnique: mockPaymentFindUnique,
      updateMany: mockPaymentUpdateMany,
    },
    $queryRaw: mockQueryRaw,
    $transaction: jest.fn(async (callback) => callback({
      payment: {
        findUnique: mockPaymentFindUnique,
        updateMany: mockPaymentUpdateMany,
      },
      $queryRaw: mockQueryRaw,
    })),
  },
}));
jest.unstable_mockModule('../src/services/contractPayment.service.js', () => ({
  reconcileFlutterwaveContractReturn: mockReconcileFlutterwaveContractReturn,
}));
jest.unstable_mockModule('../src/services/seekerSubscription.service.js', () => ({
  verifySeekerSubscriptionPayment: mockVerifySeekerSubscriptionPayment,
}));

const { AdminPaymentReconciliationError, reconcileAdminFlutterwavePayment } = await import('../src/services/adminPayments.service.js');

const storedPayment = (overrides = {}) => ({
  id: 'payment-1',
  provider: 'FLUTTERWAVE',
  paymentType: 'CONTRACT_FUNDING',
  providerReference: 'leamjobs_ref_1',
  transactionId: null,
  userId: 'owner-1',
  status: 'PROCESSING',
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPaymentUpdateMany.mockResolvedValue({ count: 1 });
  mockQueryRaw.mockResolvedValue([{ id: 'payment-1' }]);
  mockReconcileFlutterwaveContractReturn.mockResolvedValue({ pending: true });
  mockVerifySeekerSubscriptionPayment.mockResolvedValue({ pending: true });
  mockPaymentFindUnique
    .mockResolvedValueOnce(storedPayment())
    .mockResolvedValueOnce({
      id: 'payment-1',
      status: 'PROCESSING',
      transactionId: null,
      verifiedAt: null,
      metadata: { reconciliationAttemptCount: 1 },
    })
    .mockResolvedValueOnce({
      id: 'payment-1',
      status: 'PROCESSING',
      transactionId: null,
      verifiedAt: null,
      metadata: { reconciliationAttemptCount: 1 },
    });
});

test('admin reconciliation routes contract payments by the stored reference without trusting caller data', async () => {
  const result = await reconcileAdminFlutterwavePayment({ paymentId: 'payment-1', requestId: 'request-1' });

  expect(mockReconcileFlutterwaveContractReturn).toHaveBeenCalledWith({
    providerReference: 'leamjobs_ref_1',
    transactionId: undefined,
  });
  expect(result).toEqual({
    paymentId: 'payment-1',
    status: 'PROCESSING',
    transactionId: null,
    verifiedAt: null,
    localResolution: null,
    manualReviewRequired: false,
  });
});

test('admin reconciliation dispatches subscription payments to authoritative reference verification', async () => {
  mockPaymentFindUnique
    .mockReset()
    .mockResolvedValueOnce(storedPayment({ paymentType: 'SUBSCRIPTION', transactionId: '12345' }))
    .mockResolvedValueOnce({
      id: 'payment-1',
      status: 'SUCCESSFUL',
      transactionId: '12345',
      verifiedAt: new Date('2026-12-01T12:00:00.000Z'),
      metadata: { localResolution: 'CHECKOUT_ABANDONED', manualReviewRequired: true },
    })
    .mockResolvedValueOnce({
      id: 'payment-1',
      status: 'SUCCESSFUL',
      transactionId: '12345',
      verifiedAt: new Date('2026-12-01T12:00:00.000Z'),
      metadata: { localResolution: 'CHECKOUT_ABANDONED', manualReviewRequired: true },
    });

  const result = await reconcileAdminFlutterwavePayment({ paymentId: 'payment-1' });

  expect(mockVerifySeekerSubscriptionPayment).toHaveBeenCalledWith({
    userId: 'owner-1',
    providerReference: 'leamjobs_ref_1',
    transactionId: '12345',
    returnFailureState: true,
    recordCancelledPaymentForReview: true,
    forceReferenceLookup: false,
    forceReconciliation: true,
  });
  expect(result.localResolution).toBe('CHECKOUT_ABANDONED');
  expect(result.manualReviewRequired).toBe(true);
  expect(mockReconcileFlutterwaveContractReturn).not.toHaveBeenCalled();
});

test('admin reconciliation refuses missing, unrelated and non-Flutterwave payments', async () => {
  mockPaymentFindUnique.mockReset().mockResolvedValueOnce(null);
  await expect(reconcileAdminFlutterwavePayment({ paymentId: 'missing' }))
    .rejects.toMatchObject({ status: 404 });

  mockPaymentFindUnique.mockReset().mockResolvedValueOnce(storedPayment({ provider: 'PAYSTACK' }));
  await expect(reconcileAdminFlutterwavePayment({ paymentId: 'payment-1' }))
    .rejects.toBeInstanceOf(AdminPaymentReconciliationError);

  mockPaymentFindUnique.mockReset().mockResolvedValueOnce(storedPayment({ paymentType: 'OTHER' }));
  await expect(reconcileAdminFlutterwavePayment({ paymentId: 'payment-1' }))
    .rejects.toMatchObject({ status: 409 });
  expect(mockVerifySeekerSubscriptionPayment).not.toHaveBeenCalled();
  expect(mockReconcileFlutterwaveContractReturn).not.toHaveBeenCalled();
});
