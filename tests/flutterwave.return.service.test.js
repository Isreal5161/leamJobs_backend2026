import { jest } from '@jest/globals';

process.env.NODE_ENV = 'test';

const mockPrisma = { payment: { findUnique: jest.fn() } };
const mockReconcileFlutterwaveContractReturn = jest.fn();
const mockVerifySeekerSubscriptionPayment = jest.fn();
const mockRecordContractCancellationRequest = jest.fn();
const mockRecordSubscriptionCancellationRequest = jest.fn();

class MockContractNotFoundError extends Error {
  constructor() {
    super('Contract not found');
    this.name = 'ContractNotFoundError';
  }
}
class MockContractPaymentError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = 'ContractPaymentError';
    this.status = status;
  }
}
class MockSeekerSubscriptionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SeekerSubscriptionError';
    this.status = status;
  }
}

jest.unstable_mockModule('../src/config/database.js', () => ({ prisma: mockPrisma }));
jest.unstable_mockModule('../src/services/contractPayment.service.js', () => ({
  ContractNotFoundError: MockContractNotFoundError,
  ContractPaymentError: MockContractPaymentError,
  reconcileFlutterwaveContractReturn: mockReconcileFlutterwaveContractReturn,
  recordFlutterwaveContractCancellationRequest: mockRecordContractCancellationRequest,
}));
jest.unstable_mockModule('../src/services/seekerSubscription.service.js', () => ({
  SeekerSubscriptionError: MockSeekerSubscriptionError,
  verifySeekerSubscriptionPayment: mockVerifySeekerSubscriptionPayment,
  recordFlutterwaveSubscriptionCancellationRequest: mockRecordSubscriptionCancellationRequest,
}));

const { FlutterwaveReturnError, reconcileFlutterwaveReturn } = await import('../src/services/flutterwaveReturn.service.js');

const subscriptionPayment = (overrides = {}) => ({
  id: 'payment-subscription-1',
  userId: 'seeker-owner',
  subscriptionId: 'subscription-1',
  providerReference: 'leamjobs_sub_123',
  provider: 'FLUTTERWAVE',
  paymentType: 'SUBSCRIPTION',
  metadata: {},
  subscription: {
    id: 'subscription-1',
    userId: 'seeker-owner',
    plan: { key: 'PROFESSIONAL' },
  },
  escrow: null,
  ...overrides,
});

const contractPayment = (overrides = {}) => ({
  id: 'payment-contract-1',
  userId: 'employer-owner',
  subscriptionId: null,
  providerReference: 'leamjobs_contract_123',
  provider: 'FLUTTERWAVE',
  paymentType: 'CONTRACT_FUNDING',
  metadata: { returnPath: '/admin/contracts/payment-result?contractId=contract-1' },
  subscription: null,
  escrow: {
    freelanceContract: {
      contract: { id: 'contract-1', employerId: 'employer-owner' },
    },
  },
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockVerifySeekerSubscriptionPayment.mockResolvedValue({ payment: { status: 'PROCESSING' }, pending: true });
  mockReconcileFlutterwaveContractReturn.mockResolvedValue({ payment: { status: 'PROCESSING' }, pending: true });
  mockRecordContractCancellationRequest.mockResolvedValue({ recorded: true, newlyRecorded: false });
  mockRecordSubscriptionCancellationRequest.mockResolvedValue({ recorded: true, newlyRecorded: false });
});

test('subscription return reconciles as the stored owner even without a transaction ID', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue(subscriptionPayment());

  const result = await reconcileFlutterwaveReturn({
    providerReference: 'leamjobs_sub_123',
    requestId: 'request-1',
  });

  expect(result.redirectPath).toBe('/seeker/subscription/payment-result?providerReference=leamjobs_sub_123&plan=PROFESSIONAL');
  expect(mockVerifySeekerSubscriptionPayment).toHaveBeenCalledWith({
    userId: 'seeker-owner',
    providerReference: 'leamjobs_sub_123',
    transactionId: undefined,
    returnFailureState: true,
    recordCancelledPaymentForReview: true,
    forceReferenceLookup: true,
  });
});

test('cancelled subscription return records cancellation intent before immediate provider verification', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue(subscriptionPayment());
  mockRecordSubscriptionCancellationRequest.mockResolvedValue({ recorded: true, newlyRecorded: true });

  await reconcileFlutterwaveReturn({
    providerReference: 'leamjobs_sub_123',
    returnStatus: 'cancelled',
  });

  expect(mockRecordSubscriptionCancellationRequest).toHaveBeenCalledWith('payment-subscription-1');
  expect(mockVerifySeekerSubscriptionPayment).toHaveBeenCalledWith(expect.objectContaining({
    providerReference: 'leamjobs_sub_123',
    forceReferenceLookup: true,
    forceRetry: true,
  }));
});

test('subscription return verifies a supplied numeric transaction ID with Flutterwave', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue(subscriptionPayment());

  await reconcileFlutterwaveReturn({
    providerReference: 'leamjobs_sub_123',
    transactionId: '987654',
  });

  expect(mockVerifySeekerSubscriptionPayment).toHaveBeenCalledWith(expect.objectContaining({
    userId: 'seeker-owner',
    transactionId: '987654',
    forceReferenceLookup: false,
  }));
});

test('malformed provider transaction IDs fall back to verified reference lookup', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue(subscriptionPayment());

  await reconcileFlutterwaveReturn({
    providerReference: 'leamjobs_sub_123',
    transactionId: 'not-a-transaction-id',
  });

  expect(mockVerifySeekerSubscriptionPayment).toHaveBeenCalledWith(expect.objectContaining({
    transactionId: undefined,
    forceReferenceLookup: true,
  }));
});

test('contract return searches Flutterwave by reference if the callback has no transaction ID', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue(contractPayment());

  const result = await reconcileFlutterwaveReturn({ providerReference: 'leamjobs_contract_123' });

  expect(result.redirectPath).toBe('/admin/contracts/payment-result?contractId=contract-1&providerReference=leamjobs_contract_123');
  expect(mockReconcileFlutterwaveContractReturn).toHaveBeenCalledWith({
    providerReference: 'leamjobs_contract_123',
    transactionId: undefined,
  });
});

test('cancelled contract return records cancellation intent before immediate provider reconciliation', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue(contractPayment());
  mockRecordContractCancellationRequest.mockResolvedValue({ recorded: true, newlyRecorded: true });

  await reconcileFlutterwaveReturn({
    providerReference: 'leamjobs_contract_123',
    returnStatus: 'canceled',
  });

  expect(mockRecordContractCancellationRequest).toHaveBeenCalledWith('payment-contract-1');
  expect(mockReconcileFlutterwaveContractReturn).toHaveBeenCalledWith({
    providerReference: 'leamjobs_contract_123',
    transactionId: undefined,
    forceReconciliation: true,
  });
});

test('contract return verifies the provider transaction ID without trusting callback status', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue(contractPayment());

  await reconcileFlutterwaveReturn({
    providerReference: 'leamjobs_contract_123',
    transactionId: '123456',
  });

  expect(mockReconcileFlutterwaveContractReturn).toHaveBeenCalledWith({
    providerReference: 'leamjobs_contract_123',
    transactionId: '123456',
  });
});

test('invalid purpose, provider, or ownership bindings are rejected before verification', async () => {
  mockPrisma.payment.findUnique.mockResolvedValueOnce(contractPayment({ provider: 'PAYSTACK' }));
  await expect(reconcileFlutterwaveReturn({ providerReference: 'leamjobs_contract_123' }))
    .rejects.toBeInstanceOf(FlutterwaveReturnError);
  expect(mockReconcileFlutterwaveContractReturn).not.toHaveBeenCalled();

  mockPrisma.payment.findUnique.mockResolvedValueOnce(subscriptionPayment({
    subscription: { id: 'different-subscription', userId: 'another-seeker', plan: { key: 'PRO' } },
  }));
  await expect(reconcileFlutterwaveReturn({ providerReference: 'leamjobs_sub_123' }))
    .rejects.toBeInstanceOf(FlutterwaveReturnError);
  expect(mockVerifySeekerSubscriptionPayment).not.toHaveBeenCalled();
});

test('provider timeout errors leave the callback redirect available for later status checks', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue(subscriptionPayment());
  mockVerifySeekerSubscriptionPayment.mockRejectedValue(new MockSeekerSubscriptionError('temporarily unavailable', 503));

  const result = await reconcileFlutterwaveReturn({
    providerReference: 'leamjobs_sub_123',
    transactionId: '123456',
  });

  expect(result.redirectPath).toContain('/seeker/subscription/payment-result');
});
