import { jest } from '@jest/globals';
import { Prisma } from '@prisma/client';
import { validateContractPayment } from '../src/validators/contract.validation.js';

process.env.NODE_ENV = 'test';
process.env.PAYSTACK_SECRET_KEY = 'paystack-test-secret';
process.env.PAYSTACK_CONTRACT_CALLBACK_URL = 'https://api.test/api/payments/paystack/contract-return';
process.env.PAYSTACK_COLLECTION_ENABLED = 'false';
process.env.FRONTEND_URL = 'https://leamjobs.test';

const employerId = '11111111-1111-4111-8111-111111111111';
const adminEmployerId = '99999999-9999-4999-8999-999999999999';
const seekerId = '33333333-3333-4333-8333-333333333333';
const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const applicationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const secondApplicationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbc';
const contractId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const freelanceContractId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const escrowId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const paymentId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const providerReference = 'contract-job-reference';

const contractJobApplication = ({ status = 'SHORTLISTED', id = applicationId, selectedSeekerId = seekerId } = {}) => ({
  id,
  seekerId: selectedSeekerId,
  status,
  contract: null,
  job: {
    id: jobId,
    employerId,
    status: 'APPROVED',
    jobType: 'NORMAL_EMPLOYMENT',
    engagementType: 'CONTRACT',
    contractCompensation: {
      amount: new Prisma.Decimal('500000.00'),
      currency: 'NGN',
      duration: '30 days',
      startMode: 'SCHEDULED',
      scheduledStartDate: new Date('2026-10-01T00:00:00.000Z'),
      expectedCompletionDate: new Date('2026-10-31T00:00:00.000Z'),
    },
  },
});

const contractRecord = ({ status = 'PENDING', escrowStatus = 'UNFUNDED', amountValue = '500000.00', feePercentageValue = '5.00', legacyDeducted = false } = {}) => {
  const amount = new Prisma.Decimal(amountValue);
  const feePercentage = new Prisma.Decimal(feePercentageValue);
  const feeAmount = amount.mul(feePercentage).dividedBy(100).toDecimalPlaces(2);
  const seekerEntitlement = legacyDeducted ? amount.minus(feeAmount) : amount;
  return ({
  id: contractId,
  applicationId,
  jobId,
  employerId,
  seekerId,
  type: 'CONTRACT_PROJECT',
  status,
  startDate: new Date('2026-10-01T00:00:00.000Z'),
  expectedEndDate: new Date('2026-10-31T00:00:00.000Z'),
  createdAt: new Date('2026-09-11T10:00:00.000Z'),
  updatedAt: new Date('2026-09-11T10:00:00.000Z'),
  job: { id: jobId, title: 'Build company website' },
  employer: { id: employerId, firstName: 'Employer', lastName: 'One', email: 'employer@example.com' },
  seeker: { id: seekerId, firstName: 'Seeker', lastName: 'One' },
  freelanceDetails: {
    id: freelanceContractId,
    contractId,
    agreedAmount: amount,
    currency: 'NGN',
    platformFeePercentage: feePercentage,
    platformFeeAmount: feeAmount,
    seekerNetAmount: seekerEntitlement,
    employerConfirmedAt: null,
    seekerConfirmedAt: null,
    employerCompletionConfirmedAt: null,
    completionSubmittedAt: null,
    completionNote: null,
    workStatus: 'PENDING',
    escrow: {
      id: escrowId,
      grossAmount: amount,
      platformFeeAmount: feeAmount,
      seekerNetAmount: seekerEntitlement,
      currency: 'NGN',
      fundedAmount: escrowStatus === 'FUNDED' ? new Prisma.Decimal('500000.00') : new Prisma.Decimal('0.00'),
      releasedAmount: new Prisma.Decimal('0.00'),
      refundedAmount: new Prisma.Decimal('0.00'),
      status: escrowStatus,
      fundedAt: escrowStatus === 'FUNDED' ? new Date() : null,
      releaseEligibleAt: null,
      payments: escrowStatus === 'FUNDED' ? [{ id: paymentId, amount: new Prisma.Decimal('525000.00'), currency: 'NGN', status: 'SUCCESSFUL', paymentType: 'CONTRACT_FUNDING', verifiedAt: new Date(), createdAt: new Date() }] : [],
    },
  },
  });
};

const cancelledContractRecord = (application = {
  id: applicationId,
  jobId,
  seekerId,
  status: 'REJECTED',
}) => {
  const cancelledAt = new Date('2026-10-10T12:00:00.000Z');
  const contract = contractRecord({ status: 'CANCELLED', escrowStatus: 'CANCELLED' });
  return {
    ...contract,
    cancelledAt,
    applicationId: application.id,
    application,
    job: {
      id: jobId,
      employerId,
      title: 'Build company website',
      jobType: 'NORMAL_EMPLOYMENT',
      engagementType: 'CONTRACT',
    },
    disputes: [],
    ledgerEntries: [],
    freelanceDetails: {
      ...contract.freelanceDetails,
      workStatus: 'CANCELLED',
      completionSubmittedAt: null,
      employerConfirmedAt: null,
      seekerConfirmedAt: null,
      employerCompletionConfirmedAt: null,
      escrow: {
        ...contract.freelanceDetails.escrow,
        freelanceContractId: contract.id,
        status: 'CANCELLED',
        cancelledAt,
        refunds: [],
        disputes: [],
        ledgerEntries: [],
        payments: [],
      },
    },
  };
};

const payment = ({ status = 'PENDING', provider = 'FLUTTERWAVE', ...overrides } = {}) => ({
  id: paymentId,
  userId: employerId,
  escrowId,
  providerReference,
  transactionId: null,
  idempotencyKey: 'contract-job-payment-key',
  amount: new Prisma.Decimal('525000.00'),
  currency: 'NGN',
  status,
  paymentType: 'CONTRACT_FUNDING',
  provider,
  metadata: { contractId },
  verifiedAt: null,
  createdAt: new Date(),
  ...overrides,
});

const resolvedAbandonedPayment = (metadataOverrides = {}) => {
  const now = Date.now();
  const checkoutExpiresAt = now - 60 * 60 * 1000;
  const graceDeadline = checkoutExpiresAt;
  return payment({
    status: 'FAILED',
    createdAt: new Date(checkoutExpiresAt - 15 * 60 * 1000),
    metadata: {
      contractId,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(checkoutExpiresAt).toISOString(),
      cancellationRequestedAt: new Date(checkoutExpiresAt - 5 * 60 * 1000).toISOString(),
      cancellationProviderReconciliationPending: true,
      localResolution: 'CHECKOUT_ABANDONED',
      providerLookupResult: 'EMPTY',
      reconciliationSearchCompleteAt: new Date(graceDeadline + 60_000).toISOString(),
      abandonmentGraceElapsedAt: new Date(graceDeadline).toISOString(),
      ...metadataOverrides,
    },
  });
};

const paymentContractLookup = ({ provider = 'FLUTTERWAVE', paymentRecord = payment({ provider }) } = {}) => ({
  id: contractId,
  employerId,
  freelanceDetails: {
    currency: 'NGN',
    escrow: { id: escrowId, currency: 'NGN', payments: [paymentRecord] },
  },
});

const paymentStatusContract = ({ status, escrowStatus, paymentRecord = payment() } = {}) => {
  const resolvedStatus = status ?? (paymentRecord.status === 'SUCCESSFUL' ? 'ACTIVE' : 'PENDING');
  const resolvedEscrowStatus = escrowStatus ?? (paymentRecord.status === 'SUCCESSFUL' ? 'FUNDED' : 'UNFUNDED');
  const contract = contractRecord({ status: resolvedStatus, escrowStatus: resolvedEscrowStatus });
  contract.employerArchivedAt = null;
  contract.freelanceDetails.escrow.payments = [paymentRecord];
  return contract;
};

const mockPrisma = {
  application: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  contract: { create: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  freelanceContract: { update: jest.fn() },
  escrow: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  payment: { create: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  financialLedgerEntry: { createMany: jest.fn(), findFirst: jest.fn() },
  financialAuditLog: { findFirst: jest.fn() },
  dispute: { findFirst: jest.fn() },
  providerWebhookEvent: { findFirst: jest.fn() },
  wallet: { update: jest.fn(), upsert: jest.fn().mockResolvedValue({ id: 'usd-wallet', currency: 'USD' }) },
  platformFeeConfiguration: { findUnique: jest.fn() },
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
};
let storedPayment;

jest.unstable_mockModule('../src/config/database.js', () => ({ prisma: mockPrisma, checkDatabaseHealth: jest.fn() }));
jest.unstable_mockModule('../src/services/employerCandidates.service.js', () => ({
  getEmployerCandidateSubscriptionTiers: jest.fn(async () => new Map()),
}));
jest.unstable_mockModule('../src/services/notification.service.js', () => ({
  createNotification: jest.fn().mockResolvedValue({ id: 'notification-1' }),
}));
jest.unstable_mockModule('../src/services/flutterwave.service.js', () => ({
  FLUTTERWAVE_CHECKOUT_SESSION_MS: 15 * 60 * 1000,
  FLUTTERWAVE_CHECKOUT_SESSION_MINUTES: 15,
  sanitizeFlutterwaveProviderMessage: (value) => typeof value === 'string' ? value : null,
  getFlutterwaveTransactionByReference: jest.fn(),
  getFlutterwaveTransactionsByReference: jest.fn(),
  initializeFlutterwavePayment: jest.fn(),
  verifyFlutterwaveTransaction: jest.fn(),
}));
jest.unstable_mockModule('../src/services/paystack.service.js', () => ({
  initializePaystackPayment: jest.fn(),
  isPaystackConfigured: jest.fn(() => true),
  verifyPaystackTransaction: jest.fn(),
}));

const {
  listEmployerApplications,
  selectContractJobApplication,
  updateEmployerApplicationStatus,
} = await import('../src/services/employerApplications.service.js');
const {
  getFlutterwaveTransactionByReference,
  getFlutterwaveTransactionsByReference,
  initializeFlutterwavePayment,
  verifyFlutterwaveTransaction,
} = await import('../src/services/flutterwave.service.js');
const { initializePaystackPayment, isPaystackConfigured, verifyPaystackTransaction } = await import('../src/services/paystack.service.js');
const { getEmployerCandidateSubscriptionTiers } = await import('../src/services/employerCandidates.service.js');
const { createNotification } = await import('../src/services/notification.service.js');
const { env } = await import('../src/config/env.js');
const {
  cancelEmployerContractPayment,
  getEmployerContractPaymentStatus,
  getPaystackContractReturnUrl,
  initializeContractPayment,
  processPendingContractPaymentReconciliation,
  verifyContractPayment,
} = await import('../src/services/contractPayment.service.js');

beforeEach(() => {
  jest.resetAllMocks();
  getEmployerCandidateSubscriptionTiers.mockImplementation(async () => new Map());
  createNotification.mockResolvedValue({ id: 'notification-1' });
  env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED = true;
  env.LEAMJOBS_FREELANCE_CONTRACT_FUNDING_ENABLED = true;
  env.LEAMJOBS_FREELANCE_ESCROW_RELEASE_ENABLED = true;
  env.LEAMJOBS_FREELANCE_WITHDRAWALS_ENABLED = true;
  env.PAYSTACK_COLLECTION_ENABLED = false;
  env.PAYSTACK_CONTRACT_CALLBACK_URL = process.env.PAYSTACK_CONTRACT_CALLBACK_URL;
  isPaystackConfigured.mockReturnValue(true);
  storedPayment = null;
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(mockPrisma));
  mockPrisma.$queryRaw.mockResolvedValue([{ id: applicationId }]);
  mockPrisma.platformFeeConfiguration.findUnique.mockResolvedValue({ percentage: new Prisma.Decimal('5.00'), isActive: true });
  mockPrisma.contract.create.mockResolvedValue({ id: contractId });
  mockPrisma.escrow.create.mockResolvedValue({ id: escrowId, status: 'UNFUNDED' });
  mockPrisma.application.update.mockResolvedValue({});
  mockPrisma.contract.findUnique.mockResolvedValue(contractRecord());
  mockPrisma.contract.findFirst.mockResolvedValue(null);
  mockPrisma.contract.findMany.mockResolvedValue([]);
  mockPrisma.payment.findFirst.mockResolvedValue(null);
  mockPrisma.payment.findMany.mockResolvedValue([]);
  mockPrisma.financialLedgerEntry.findFirst.mockResolvedValue(null);
  mockPrisma.financialAuditLog.findFirst.mockResolvedValue(null);
  mockPrisma.dispute.findFirst.mockResolvedValue(null);
  mockPrisma.providerWebhookEvent.findFirst.mockResolvedValue(null);
  mockPrisma.payment.create.mockImplementation(async ({ data }) => {
    storedPayment = { ...payment(), ...data };
    return storedPayment;
  });

  mockPrisma.payment.findUnique.mockImplementation(async () => storedPayment ?? payment());
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    storedPayment = { ...(storedPayment ?? payment()), ...data };
    return storedPayment;
  });
  mockPrisma.payment.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.escrow.findUnique.mockResolvedValue({ id: escrowId, status: 'UNFUNDED', currency: 'NGN', grossAmount: new Prisma.Decimal('500000.00'), platformFeeAmount: new Prisma.Decimal('25000.00'), seekerNetAmount: new Prisma.Decimal('500000.00') });
  mockPrisma.escrow.update.mockResolvedValue({});
  mockPrisma.contract.update.mockResolvedValue({});
  mockPrisma.application.updateMany.mockResolvedValue({ count: 1 });
  initializeFlutterwavePayment.mockImplementation(async ({ txRef }) => ({ checkoutUrl: 'https://checkout.test', providerReference: txRef }));
  getFlutterwaveTransactionByReference.mockRejectedValue(Object.assign(
    new Error('reference endpoint not supported'),
    { originalHttpStatus: 404, referenceEndpointUnavailable: true },
  ));
  getFlutterwaveTransactionByReference.mockResolvedValue({ transactions: [], totalPages: 0 });
  getFlutterwaveTransactionsByReference.mockResolvedValue({ transactions: [], totalPages: 1 });
  verifyFlutterwaveTransaction.mockResolvedValue({ id: 456789, tx_ref: providerReference, amount: 525000, currency: 'NGN', status: 'successful' });
  initializePaystackPayment.mockImplementation(async ({ reference }) => ({ checkoutUrl: 'https://checkout.paystack.test', providerReference: reference }));
  verifyPaystackTransaction.mockResolvedValue({ id: 456789, reference: providerReference, amount: 52500000, currency: 'NGN', status: 'success' });
});

const configureFreelanceReplacement = (cancelled) => {
  const replacementSeekerId = '33333333-3333-4333-8333-333333333334';
  mockPrisma.application.findFirst
    .mockResolvedValueOnce({
      id: secondApplicationId,
      contract: null,
      job: { jobType: 'FREELANCE_PROJECT', engagementType: 'FREELANCE' },
    })
    .mockResolvedValueOnce({
      id: secondApplicationId,
      jobId,
      seekerId: replacementSeekerId,
      status: 'APPLIED',
      contract: null,
      seeker: { id: replacementSeekerId },
      job: {
        id: jobId,
        employerId,
        jobType: 'FREELANCE_PROJECT',
        engagementType: 'FREELANCE',
        status: 'APPROVED',
        freelanceCompensation: { projectAmount: new Prisma.Decimal('500000.00'), currency: 'NGN' },
      },
    })
    .mockResolvedValueOnce(null);
  mockPrisma.contract.findMany.mockResolvedValueOnce([cancelled]);
  return replacementSeekerId;
};

test('contract funding fails closed before opening a transaction or calling a provider', async () => {
  env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED = false;

  await expect(initializeContractPayment({ contractId, employerId, idempotencyKey: 'blocked-funding' }))
    .rejects.toMatchObject({ status: 503 });

  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
  expect(initializePaystackPayment).not.toHaveBeenCalled();
});

test('contract selection creates protected engagement and leaves application payment pending', async () => {
  mockPrisma.application.findFirst.mockResolvedValue(contractJobApplication());
  const result = await selectContractJobApplication(employerId, jobId, applicationId);

  expect(mockPrisma.contract.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: 'CONTRACT_PROJECT', status: 'PENDING' }) }));
  expect(mockPrisma.contract.create.mock.calls[0][0].data.freelanceDetails.create).toEqual(expect.objectContaining({
    agreedAmount: new Prisma.Decimal('500000.00'),
    platformFeePercentage: new Prisma.Decimal('5.00'),
    platformFeeAmount: new Prisma.Decimal('25000.00'),
    seekerNetAmount: new Prisma.Decimal('500000.00'),
  }));
  expect(mockPrisma.escrow.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      freelanceContractId: contractId,
      grossAmount: new Prisma.Decimal('500000.00'),
      platformFeeAmount: new Prisma.Decimal('25000.00'),
      seekerNetAmount: new Prisma.Decimal('500000.00'),
      status: 'UNFUNDED',
    }),
  }));
  expect(mockPrisma.application.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'PAYMENT_PENDING' } }));
  expect(result.status).toBe('PAYMENT_PENDING');
});

test('a changed admin percentage is snapshotted for new contracts and does not reprice an existing contract', async () => {
  mockPrisma.application.findFirst.mockResolvedValue(contractJobApplication());
  mockPrisma.platformFeeConfiguration.findUnique.mockResolvedValueOnce({ percentage: new Prisma.Decimal('7.50'), isActive: true });

  await selectContractJobApplication(employerId, jobId, applicationId);

  expect(mockPrisma.contract.create.mock.calls[0][0].data.freelanceDetails.create).toEqual(expect.objectContaining({
    platformFeePercentage: new Prisma.Decimal('7.50'),
    platformFeeAmount: new Prisma.Decimal('37500.00'),
    seekerNetAmount: new Prisma.Decimal('500000.00'),
  }));

  mockPrisma.contract.findUnique.mockResolvedValue(contractRecord());
  mockPrisma.platformFeeConfiguration.findUnique.mockResolvedValue({ percentage: new Prisma.Decimal('10.00'), isActive: true });
  await initializeContractPayment({ contractId, employerId, idempotencyKey: 'existing-snapshot-key' });

  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ amount: new Prisma.Decimal('525000.00') }),
  }));
  expect(mockPrisma.platformFeeConfiguration.findUnique).toHaveBeenCalledTimes(1);
});

test('contract selection rejects a non-owned application', async () => {
  mockPrisma.application.findFirst.mockResolvedValue(null);
  await expect(selectContractJobApplication(employerId, jobId, applicationId)).rejects.toMatchObject({ status: 404 });
  expect(mockPrisma.contract.create).not.toHaveBeenCalled();
});

test('an archived cancelled Contract Job ignores an unrelated employer orphan payment in the list and selection', async () => {
  const cancelled = cancelledContractRecord();
  cancelled.employerArchivedAt = new Date('2026-10-11T12:00:00.000Z');
  mockPrisma.payment.findFirst.mockImplementation(async ({ where }) => (
    where.OR?.some((condition) => condition.userId === employerId)
      ? { id: 'unrelated-orphan-payment' }
      : null
  ));
  mockPrisma.application.findMany.mockResolvedValue([{
    id: applicationId,
    jobId,
    status: 'REJECTED',
    createdAt: new Date('2026-10-10T11:00:00.000Z'),
    updatedAt: new Date('2026-10-10T12:00:00.000Z'),
    contract: cancelled,
    seeker: {
      id: seekerId,
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: null,
      seekerProfile: { skills: [], availability: 'NOT_AVAILABLE' },
    },
    job: { id: jobId, title: 'Build company website', employerId, skills: [] },
  }]);
  mockPrisma.application.count.mockResolvedValue(1);

  const list = await listEmployerApplications(employerId, jobId);

  expect(list.applications).toHaveLength(1);
  expect(list.applications[0]).toMatchObject({
    id: applicationId,
    contractId,
    contractStatus: 'CANCELLED',
    blocksSelection: false,
    availableActions: { cancel: false },
  });
  expect(mockPrisma.payment.findFirst).toHaveBeenCalledWith({
    where: { OR: [
      { metadata: { path: ['contractId'], equals: contractId } },
      { providerReference: { startsWith: `leamjobs_${contractId}_` } },
      { escrowId },
    ] },
    select: { id: true },
  });

  const replacementApplicationId = secondApplicationId;
  const replacementSeekerId = '33333333-3333-4333-8333-333333333334';
  const newContractId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccd';
  mockPrisma.application.findFirst.mockResolvedValueOnce(contractJobApplication({
    id: replacementApplicationId,
    selectedSeekerId: replacementSeekerId,
  }));
  mockPrisma.contract.findMany.mockResolvedValueOnce([cancelled]);
  mockPrisma.contract.create.mockResolvedValueOnce({ id: newContractId });

  const selection = await selectContractJobApplication(employerId, jobId, replacementApplicationId);

  expect(selection).toEqual({
    contractId: newContractId,
    applicationId: replacementApplicationId,
    status: 'PAYMENT_PENDING',
  });
  expect(mockPrisma.contract.findMany).toHaveBeenCalledWith(expect.objectContaining({
    select: expect.objectContaining({
      completedAt: true,
      endedAt: true,
      job: { select: { id: true, employerId: true, jobType: true, engagementType: true } },
      freelanceDetails: {
        select: expect.objectContaining({
          completionSubmittedAt: true,
          employerConfirmedAt: true,
          seekerConfirmedAt: true,
          employerCompletionConfirmedAt: true,
        }),
      },
    }),
  }));
  expect(mockPrisma.contract.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      applicationId: replacementApplicationId,
      jobId,
      employerId,
      seekerId: replacementSeekerId,
      type: 'CONTRACT_PROJECT',
    }),
  }));
  expect(newContractId).not.toBe(cancelled.id);
  expect(mockPrisma.contract.update).not.toHaveBeenCalled();
});

test('a cancelled freelance selection permits a separate replacement contract', async () => {
  const cancelled = cancelledContractRecord();
  cancelled.employerArchivedAt = new Date('2026-10-11T12:00:00.000Z');
  cancelled.type = 'FREELANCE_PROJECT';
  cancelled.job = { ...cancelled.job, jobType: 'FREELANCE_PROJECT', engagementType: 'FREELANCE' };
  mockPrisma.payment.findFirst.mockImplementation(async ({ where }) => (
    where.OR?.some((condition) => condition.userId === employerId)
      ? { id: 'unrelated-orphan-payment' }
      : null
  ));
  mockPrisma.application.findMany.mockResolvedValue([{
    id: applicationId,
    jobId,
    status: 'REJECTED',
    createdAt: new Date('2026-10-10T11:00:00.000Z'),
    updatedAt: new Date('2026-10-10T12:00:00.000Z'),
    contract: cancelled,
    seeker: {
      id: seekerId,
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: null,
      seekerProfile: { skills: [], availability: 'NOT_AVAILABLE' },
    },
    job: { id: jobId, title: 'Freelance Engineer', employerId, skills: [] },
  }]);
  mockPrisma.application.count.mockResolvedValue(1);
  const list = await listEmployerApplications(employerId, jobId);
  expect(list.applications[0]).toMatchObject({
    id: applicationId,
    contractId,
    contractStatus: 'CANCELLED',
    blocksSelection: false,
  });

  const replacementSeekerId = '33333333-3333-4333-8333-333333333334';
  const newContractId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccce';
  configureFreelanceReplacement(cancelled);
  mockPrisma.contract.create.mockResolvedValueOnce({ id: newContractId });
  mockPrisma.application.update.mockResolvedValueOnce({
    id: secondApplicationId,
    jobId,
    status: 'ACCEPTED',
    contract: { id: newContractId },
    seeker: {
      id: replacementSeekerId,
      firstName: 'Grace',
      lastName: 'Hopper',
      seekerProfile: { skills: [] },
    },
    job: { id: jobId, title: 'Freelance Engineer', skills: [] },
  });

  await updateEmployerApplicationStatus(employerId, jobId, secondApplicationId, 'ACCEPTED');

  expect(mockPrisma.contract.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      applicationId: secondApplicationId,
      jobId,
      employerId,
      seekerId: replacementSeekerId,
      type: 'FREELANCE_PROJECT',
    }),
  }));
  expect(newContractId).not.toBe(cancelled.id);
  expect(mockPrisma.contract.update).not.toHaveBeenCalled();
  expect(mockPrisma.payment.findFirst).toHaveBeenCalledWith({
    where: { OR: [
      { metadata: { path: ['contractId'], equals: contractId } },
      { providerReference: { startsWith: `leamjobs_${contractId}_` } },
      { escrowId },
    ] },
    select: { id: true },
  });
  expect(mockPrisma.contract.findMany).toHaveBeenCalledWith(expect.objectContaining({
    select: expect.objectContaining({
      type: true,
      jobId: true,
      seekerId: true,
      freelanceDetails: {
        select: expect.objectContaining({
          escrow: { select: expect.objectContaining({ id: true }) },
        }),
      },
    }),
  }));
});

test.each([
  ['contract metadata', { metadata: { path: ['contractId'], equals: contractId } }],
  ['escrow relationship', { escrowId }],
])('a cancelled Contract Job with a linked %s payment still blocks replacement selection', async (_label, paymentWhere) => {
  const cancelled = cancelledContractRecord();
  mockPrisma.application.findFirst.mockResolvedValueOnce(contractJobApplication({
    id: secondApplicationId,
    selectedSeekerId: '33333333-3333-4333-8333-333333333334',
  }));
  mockPrisma.contract.findMany.mockResolvedValueOnce([cancelled]);
  mockPrisma.payment.findFirst.mockResolvedValueOnce({ id: 'linked-payment' });

  await expect(selectContractJobApplication(employerId, jobId, secondApplicationId))
    .rejects.toMatchObject({ status: 409 });

  const queriedPaymentHistory = mockPrisma.payment.findFirst.mock.calls[0][0].where.OR;
  expect(queriedPaymentHistory).toContainEqual(paymentWhere);
  expect(mockPrisma.contract.create).not.toHaveBeenCalled();
});

test.each([
  ['unsafe escrow status', (contract) => {
    contract.freelanceDetails.escrow.status = 'UNFUNDED';
    contract.freelanceDetails.escrow.cancelledAt = null;
  }],
  ['contract dispute', (contract) => { contract.disputes = [{ id: 'dispute-1' }]; }],
  ['contract ledger activity', (contract) => { contract.ledgerEntries = [{ id: 'ledger-1' }]; }],
])('a cancelled Contract Job with %s still blocks replacement selection', async (_label, makeUnsafe) => {
  const cancelled = cancelledContractRecord();
  makeUnsafe(cancelled);
  mockPrisma.application.findFirst.mockResolvedValueOnce(contractJobApplication({
    id: secondApplicationId,
    selectedSeekerId: '33333333-3333-4333-8333-333333333334',
  }));
  mockPrisma.contract.findMany.mockResolvedValueOnce([cancelled]);
  if (cancelled.disputes.length) mockPrisma.dispute.findFirst.mockResolvedValueOnce({ id: 'dispute-1' });
  if (cancelled.ledgerEntries.length) mockPrisma.financialLedgerEntry.findFirst.mockResolvedValueOnce({ id: 'ledger-1' });

  await expect(selectContractJobApplication(employerId, jobId, secondApplicationId))
    .rejects.toMatchObject({ status: 409 });

  expect(mockPrisma.contract.create).not.toHaveBeenCalled();
});

test('a cancelled Freelance Job with linked escrow payment history blocks replacement selection', async () => {
  const cancelled = cancelledContractRecord();
  cancelled.type = 'FREELANCE_PROJECT';
  cancelled.job = { ...cancelled.job, jobType: 'FREELANCE_PROJECT', engagementType: 'FREELANCE' };
  cancelled.freelanceDetails.escrow.payments = [{ status: 'PENDING' }];
  configureFreelanceReplacement(cancelled);
  mockPrisma.payment.findFirst.mockImplementation(async ({ where }) => (
    where.OR?.some((condition) => condition.escrowId === escrowId)
      ? { id: 'escrow-linked-payment' }
      : null
  ));
  mockPrisma.application.findMany.mockResolvedValue([{
    id: applicationId,
    jobId,
    status: 'REJECTED',
    contract: cancelled,
    seeker: { id: seekerId, seekerProfile: { skills: [], availability: 'NOT_AVAILABLE' } },
    job: { id: jobId, title: 'Freelance Engineer', employerId, skills: [] },
  }]);
  mockPrisma.application.count.mockResolvedValue(1);

  const list = await listEmployerApplications(employerId, jobId);
  expect(list.applications[0].blocksSelection).toBe(true);

  await expect(updateEmployerApplicationStatus(employerId, jobId, secondApplicationId, 'ACCEPTED'))
    .rejects.toMatchObject({ status: 409, publicCode: 'FREELANCE_SELECTION_PAYMENT_PENDING' });

  expect(mockPrisma.payment.findFirst.mock.calls[0][0].where.OR).toContainEqual({ escrowId });
  expect(mockPrisma.contract.create).not.toHaveBeenCalled();
});

test.each([
  ['unsafe escrow status', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.status = 'UNFUNDED';
    contract.freelanceDetails.escrow.cancelledAt = null;
  } }],
  ['funded amount', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.fundedAmount = new Prisma.Decimal('1.00');
  } }],
  ['released amount', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.releasedAmount = new Prisma.Decimal('1.00');
  } }],
  ['refunded amount', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.refundedAmount = new Prisma.Decimal('1.00');
  } }],
  ['funding timestamp', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.fundedAt = new Date('2026-10-10T12:00:00.000Z');
  } }],
  ['release timestamp', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.releasedAt = new Date('2026-10-10T12:00:00.000Z');
  } }],
  ['release-eligible timestamp', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.releaseEligibleAt = new Date('2026-10-10T12:00:00.000Z');
  } }],
  ['escrow refund record', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.refunds = [{ id: 'refund-1' }];
  } }],
  ['escrow dispute record', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.disputes = [{ id: 'dispute-1' }];
  } }],
  ['escrow ledger entry', { addHistory: (contract) => {
    contract.freelanceDetails.escrow.ledgerEntries = [{ id: 'ledger-1' }];
  } }],
  ['contract dispute record', {
    addHistory: (contract) => { contract.disputes = [{ id: 'dispute-1' }]; },
    historyType: 'dispute',
  }],
  ['contract ledger entry', {
    addHistory: (contract) => { contract.ledgerEntries = [{ id: 'ledger-1' }]; },
    historyType: 'ledger',
  }],
  ['contract financial audit record', { addHistory: () => {}, historyType: 'audit' }],
])('freelance reselection remains blocked by %s', async (_label, { addHistory, historyType }) => {
  const cancelled = cancelledContractRecord();
  cancelled.type = 'FREELANCE_PROJECT';
  cancelled.job = { ...cancelled.job, jobType: 'FREELANCE_PROJECT', engagementType: 'FREELANCE' };
  addHistory(cancelled);
  if (historyType === 'dispute') mockPrisma.dispute.findFirst.mockResolvedValue({ id: 'dispute-1' });
  if (historyType === 'ledger') mockPrisma.financialLedgerEntry.findFirst.mockResolvedValue({ id: 'ledger-1' });
  if (historyType === 'audit') mockPrisma.financialAuditLog.findFirst.mockResolvedValue({ id: 'audit-1' });
  mockPrisma.application.findMany.mockResolvedValue([{
    id: applicationId,
    jobId,
    status: 'REJECTED',
    contract: cancelled,
    seeker: { id: seekerId, seekerProfile: { skills: [], availability: 'NOT_AVAILABLE' } },
    job: { id: jobId, title: 'Freelance Engineer', employerId, skills: [] },
  }]);
  mockPrisma.application.count.mockResolvedValue(1);

  const list = await listEmployerApplications(employerId, jobId);
  expect(list.applications[0].blocksSelection).toBe(true);

  configureFreelanceReplacement(cancelled);
  await expect(updateEmployerApplicationStatus(employerId, jobId, secondApplicationId, 'ACCEPTED'))
    .rejects.toMatchObject({ status: 409 });

  expect(mockPrisma.contract.create).not.toHaveBeenCalled();
});

test('freelance reselection remains blocked by a contract-linked payment without an escrow', async () => {
  const cancelled = cancelledContractRecord();
  cancelled.type = 'FREELANCE_PROJECT';
  cancelled.job = { ...cancelled.job, jobType: 'FREELANCE_PROJECT', engagementType: 'FREELANCE' };
  cancelled.freelanceDetails.escrow = null;
  mockPrisma.payment.findMany.mockResolvedValueOnce([{
    id: 'unescrowed-contract-payment',
    status: 'PROCESSING',
    escrowId: null,
    providerReference: `leamjobs_${contractId}_attempt`,
  }]);
  mockPrisma.payment.findFirst.mockResolvedValueOnce({ id: 'unescrowed-contract-payment' });
  configureFreelanceReplacement(cancelled);

  await expect(updateEmployerApplicationStatus(employerId, jobId, secondApplicationId, 'ACCEPTED'))
    .rejects.toMatchObject({ status: 409, publicCode: 'FREELANCE_SELECTION_PAYMENT_PENDING' });

  expect(mockPrisma.contract.create).not.toHaveBeenCalled();
});

test('second Contract Job candidate selection fails before creating another engagement', async () => {
  mockPrisma.application.findFirst.mockResolvedValueOnce(contractJobApplication());
  await selectContractJobApplication(employerId, jobId, applicationId);

  const contractCreateCount = mockPrisma.contract.create.mock.calls.length;
  const escrowCreateCount = mockPrisma.escrow.create.mock.calls.length;
  mockPrisma.application.findFirst.mockResolvedValueOnce(contractJobApplication({ id: secondApplicationId, selectedSeekerId: '33333333-3333-4333-8333-333333333334' }));
  mockPrisma.contract.findMany.mockResolvedValueOnce([
    {
      id: contractId,
      applicationId,
      status: 'PENDING',
      cancelledAt: null,
      application: { status: 'PAYMENT_PENDING' },
      disputes: [],
      ledgerEntries: [],
      freelanceDetails: {
        workStatus: 'PENDING',
        escrow: {
          id: escrowId,
          status: 'UNFUNDED',
          fundedAmount: new Prisma.Decimal('0.00'),
          releasedAmount: new Prisma.Decimal('0.00'),
          refundedAmount: new Prisma.Decimal('0.00'),
          fundedAt: null,
          releasedAt: null,
          cancelledAt: null,
          releaseEligibleAt: null,
          refunds: [],
          disputes: [],
          ledgerEntries: [],
          payments: [],
        },
      },
    },
  ]);

  await expect(selectContractJobApplication(employerId, jobId, secondApplicationId)).rejects.toMatchObject({
    status: 409,
    message: 'Another candidate has already been selected for this job.',
  });
  expect(mockPrisma.contract.create).toHaveBeenCalledTimes(contractCreateCount);
  expect(mockPrisma.escrow.create).toHaveBeenCalledTimes(escrowCreateCount);
});

test('simultaneous Contract Job selections serialize to one selected candidate', async () => {
  const applications = {
    [applicationId]: contractJobApplication(),
    [secondApplicationId]: contractJobApplication({ id: secondApplicationId, selectedSeekerId: '33333333-3333-4333-8333-333333333334' }),
  };
  let selectedApplicationId = null;
  let transactionTail = Promise.resolve();
  mockPrisma.$transaction.mockImplementation((callback) => {
    const transaction = transactionTail.then(() => callback(mockPrisma));
    transactionTail = transaction.catch(() => undefined);
    return transaction;
  });
  mockPrisma.application.findFirst.mockImplementation(async ({ where }) => applications[where.id]);
  mockPrisma.contract.findMany.mockImplementation(async () => selectedApplicationId ? [{
    id: contractId,
    applicationId: selectedApplicationId,
    status: 'PENDING',
    cancelledAt: null,
    application: { status: 'PAYMENT_PENDING' },
    disputes: [],
    ledgerEntries: [],
    freelanceDetails: {
      workStatus: 'PENDING',
      escrow: {
        id: escrowId,
        status: 'UNFUNDED',
        fundedAmount: new Prisma.Decimal('0.00'),
        releasedAmount: new Prisma.Decimal('0.00'),
        refundedAmount: new Prisma.Decimal('0.00'),
        fundedAt: null,
        releasedAt: null,
        cancelledAt: null,
        releaseEligibleAt: null,
        refunds: [],
        disputes: [],
        ledgerEntries: [],
        payments: [],
      },
    },
  }] : []);
  mockPrisma.contract.findFirst.mockImplementation(async () => selectedApplicationId ? { id: contractId, applicationId: selectedApplicationId } : null);
  mockPrisma.contract.create.mockImplementation(async ({ data }) => {
    selectedApplicationId = data.applicationId;
    return { id: contractId };
  });

  const results = await Promise.allSettled([
    selectContractJobApplication(employerId, jobId, applicationId),
    selectContractJobApplication(employerId, jobId, secondApplicationId),
  ]);

  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
  expect(mockPrisma.contract.create).toHaveBeenCalledTimes(1);
  expect(mockPrisma.escrow.create).toHaveBeenCalledTimes(1);
  expect(selectedApplicationId).toBeTruthy();
});

test('generic ACCEPTED status cannot bypass Contract Job payment selection', async () => {
  mockPrisma.application.findFirst
    .mockResolvedValueOnce({ id: applicationId })
    .mockResolvedValueOnce(contractJobApplication());

  await expect(updateEmployerApplicationStatus(employerId, jobId, applicationId, 'ACCEPTED'))
    .rejects.toMatchObject({ status: 409 });
  expect(mockPrisma.application.update).not.toHaveBeenCalled();
  expect(mockPrisma.contract.create).not.toHaveBeenCalled();
});

test('contract payment initialization uses the snapshot amount and does not use a separate escrow system', async () => {
  const result = await initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'contract-job-payment-key',
    amount: 100000,
    percentage: 1,
    total: 100000,
  });
  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: new Prisma.Decimal('525000.00'), currency: 'NGN', paymentType: 'CONTRACT_FUNDING' }) }));
  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({ amount: '525000.00', currency: 'NGN' }));
  expect(initializeFlutterwavePayment.mock.calls[0][0].meta).toEqual(expect.objectContaining({ projectAmount: '500000.00', platformFeeAmount: '25000.00' }));
  expect(result.fundingBreakdown).toEqual({
    projectAmount: '500000.00',
    fundingPercentage: '5.00',
    fundingCharge: '25000.00',
    totalEmployerPayment: '525000.00',
    seekerEntitlement: '500000.00',
    currency: 'NGN',
  });
  expect(result.payment.checkoutUrl).toBe('https://checkout.test');
});

test('freelance project payment initialization adds the snapshotted fee to the project amount', async () => {
  const freelanceContract = contractRecord({ status: 'ACTIVE' });
  freelanceContract.type = 'FREELANCE_PROJECT';
  mockPrisma.contract.findUnique.mockResolvedValue(freelanceContract);

  const result = await initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'freelance-additive-payment-key',
  });

  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      amount: new Prisma.Decimal('525000.00'),
      currency: 'NGN',
      paymentType: 'CONTRACT_FUNDING',
    }),
  }));
  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({ amount: '525000.00', currency: 'NGN' }));
  expect(result.fundingBreakdown).toEqual(expect.objectContaining({
    projectAmount: '500000.00',
    fundingCharge: '25000.00',
    totalEmployerPayment: '525000.00',
    seekerEntitlement: '500000.00',
  }));
});

test('new pending freelance project can initialize funding before candidate confirmation', async () => {
  const freelanceContract = contractRecord({ status: 'PENDING' });
  freelanceContract.type = 'FREELANCE_PROJECT';
  mockPrisma.contract.findUnique.mockResolvedValue(freelanceContract);

  const result = await initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'pending-freelance-funding-key',
  });

  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      amount: new Prisma.Decimal('525000.00'),
      currency: 'NGN',
      paymentType: 'CONTRACT_FUNDING',
    }),
  }));
  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({
    amount: '525000.00',
    currency: 'NGN',
  }));
  expect(result.payment.checkoutUrl).toBe('https://checkout.test');
});

test.each([
  ['5.00', '10000.00', '210000.00'],
  ['10.00', '20000.00', '220000.00'],
])('uses the saved additive funding snapshot for a 200000 project at %s percent', async (percentage, fee, total) => {
  mockPrisma.contract.findUnique.mockResolvedValue(contractRecord({
    amountValue: '200000.00',
    feePercentageValue: percentage,
  }));

  const result = await initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: `additive-${percentage}`,
  });

  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ amount: new Prisma.Decimal(total) }),
  }));
  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({ amount: total, currency: 'NGN' }));
  expect(result.fundingBreakdown).toEqual({
    projectAmount: '200000.00',
    fundingPercentage: percentage,
    fundingCharge: fee,
    totalEmployerPayment: total,
    seekerEntitlement: '200000.00',
    currency: 'NGN',
  });
});

test('historical deducted funding snapshots are not repriced or converted to additive terms', async () => {
  mockPrisma.contract.findUnique.mockResolvedValue(contractRecord({
    amountValue: '200000.00',
    feePercentageValue: '5.00',
    legacyDeducted: true,
  }));

  const result = await initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'legacy-deducted-snapshot',
  });

  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({ amount: '200000.00', currency: 'NGN' }));
  expect(result.fundingBreakdown).toEqual(expect.objectContaining({
    projectAmount: '200000.00',
    fundingCharge: '10000.00',
    totalEmployerPayment: '200000.00',
    seekerEntitlement: '190000.00',
  }));
});

test('payment request validation rejects client-supplied amount and fee fields', () => {
  const req = {
    body: {
      idempotencyKey: 'client-key',
      agreedAmount: 100000,
      platformFeePercentage: 1,
      platformFeeAmount: 1000,
      seekerNetAmount: 99000,
      amount: 100000,
      total: 100000,
      currency: 'USD',
      employerId: 'attacker-employer',
      seekerId: 'attacker-seeker',
      status: 'SUCCESSFUL',
      escrowAmount: 100000,
    },
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();

  validateContractPayment(req, res, next);

  expect(res.status).toHaveBeenCalledWith(400);
  expect(next).not.toHaveBeenCalled();
});

test('concurrent initialization requests with different idempotency keys share one provider checkout claim', async () => {
  let completeProviderCheckout;
  let transactionTail = Promise.resolve();
  mockPrisma.$transaction.mockImplementation((callback) => {
    const transaction = transactionTail.then(() => callback(mockPrisma));
    transactionTail = transaction.catch(() => undefined);
    return transaction;
  });
  mockPrisma.contract.findUnique.mockImplementation(async () => {
    const record = contractRecord();
    if (storedPayment) record.freelanceDetails.escrow.payments = [storedPayment];
    return record;
  });
  initializeFlutterwavePayment.mockImplementationOnce(({ txRef }) => new Promise((resolve) => {
    completeProviderCheckout = () => resolve({ checkoutUrl: 'https://checkout.test', providerReference: txRef });
  }));

  const first = initializeContractPayment({ contractId, employerId, idempotencyKey: 'shared-init-key' });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await initializeContractPayment({ contractId, employerId, idempotencyKey: 'concurrent-init-key' });

  expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
  expect(initializeFlutterwavePayment).toHaveBeenCalledTimes(1);
  expect(second.payment.checkoutUrl).toBeNull();
  completeProviderCheckout();
  const firstResult = await first;
  expect(firstResult.payment.checkoutUrl).toBe('https://checkout.test');
  expect(second.payment.providerReference).toBe(firstResult.payment.providerReference);
});

test('checkout URL persistence retries without creating a second provider checkout', async () => {
  mockPrisma.payment.update.mockRejectedValueOnce(new Error('temporary database write failure'));

  const result = await initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'checkout-persistence-retry',
  });

  expect(initializeFlutterwavePayment).toHaveBeenCalledTimes(1);
  expect(result.payment.checkoutUrl).toBe('https://checkout.test');
  expect(storedPayment.metadata.checkoutUrl).toBe('https://checkout.test');
  expect(storedPayment.metadata.checkoutInitialization).toBeNull();
});

test('definitive checkout initialization failure remains terminal for the same idempotency key', async () => {
  mockPrisma.contract.findUnique.mockImplementation(async () => {
    const record = contractRecord();
    if (storedPayment) record.freelanceDetails.escrow.payments = [storedPayment];
    return record;
  });
  initializeFlutterwavePayment.mockRejectedValueOnce(new Error('provider rejected checkout'));

  await expect(initializeContractPayment({ contractId, employerId, idempotencyKey: 'retry-init-key' }))
    .rejects.toThrow('provider rejected checkout');
  expect(storedPayment.status).toBe('FAILED');
  expect(storedPayment.metadata.checkoutInitialization).toBeUndefined();

  const retried = await initializeContractPayment({ contractId, employerId, idempotencyKey: 'retry-init-key' });

  expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
  expect(initializeFlutterwavePayment).toHaveBeenCalledTimes(1);
  expect(retried.payment.status).toBe('FAILED');
});

test('a new retry after definitive checkout rejection gets a fresh payment reference', async () => {
  mockPrisma.contract.findUnique.mockImplementation(async () => {
    const record = contractRecord();
    if (storedPayment) record.freelanceDetails.escrow.payments = [storedPayment];
    return record;
  });
  initializeFlutterwavePayment.mockRejectedValueOnce(new Error('provider rejected checkout'));

  await expect(initializeContractPayment({ contractId, employerId, idempotencyKey: 'failed-init-key' }))
    .rejects.toThrow('provider rejected checkout');
  const firstReference = storedPayment.providerReference;
  const retry = await initializeContractPayment({ contractId, employerId, idempotencyKey: 'new-init-key' });

  expect(retry.payment.providerReference).not.toBe(firstReference);
  expect(mockPrisma.payment.create).toHaveBeenCalledTimes(2);
  expect(initializeFlutterwavePayment).toHaveBeenLastCalledWith(expect.objectContaining({
    txRef: retry.payment.providerReference,
  }));
});

test('safely resolved abandoned payment with stale cancellation flag permits a fresh checkout', async () => {
  const priorPayment = resolvedAbandonedPayment();
  const contract = contractRecord();
  contract.freelanceDetails.escrow.payments = [priorPayment];
  mockPrisma.contract.findUnique.mockResolvedValue(contract);

  const result = await initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'retry-after-safe-abandonment',
  });

  expect(result.payment.status).toBe('PENDING');
  expect(result.payment.providerReference).not.toBe(priorPayment.providerReference);
  expect(mockPrisma.payment.create).toHaveBeenCalledTimes(1);
  expect(initializeFlutterwavePayment).toHaveBeenCalledTimes(1);
});

test('abandoned payment remains blocked before its grace period has elapsed', async () => {
  const priorPayment = resolvedAbandonedPayment({
    abandonmentGraceElapsedAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const contract = contractRecord();
  contract.freelanceDetails.escrow.payments = [priorPayment];
  mockPrisma.contract.findUnique.mockResolvedValue(contract);

  await expect(initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'retry-before-grace',
  })).rejects.toMatchObject({ status: 409 });

  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test.each([
  ['missing search-complete timestamp', { reconciliationSearchCompleteAt: null }],
  ['a search completed before the grace period', {
    reconciliationSearchCompleteAt: new Date(Date.now() - 70 * 60 * 1000).toISOString(),
  }],
  ['inconclusive provider lookup', { providerLookupResult: 'INCOMPLETE' }],
  ['a provider transaction id', { providerTransactionId: '456789' }],
])('abandoned payment remains blocked with %s', async (_label, metadataOverrides) => {
  const priorPayment = resolvedAbandonedPayment(metadataOverrides);
  const contract = contractRecord();
  contract.freelanceDetails.escrow.payments = [priorPayment];
  mockPrisma.contract.findUnique.mockResolvedValue(contract);

  await expect(initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'retry-after-inconclusive-lookup',
  })).rejects.toMatchObject({ status: 409 });

  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test('active processing payment with pending cancellation reconciliation blocks checkout', async () => {
  const activePayment = payment({
    status: 'PROCESSING',
    metadata: {
      contractId,
      cancellationRequestedAt: new Date().toISOString(),
      cancellationProviderReconciliationPending: true,
    },
  });
  const contract = contractRecord();
  contract.freelanceDetails.escrow.payments = [activePayment];
  mockPrisma.contract.findUnique.mockResolvedValue(contract);

  await expect(initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'blocked-processing-payment',
  })).rejects.toMatchObject({ status: 409 });

  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test('payment requiring manual review blocks another checkout', async () => {
  const reviewedPayment = payment({
    status: 'FAILED',
    metadata: { contractId, manualReviewRequired: true },
  });
  const contract = contractRecord();
  contract.freelanceDetails.escrow.payments = [reviewedPayment];
  mockPrisma.contract.findUnique.mockResolvedValue(contract);

  await expect(initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'blocked-manual-review',
  })).rejects.toMatchObject({ status: 409 });

  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test('verified successful payment record prevents duplicate checkout creation', async () => {
  const successfulPayment = payment({
    status: 'SUCCESSFUL',
    transactionId: '456789',
    verifiedAt: new Date(),
    metadata: { contractId, providerStatus: 'successful', providerTransactionId: '456789' },
  });
  const contract = contractRecord();
  contract.freelanceDetails.escrow.payments = [successfulPayment];
  mockPrisma.contract.findUnique.mockResolvedValue(contract);

  const result = await initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'duplicate-successful-payment',
  });

  expect(result.alreadyFunded).toBe(true);
  expect(result.payment.status).toBe('SUCCESSFUL');
  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test('checkout initialization with an unknown provider outcome retains its claim', async () => {
  mockPrisma.contract.findUnique.mockImplementation(async () => {
    const record = contractRecord();
    if (storedPayment) record.freelanceDetails.escrow.payments = [storedPayment];
    return record;
  });
  initializeFlutterwavePayment.mockRejectedValueOnce(Object.assign(new Error('network timeout'), { outcomeUnknown: true }));

  await expect(initializeContractPayment({ contractId, employerId, idempotencyKey: 'unknown-outcome-key' }))
    .rejects.toThrow('network timeout');
  expect(storedPayment.metadata.checkoutInitialization).toBeTruthy();

  const retry = await initializeContractPayment({ contractId, employerId, idempotencyKey: 'unknown-outcome-key' });

  expect(initializeFlutterwavePayment).toHaveBeenCalledTimes(1);
  expect(retry.payment.checkoutUrl).toBeNull();
});

test('verified contract payment funds escrow and finalizes application acceptance atomically', async () => {
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup())
    .mockResolvedValueOnce({ id: contractId, type: 'CONTRACT_PROJECT', applicationId, status: 'PENDING', employerId, freelanceDetails: { currency: 'NGN' } })
    .mockResolvedValueOnce(contractRecord());
  mockPrisma.contract.findUnique.mockResolvedValue(contractRecord());
  const result = await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });

  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCESSFUL' }) }));
  expect(mockPrisma.escrow.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'FUNDED' }) }));
  expect(mockPrisma.contract.update).toHaveBeenCalledWith({ where: { id: contractId }, data: { status: 'ACTIVE' } });
  expect(mockPrisma.application.updateMany).toHaveBeenCalledWith({ where: { id: applicationId, status: 'PAYMENT_PENDING' }, data: { status: 'ACCEPTED' } });
  const ledgerEntries = mockPrisma.financialLedgerEntry.createMany.mock.calls[0][0].data;
  expect(ledgerEntries.map(({ entryType, amount }) => [entryType, amount.toFixed(2)])).toEqual([
    ['EMPLOYER_PAYMENT', '525000.00'],
    ['ESCROW_FUNDED', '500000.00'],
    ['PLATFORM_FEE', '25000.00'],
  ]);
  expect(mockPrisma.wallet.update).not.toHaveBeenCalled();
  expect(result.payment.status).toBe('SUCCESSFUL');
});

test.each([
  ['CONTRACT_PROJECT', 'PENDING'],
  ['FREELANCE_PROJECT', 'ACTIVE'],
])('shared verification funds canonical-admin %s records', async (type, status) => {
  const adminPayment = payment({ userId: adminEmployerId });
  const adminContract = contractRecord({ status });
  adminContract.employerId = adminEmployerId;
  adminContract.employer.id = adminEmployerId;
  adminContract.type = type;
  const lookup = paymentContractLookup();
  lookup.employerId = adminEmployerId;
  lookup.freelanceDetails.escrow.payments = [adminPayment];
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(lookup)
    .mockResolvedValueOnce({
      id: contractId,
      type,
      applicationId,
      status,
      employerId: adminEmployerId,
      freelanceDetails: { currency: 'NGN' },
    })
    .mockResolvedValueOnce(adminContract);
  storedPayment = adminPayment;

  const result = await verifyContractPayment({
    contractId,
    employerId: adminEmployerId,
    providerReference,
    transactionId: '456789',
  });

  expect(result.payment.status).toBe('SUCCESSFUL');
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: paymentId },
    data: expect.objectContaining({ status: 'SUCCESSFUL' }),
  }));
  expect(mockPrisma.escrow.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: escrowId },
    data: expect.objectContaining({ status: 'FUNDED' }),
  }));
  if (type === 'FREELANCE_PROJECT') {
    expect(mockPrisma.freelanceContract.update).toHaveBeenCalledWith({
      where: { contractId },
      data: { workStatus: 'IN_PROGRESS' },
    });
  } else {
    expect(mockPrisma.contract.update).toHaveBeenCalledWith({
      where: { id: contractId },
      data: { status: 'ACTIVE' },
    });
  }
});

test('a zero-percent snapshot charges only the project amount', async () => {
  const zeroFeeContract = contractRecord();
  zeroFeeContract.freelanceDetails.platformFeePercentage = new Prisma.Decimal('0.00');
  zeroFeeContract.freelanceDetails.platformFeeAmount = new Prisma.Decimal('0.00');
  zeroFeeContract.freelanceDetails.escrow.platformFeeAmount = new Prisma.Decimal('0.00');
  mockPrisma.contract.findUnique.mockResolvedValue(zeroFeeContract);

  await initializeContractPayment({ contractId, employerId, idempotencyKey: 'zero-fee-payment-key' });

  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ amount: new Prisma.Decimal('500000.00') }),
  }));
  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({ amount: '500000.00' }));
});

test('new contract funding defaults to Flutterwave even when legacy Paystack collection is enabled', async () => {
  env.PAYSTACK_COLLECTION_ENABLED = true;

  const result = await initializeContractPayment({ contractId, employerId, idempotencyKey: 'paystack-collection-key' });

  expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ provider: 'FLUTTERWAVE', amount: new Prisma.Decimal('525000.00'), currency: 'NGN' }),
  }));
  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({
    amount: '525000.00',
    currency: 'NGN',
    email: 'employer@example.com',
    txRef: expect.any(String),
  }));
  expect(result.payment.provider).toBe('FLUTTERWAVE');
  expect(initializePaystackPayment).not.toHaveBeenCalled();
});

test('new USD contract funding fails closed until Flutterwave collection capability is verified', async () => {
  const usdContract = contractRecord();
  usdContract.freelanceDetails.currency = 'USD';
  usdContract.freelanceDetails.escrow.currency = 'USD';
  mockPrisma.contract.findUnique.mockResolvedValue(usdContract);

  await expect(initializeContractPayment({ contractId, employerId, idempotencyKey: 'usd-contract-funding' }))
    .rejects.toMatchObject({ status: 503, code: 'FLUTTERWAVE_USD_COLLECTION_UNAVAILABLE' });
  expect(mockPrisma.wallet.upsert).not.toHaveBeenCalled();
  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test('Paystack verification validates the provider reference and kobo amount before funding', async () => {
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup({ provider: 'PAYSTACK' }))
    .mockResolvedValueOnce({ id: contractId, type: 'CONTRACT_PROJECT', applicationId, status: 'PENDING', employerId, freelanceDetails: { currency: 'NGN' } })
    .mockResolvedValueOnce(contractRecord());
  mockPrisma.contract.findUnique.mockResolvedValue(contractRecord());

  await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });

  expect(verifyPaystackTransaction).toHaveBeenCalledWith(providerReference);
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL', transactionId: '456789' }),
  }));
  expect(mockPrisma.escrow.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'FUNDED' }),
  }));
  expect(verifyFlutterwaveTransaction).not.toHaveBeenCalled();
});

test.each([
  ['amount in kobo', { id: 456789, reference: providerReference, amount: 52500001, currency: 'NGN', status: 'success' }],
  ['currency', { id: 456789, reference: providerReference, amount: 52500000, currency: 'USD', status: 'success' }],
])('Paystack verification rejects a mismatched %s without funding escrow', async (_field, providerPayment) => {
  mockPrisma.contract.findFirst.mockResolvedValue(paymentContractLookup({ provider: 'PAYSTACK' }));
  verifyPaystackTransaction.mockResolvedValue(providerPayment);

  await expect(verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' }))
    .rejects.toMatchObject({ status: 422 });

  expect(mockPrisma.payment.update.mock.calls.some(([args]) => args.data.status === 'SUCCESSFUL')).toBe(false);
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
  expect(mockPrisma.financialLedgerEntry.createMany).not.toHaveBeenCalled();
});

test('an existing Paystack funding intent remains pinned and rejects unsupported USD collection', async () => {
  env.PAYSTACK_COLLECTION_ENABLED = true;
  const usdContract = contractRecord();
  usdContract.freelanceDetails.currency = 'USD';
  usdContract.freelanceDetails.escrow.currency = 'USD';
  storedPayment = payment({ provider: 'PAYSTACK' });
  usdContract.freelanceDetails.escrow.payments = [storedPayment];
  mockPrisma.contract.findUnique.mockResolvedValue(usdContract);

  await expect(initializeContractPayment({ contractId, employerId, idempotencyKey: 'paystack-usd-key' }))
    .rejects.toMatchObject({ status: 422 });
  expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  expect(initializePaystackPayment).not.toHaveBeenCalled();
  expect(initializeFlutterwavePayment).not.toHaveBeenCalled();
});

test('Paystack verification rejects mismatched provider references without funding escrow', async () => {
  mockPrisma.contract.findFirst.mockResolvedValue(paymentContractLookup({ provider: 'PAYSTACK' }));
  verifyPaystackTransaction.mockResolvedValue({
    id: 456789,
    reference: 'different-payment-reference',
    amount: 52500000,
    currency: 'NGN',
    status: 'success',
  });

  await expect(verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' }))
    .rejects.toMatchObject({ status: 422 });

  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
  expect(mockPrisma.financialLedgerEntry.createMany).not.toHaveBeenCalled();
});

test('Paystack verification provider failure leaves payment unsettled and escrow unfunded', async () => {
  mockPrisma.contract.findFirst.mockResolvedValue(paymentContractLookup({ provider: 'PAYSTACK' }));
  verifyPaystackTransaction.mockRejectedValue(new Error('provider network failure'));

  await expect(verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' }))
    .rejects.toThrow('provider network failure');

  expect(mockPrisma.payment.update).not.toHaveBeenCalled();
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
  expect(mockPrisma.financialLedgerEntry.createMany).not.toHaveBeenCalled();
});

test('Paystack ambiguous initialization is not retried into a second checkout', async () => {
  env.PAYSTACK_COLLECTION_ENABLED = true;
  storedPayment = payment({ provider: 'PAYSTACK' });
  mockPrisma.contract.findUnique.mockImplementation(async () => {
    const record = contractRecord();
    if (storedPayment) record.freelanceDetails.escrow.payments = [storedPayment];
    return record;
  });
  initializePaystackPayment.mockRejectedValueOnce(Object.assign(
    new Error('provider request outcome is unknown'),
    { outcomeUnknown: true },
  ));

  await expect(initializeContractPayment({ contractId, employerId, idempotencyKey: 'ambiguous-paystack-key' }))
    .rejects.toThrow('provider request outcome is unknown');
  expect(storedPayment.provider).toBe('PAYSTACK');
  expect(storedPayment.status).toBe('PENDING');
  expect(storedPayment.metadata.checkoutInitialization).toBeTruthy();

  const retry = await initializeContractPayment({ contractId, employerId, idempotencyKey: 'ambiguous-paystack-key' });

  expect(initializePaystackPayment).toHaveBeenCalledTimes(1);
  expect(retry.payment.checkoutUrl).toBeNull();
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
  expect(mockPrisma.financialLedgerEntry.createMany).not.toHaveBeenCalled();
});

test('definite Paystack initialization rejection releases the claim for a later attempt', async () => {
  env.PAYSTACK_COLLECTION_ENABLED = true;
  storedPayment = payment({ provider: 'PAYSTACK' });
  mockPrisma.contract.findUnique.mockImplementation(async () => {
    const record = contractRecord();
    if (storedPayment) record.freelanceDetails.escrow.payments = [storedPayment];
    return record;
  });
  initializePaystackPayment.mockRejectedValueOnce(Object.assign(
    new Error('provider rejected initialization'),
    { outcomeUnknown: false },
  ));

  await expect(initializeContractPayment({ contractId, employerId, idempotencyKey: 'definite-paystack-rejection-key' }))
    .rejects.toThrow('provider rejected initialization');
  expect(storedPayment.metadata.checkoutInitialization).toBeUndefined();

  const retry = await initializeContractPayment({ contractId, employerId, idempotencyKey: 'definite-paystack-rejection-key' });

  expect(initializePaystackPayment).toHaveBeenCalledTimes(2);
  expect(retry.payment.checkoutUrl).toBe('https://checkout.paystack.test');
  expect(storedPayment.metadata.checkoutInitialization).toBeNull();
});

test('existing Flutterwave attempt stays on Flutterwave while Paystack is enabled', async () => {
  env.PAYSTACK_COLLECTION_ENABLED = true;
  const existingPayment = payment({ provider: 'FLUTTERWAVE' });
  const record = contractRecord();
  record.freelanceDetails.escrow.payments = [existingPayment];
  mockPrisma.contract.findUnique.mockResolvedValue(record);
  mockPrisma.payment.findUnique.mockResolvedValue(existingPayment);

  const initialized = await initializeContractPayment({ contractId, employerId, idempotencyKey: 'existing-flutterwave-key' });

  expect(initializeFlutterwavePayment).toHaveBeenCalledWith(expect.objectContaining({
    txRef: providerReference,
  }));
  expect(initializePaystackPayment).not.toHaveBeenCalled();
  expect(initialized.payment.provider).toBe('FLUTTERWAVE');

  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup({ provider: 'FLUTTERWAVE' }))
    .mockResolvedValueOnce({
      id: contractId,
      type: 'CONTRACT_PROJECT',
      applicationId,
      status: 'PENDING',
      employerId,
      freelanceDetails: { currency: 'NGN' },
    })
    .mockResolvedValueOnce(contractRecord());

  await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });

  expect(verifyFlutterwaveTransaction).toHaveBeenCalledWith('456789');
  expect(verifyPaystackTransaction).not.toHaveBeenCalled();
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL', transactionId: '456789' }),
  }));
});

test('Paystack callback bridge returns only to the payment contract page', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue({
    provider: 'PAYSTACK',
    paymentType: 'CONTRACT_FUNDING',
    metadata: { returnPath: `/admin/contracts/${contractId}` },
    escrow: { freelanceContract: { contract: { id: contractId } } },
  });

  await expect(getPaystackContractReturnUrl(providerReference))
    .resolves.toBe(`https://leamjobs.test/admin/contracts/${contractId}?transaction_id=${providerReference}&tx_ref=${providerReference}`);

  mockPrisma.payment.findUnique.mockResolvedValueOnce({
    provider: 'FLUTTERWAVE',
    paymentType: 'CONTRACT_FUNDING',
    escrow: { freelanceContract: { contract: { id: contractId } } },
  });
  await expect(getPaystackContractReturnUrl(providerReference)).rejects.toMatchObject({ status: 404 });
});

test('Paystack contract callback can return to the dedicated employer payment result page', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue({
    provider: 'PAYSTACK',
    paymentType: 'CONTRACT_FUNDING',
    metadata: { returnPath: `/employer/contracts/payment-result?contractId=${contractId}&providerReference=${providerReference}` },
    escrow: { freelanceContract: { contract: { id: contractId } } },
  });

  const result = new URL(await getPaystackContractReturnUrl(providerReference));
  expect(result.pathname).toBe('/employer/contracts/payment-result');
  expect(result.searchParams.get('contractId')).toBe(contractId);
  expect(result.searchParams.get('providerReference')).toBe(providerReference);
  expect(result.searchParams.get('transaction_id')).toBe(providerReference);
  expect(result.searchParams.get('tx_ref')).toBe(providerReference);
});

test('Paystack contract callback preserves the dedicated admin payment result route', async () => {
  mockPrisma.payment.findUnique.mockResolvedValue({
    provider: 'PAYSTACK',
    paymentType: 'CONTRACT_FUNDING',
    metadata: { returnPath: `/admin/contracts/payment-result?contractId=${contractId}&providerReference=${providerReference}` },
    escrow: { freelanceContract: { contract: { id: contractId } } },
  });

  const result = new URL(await getPaystackContractReturnUrl(providerReference));
  expect(result.pathname).toBe('/admin/contracts/payment-result');
  expect(result.searchParams.get('contractId')).toBe(contractId);
  expect(result.searchParams.get('providerReference')).toBe(providerReference);
  expect(result.searchParams.get('transaction_id')).toBe(providerReference);
  expect(result.searchParams.get('tx_ref')).toBe(providerReference);
});

test('pending provider status remains recoverable instead of becoming failed', async () => {
  mockPrisma.contract.findFirst.mockResolvedValue(paymentContractLookup());
  mockPrisma.contract.findFirst.mockResolvedValueOnce(paymentContractLookup())
    .mockResolvedValue(contractRecord());
  verifyFlutterwaveTransaction.mockResolvedValue({ id: 456789, tx_ref: providerReference, amount: 525000, currency: 'NGN', status: 'pending' });

  const result = await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });

  expect(result.pending).toBe(true);
  expect(result.payment.status).toBe('PROCESSING');
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'PROCESSING' }),
  }));
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('a late success conflicting with a newer active attempt is sent to manual review without funding escrow', async () => {
  storedPayment = payment();
  const contract = contractRecord();
  contract.freelanceDetails.escrow.payments = [storedPayment];
  mockPrisma.contract.findFirst.mockResolvedValue(contract);
  mockPrisma.payment.findUnique.mockImplementation(async () => storedPayment);
  mockPrisma.payment.findFirst.mockResolvedValue({ id: 'newer-payment', status: 'PROCESSING' });
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data };
    return storedPayment;
  });
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'successful',
  });

  const result = await verifyContractPayment({
    contractId,
    employerId,
    providerReference,
    transactionId: '456789',
  });

  expect(result.manualReviewRequired).toBe(true);
  expect(result.payment.status).toBe('SUCCESSFUL');
  expect(storedPayment.metadata).toMatchObject({
    manualReviewRequired: true,
    manualReviewReason: 'CONFLICTING_CONTRACT_PAYMENT_ATTEMPT',
  });
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('an expired Flutterwave checkout becomes retryable only after an authoritative empty lookup', async () => {
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });
  const expiredPayment = payment({
    createdAt: new Date(Date.now() - (24 * 60 * 60 * 1000) - (6 * 60 * 1000)),
    metadata: {
      contractId,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(Date.now() - (23 * 60 * 60 * 1000)).toISOString(),
    },
  });
  storedPayment = expiredPayment;
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentStatusContract({ paymentRecord: expiredPayment }))
    .mockResolvedValueOnce(paymentStatusContract({
      paymentRecord: {
        ...expiredPayment,
        status: 'FAILED',
        metadata: {
          ...expiredPayment.metadata,
          localResolution: 'CHECKOUT_ABANDONED',
          providerLookupResult: 'EMPTY',
          reconciliationSearchCompleteAt: new Date().toISOString(),
          abandonmentGraceElapsedAt: new Date(
            Date.parse(expiredPayment.metadata.checkoutExpiresAt) + 5 * 60 * 1000,
          ).toISOString(),
          cancellationProviderReconciliationPending: false,
        },
      },
    }));

  const result = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });

  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(providerReference);
  expect(result.payment.status).toBe('FAILED');
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      status: 'FAILED',
      metadata: expect.objectContaining({
        localResolution: 'CHECKOUT_ABANDONED',
        providerLookupResult: 'EMPTY',
        checkoutSessionExpiredAt: expect.any(String),
      }),
    }),
  }));
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('checkout expiry alone does not make a contract payment retryable during the 5-minute grace period', async () => {
  const paymentInGrace = payment({
    createdAt: new Date(Date.now() - 19 * 60 * 1000),
    metadata: {
      contractId,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
    },
  });
  mockPrisma.contract.findFirst.mockResolvedValue(paymentStatusContract({ paymentRecord: paymentInGrace }));

  const status = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });

  expect(status.payment.status).toBe('PENDING');
  expect(status.retryEligible).toBe(false);
  expect(getFlutterwaveTransactionByReference).not.toHaveBeenCalled();
  expect(mockPrisma.payment.update).not.toHaveBeenCalled();
});

test('cancellation grace does not allow retry while the hosted checkout remains active', async () => {
  const cancellationRequestedAt = new Date(Date.now() - 6 * 60 * 1000);
  storedPayment = payment({
    status: 'PROCESSING',
    createdAt: new Date(Date.now() - 10 * 60 * 1000),
    metadata: {
      contractId,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      cancellationRequestedAt: cancellationRequestedAt.toISOString(),
      cancellationProviderReconciliationPending: true,
    },
  });
  mockPrisma.contract.findFirst.mockImplementation(async () => paymentStatusContract({ paymentRecord: storedPayment }));
  mockPrisma.payment.findUnique.mockImplementation(async () => storedPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data, status: data.status ?? storedPayment.status };
    return { count: 1 };
  });
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data };
    return storedPayment;
  });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });

  const result = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });

  expect(result.payment.status).toBe('PROCESSING');
  expect(result.retryEligible).toBe(false);
  expect(result.payment.checkoutSessionExpiredAt).toBeNull();
  expect(storedPayment.metadata.cancellationRequestedAt).toBe(cancellationRequestedAt.toISOString());
  expect(storedPayment.metadata.cancellationProviderReconciliationPending).toBe(true);
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('cancelled contract checkout safely resolves an empty lookup after expiry and grace', async () => {
  const now = Date.now();
  const cancellationRequestedAt = new Date(now - 6 * 60 * 1000);
  storedPayment = payment({
    status: 'PROCESSING',
    createdAt: new Date(now - 20 * 60 * 1000),
    metadata: {
      contractId,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(now - 5 * 60 * 1000).toISOString(),
      cancellationRequestedAt: cancellationRequestedAt.toISOString(),
      cancellationProviderReconciliationPending: true,
    },
  });
  mockPrisma.contract.findFirst.mockImplementation(async () => paymentStatusContract({ paymentRecord: storedPayment }));
  mockPrisma.payment.findUnique.mockImplementation(async () => storedPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data, status: data.status ?? storedPayment.status };
    return { count: 1 };
  });
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data };
    return storedPayment;
  });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });

  const result = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });

  expect(result.payment.status).toBe('FAILED');
  expect(result.retryEligible).toBe(true);
  expect(result.payment.checkoutSessionExpiredAt).toEqual(expect.any(String));
  expect(storedPayment.metadata.abandonmentGraceElapsedAt)
    .toBe(new Date(cancellationRequestedAt.getTime() + 5 * 60 * 1000).toISOString());
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('scheduled reconciliation resolves an expired checkout after an authoritative empty lookup', async () => {
  getFlutterwaveTransactionByReference.mockRejectedValueOnce(Object.assign(
    new Error('No transaction was found for this id'),
    {
      originalHttpStatus: 400,
      providerMessage: 'No transaction was found for this id',
      transactionNotFound: true,
    },
  ));
  const now = new Date();
  const expiredPayment = payment({
    createdAt: new Date(now.getTime() - (24 * 60 * 60 * 1000) - (6 * 60 * 1000)),
    metadata: {
      contractId,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(now.getTime() - (23 * 60 * 60 * 1000)).toISOString(),
      cancellationRequestedAt: new Date(now.getTime() - (24 * 60 * 60 * 1000)).toISOString(),
      cancellationProviderReconciliationPending: true,
      reconciliationAttemptCount: 1,
      reconciliationLastAttemptAt: new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(),
      reconciliationNextRetryAt: new Date(now.getTime() + 4 * 60 * 60 * 1000).toISOString(),
    },
  });
  storedPayment = expiredPayment;
  mockPrisma.$queryRaw
    .mockResolvedValueOnce([{
      id: paymentId,
      provider: 'FLUTTERWAVE',
      providerReference,
      transactionId: null,
      metadata: expiredPayment.metadata,
      employerId,
      contractId,
    }])
    .mockResolvedValue([{ id: escrowId }]);
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentStatusContract({ paymentRecord: expiredPayment }))
    .mockResolvedValueOnce(paymentStatusContract({
      paymentRecord: {
        ...expiredPayment,
        status: 'FAILED',
        metadata: {
          ...expiredPayment.metadata,
          localResolution: 'CHECKOUT_ABANDONED',
          providerLookupResult: 'EMPTY',
          reconciliationSearchCompleteAt: now.toISOString(),
          abandonmentGraceElapsedAt: new Date(Math.max(
            Date.parse(expiredPayment.metadata.checkoutExpiresAt),
            Date.parse(expiredPayment.metadata.cancellationRequestedAt) + 5 * 60 * 1000,
          )).toISOString(),
          cancellationProviderReconciliationPending: false,
        },
      },
    }));

  const result = await processPendingContractPaymentReconciliation({ now });

  expect(result).toEqual({ examined: 1, reconciled: 1, pending: 0, failed: 0 });
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(providerReference);
  expect(getFlutterwaveTransactionsByReference).toHaveBeenCalled();
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      status: 'FAILED',
      metadata: expect.objectContaining({
        localResolution: 'CHECKOUT_ABANDONED',
        providerLookupResult: 'EMPTY',
        cancellationProviderReconciliationPending: false,
      }),
    }),
  }));
  expect(storedPayment.metadata.cancellationProviderReconciliationPending).toBe(false);
});

test('scheduler selects legacy abandoned terminal contract payments for reconciliation', async () => {
  const now = new Date();
  const legacyPayment = payment({
    status: 'FAILED',
    createdAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
    updatedAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
    metadata: {
      contractId,
      localResolution: 'CHECKOUT_ABANDONED',
      checkoutExpiresAt: new Date(now.getTime() - 90 * 60 * 1000).toISOString(),
    },
  });
  legacyPayment.contractId = contractId;
  legacyPayment.employerId = employerId;
  legacyPayment.escrow = {
    id: escrowId,
    currency: 'NGN',
    freelanceContract: {
      contract: {
        id: contractId,
        employerId,
        freelanceDetails: { currency: 'NGN' },
      },
    },
  };
  storedPayment = legacyPayment;
  mockPrisma.$queryRaw.mockResolvedValueOnce([legacyPayment]);
  mockPrisma.payment.findUnique.mockImplementation(async () => storedPayment);
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data };
    return storedPayment;
  });
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data };
    if (data.metadata) storedPayment.metadata = data.metadata;
    return { count: 1 };
  });

  const result = await processPendingContractPaymentReconciliation({ now });

  expect(result).toEqual({ examined: 1, reconciled: 1, pending: 0, failed: 0 });
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(providerReference);
  expect(storedPayment.status).toBe('FAILED');
  expect(storedPayment.metadata).toMatchObject({
    localResolution: 'CHECKOUT_ABANDONED',
    providerLookupResult: 'EMPTY',
    abandonmentGraceElapsedAt: expect.any(String),
  });
});

test('scheduled reconciliation resolves an abandoned checkout when Flutterwave later confirms success', async () => {
  const now = new Date();
  const expiredPayment = payment({
    createdAt: new Date(now.getTime() - (24 * 60 * 60 * 1000)),
    metadata: {
      contractId,
      checkoutUrl: 'https://checkout.test',
      checkoutExpiresAt: new Date(now.getTime() - (23 * 60 * 60 * 1000)).toISOString(),
    },
  });
  storedPayment = expiredPayment;
  mockPrisma.$queryRaw.mockResolvedValueOnce([{
    id: paymentId,
    provider: 'FLUTTERWAVE',
    providerReference,
    transactionId: null,
    metadata: expiredPayment.metadata,
    employerId,
    contractId,
  }]);
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({
    transactions: [{ id: 456789, tx_ref: providerReference }],
    totalPages: 1,
  });
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentStatusContract({ paymentRecord: expiredPayment }))
    .mockResolvedValueOnce(paymentContractLookup({ paymentRecord: expiredPayment }))
    .mockResolvedValueOnce({
      id: contractId,
      type: 'CONTRACT_PROJECT',
      applicationId,
      status: 'PENDING',
      employerId,
      freelanceDetails: { currency: 'NGN' },
    })
    .mockResolvedValueOnce(contractRecord())
    .mockResolvedValueOnce(paymentStatusContract({
      status: 'ACTIVE',
      escrowStatus: 'FUNDED',
      paymentRecord: { ...expiredPayment, status: 'SUCCESSFUL', transactionId: '456789' },
    }));

  const result = await processPendingContractPaymentReconciliation({ now });

  expect(result).toEqual({ examined: 1, reconciled: 1, pending: 0, failed: 0 });
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledWith(providerReference);
  expect(verifyFlutterwaveTransaction).toHaveBeenCalledWith('456789');
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL', transactionId: '456789' }),
  }));
  expect(mockPrisma.escrow.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'FUNDED' }),
  }));
});

test('late successful contract-funding verification can safely fund an abandoned attempt once', async () => {
  const abandonedPayment = payment({
    status: 'FAILED',
    metadata: {
      contractId,
      localResolution: 'CHECKOUT_ABANDONED',
      verificationFailure: 'checkout_abandoned_after_reconciliation_window',
    },
  });
  storedPayment = abandonedPayment;
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup({ paymentRecord: abandonedPayment }))
    .mockResolvedValueOnce({
      id: contractId,
      type: 'CONTRACT_PROJECT',
      applicationId,
      status: 'PENDING',
      employerId,
      freelanceDetails: { currency: 'NGN' },
    })
    .mockResolvedValueOnce(contractRecord());
  mockPrisma.contract.findUnique.mockResolvedValue(contractRecord());
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'successful',
  });

  const result = await verifyContractPayment({
    contractId,
    employerId,
    providerReference,
    transactionId: '456789',
  });

  expect(result.payment.status).toBe('SUCCESSFUL');
  expect(result.payment.manualReviewRequired).toBe(false);
  expect(mockPrisma.escrow.update).toHaveBeenCalledTimes(1);
  expect(mockPrisma.financialLedgerEntry.createMany).toHaveBeenCalledTimes(1);
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: paymentId },
    data: expect.objectContaining({
      status: 'SUCCESSFUL',
      transactionId: '456789',
      metadata: expect.objectContaining({ localResolution: null }),
    }),
  }));
});

test('a late successful Flutterwave transaction sharing a funded reference is flagged without duplicate escrow funding', async () => {
  const existingPayment = payment({
    status: 'SUCCESSFUL',
    transactionId: '456789',
    metadata: { contractId, providerTransactionId: '456789' },
  });
  storedPayment = existingPayment;
  mockPrisma.contract.findFirst.mockResolvedValue(paymentContractLookup({ paymentRecord: existingPayment }));
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 987654,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'successful',
  });

  const result = await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '987654' });

  expect(result).toMatchObject({
    manualReviewRequired: true,
    payment: {
      status: 'SUCCESSFUL',
      manualReviewRequired: true,
      manualReviewReason: 'MULTIPLE_PROVIDER_SUCCESSES',
    },
  });
  expect(result.payment.transactionId).toBe('456789');
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      metadata: expect.objectContaining({
        manualReviewRequired: true,
        manualReviewReason: 'MULTIPLE_PROVIDER_SUCCESSES',
        additionalProviderTransactionIds: ['987654'],
      }),
    }),
  }));
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
  expect(mockPrisma.financialLedgerEntry.createMany).not.toHaveBeenCalled();
});

test('scheduled payment reconciliation verifies stale attempts that already have a provider transaction ID', async () => {
  storedPayment = payment({ metadata: { contractId, providerTransactionId: '456789' } });
  mockPrisma.$queryRaw
    .mockResolvedValueOnce([{
      id: paymentId,
      provider: 'FLUTTERWAVE',
      providerReference,
      transactionId: null,
      metadata: { providerTransactionId: '456789' },
      employerId,
      contractId,
    }])
    .mockResolvedValue([{ id: escrowId }]);
  mockPrisma.contract.findFirst.mockResolvedValue(paymentContractLookup());
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'pending',
  });

  const result = await processPendingContractPaymentReconciliation({
    now: new Date('2026-10-12T12:00:00.000Z'),
  });

  expect(result).toEqual({ examined: 1, reconciled: 0, pending: 1, failed: 0 });
  expect(verifyFlutterwaveTransaction).toHaveBeenCalledWith('456789');
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'PROCESSING' }),
  }));
});

test('a provider-confirmed terminal failure is marked failed and remains unfunded', async () => {
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup())
    .mockResolvedValue(contractRecord());
  verifyFlutterwaveTransaction.mockResolvedValue({ id: 456789, tx_ref: providerReference, amount: 525000, currency: 'NGN', status: 'failed' });

  await expect(verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' }))
    .rejects.toMatchObject({ status: 422 });

  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'FAILED' }),
  }));
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('a provider-confirmed expired checkout is terminal and can be retried', async () => {
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup())
    .mockResolvedValueOnce(contractRecord());
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'expired',
  });

  await expect(verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' }))
    .rejects.toMatchObject({ status: 422, reconciliationComplete: true });

  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      status: 'FAILED',
      metadata: expect.objectContaining({ providerStatus: 'expired' }),
    }),
  }));
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('a late successful payment for a closed contract is recorded for review without funding escrow', async () => {
  const cancelledContract = contractRecord({ status: 'CANCELLED' });
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup())
    .mockResolvedValueOnce({
      id: contractId,
      type: 'CONTRACT_PROJECT',
      applicationId,
      status: 'CANCELLED',
      employerId,
      employerArchivedAt: null,
      freelanceDetails: { currency: 'NGN' },
    })
    .mockResolvedValueOnce(cancelledContract);
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'successful',
  });

  const result = await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });

  expect(result).toMatchObject({
    manualReviewRequired: true,
    payment: { status: 'SUCCESSFUL', manualReviewRequired: true },
  });
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      status: 'SUCCESSFUL',
      metadata: expect.objectContaining({
        manualReviewRequired: true,
        manualReviewReason: 'CONTRACT_NOT_FUNDABLE',
      }),
    }),
  }));
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
  expect(mockPrisma.financialLedgerEntry.createMany).not.toHaveBeenCalled();
});

test('a second provider success after escrow funding is recorded for review without duplicate ledger entries', async () => {
  const activeFreelance = {
    id: contractId,
    type: 'FREELANCE_PROJECT',
    applicationId,
    status: 'ACTIVE',
    employerId,
    employerArchivedAt: null,
    freelanceDetails: { currency: 'NGN' },
  };
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup())
    .mockResolvedValueOnce(activeFreelance)
    .mockResolvedValueOnce(contractRecord({ status: 'ACTIVE', escrowStatus: 'FUNDED' }));
  mockPrisma.escrow.findUnique.mockResolvedValue({
    id: escrowId,
    status: 'FUNDED',
    currency: 'NGN',
    grossAmount: new Prisma.Decimal('500000.00'),
    platformFeeAmount: new Prisma.Decimal('25000.00'),
    seekerNetAmount: new Prisma.Decimal('500000.00'),
  });
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'successful',
  });

  const result = await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });

  expect(result.manualReviewRequired).toBe(true);
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
  expect(mockPrisma.financialLedgerEntry.createMany).not.toHaveBeenCalled();
});

test('successful provider amount mismatch is retained for review without funding escrow', async () => {
  mockPrisma.contract.findFirst.mockResolvedValue(paymentContractLookup());
  verifyFlutterwaveTransaction.mockResolvedValue({ id: 456789, tx_ref: providerReference, amount: 500000, currency: 'NGN', status: 'successful' });
  const result = await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });
  expect(result).toMatchObject({
    manualReviewRequired: true,
    payment: {
      status: 'SUCCESSFUL',
      manualReviewReason: 'PROVIDER_SUCCESS_DETAILS_MISMATCH',
    },
  });
  expect(result.payment).not.toHaveProperty('verificationMismatch');
  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      metadata: expect.objectContaining({
        verificationMismatch: expect.objectContaining({ reason: 'AMOUNT_MISMATCH' }),
      }),
    }),
  }));
  expect(mockPrisma.application.updateMany).not.toHaveBeenCalled();
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
  expect(mockPrisma.financialLedgerEntry.createMany).not.toHaveBeenCalled();
});

test('employer payment status is sourced from the owned contract payment and exposes only backend retry eligibility', async () => {
  const pendingPayment = payment({ metadata: { contractId, checkoutUrl: 'https://checkout.test' } });
  mockPrisma.contract.findFirst.mockResolvedValue(paymentStatusContract({ paymentRecord: pendingPayment }));

  const result = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });

  expect(result.payment.status).toBe('PENDING');
  expect(result.contract.jobId).toBe(jobId);
  expect(result.payment.amount).toBe('525000.00');
  expect(result.payment.currency).toBe('NGN');
  expect(result.retryEligible).toBe(false);
  expect(result.cancelEligible).toBe(true);
  expect(verifyFlutterwaveTransaction).not.toHaveBeenCalled();
});

test('employer status enables retry for safely resolved abandoned payments with a stale cancellation flag', async () => {
  const resolvedPayment = resolvedAbandonedPayment();
  mockPrisma.contract.findFirst.mockResolvedValue(paymentStatusContract({ paymentRecord: resolvedPayment }));

  const result = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });

  expect(result.payment.status).toBe('FAILED');
  expect(result.payment.cancellationRequested).toBe(false);
  expect(result.retryEligible).toBe(true);
  expect(result.providerConfirmationPending).toBe(false);
  expect(result.message).toMatch(/safely start a new payment/i);
  expect(getFlutterwaveTransactionByReference).not.toHaveBeenCalled();

  const activePayment = payment({
    id: '22222222-2222-4222-8222-222222222222',
    providerReference: 'another-contract-payment',
    status: 'PROCESSING',
    metadata: { contractId, cancellationProviderReconciliationPending: true },
  });
  const blockedSnapshot = paymentStatusContract({ paymentRecord: resolvedPayment });
  blockedSnapshot.freelanceDetails.escrow.payments.push(activePayment);
  mockPrisma.contract.findFirst.mockResolvedValue(blockedSnapshot);

  const blockedResult = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });

  expect(blockedResult.retryEligible).toBe(false);
  expect(blockedResult.message).toMatch(/previous payment attempt is still active/i);
});

test('legacy locally abandoned failures remain unresolved and cannot be retried', async () => {
  const abandonedPayment = payment({
    status: 'FAILED',
    metadata: {
      contractId,
      localResolution: 'CHECKOUT_ABANDONED',
      verificationFailure: 'checkout_abandoned_after_reconciliation_window',
    },
  });
  const contract = contractRecord();
  contract.freelanceDetails.escrow.payments = [abandonedPayment];
  mockPrisma.contract.findUnique.mockResolvedValue(contract);

  await expect(initializeContractPayment({
    contractId,
    employerId,
    idempotencyKey: 'unsafe-abandoned-retry',
  })).rejects.toMatchObject({ status: 409 });

  mockPrisma.contract.findFirst.mockResolvedValue(paymentStatusContract({ paymentRecord: abandonedPayment }));
  const status = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });
  expect(status.payment.locallyAbandoned).toBe(false);
  expect(status.retryEligible).toBe(false);
  expect(status.providerConfirmationPending).toBe(true);
  expect(status.message).toMatch(/outcome is still unconfirmed/i);
});

test('employer status reports verified successful provider transactions and never exposes checkout URLs', async () => {
  const successfulPayment = payment({
    status: 'SUCCESSFUL',
    transactionId: '456789',
    metadata: { contractId, checkoutUrl: 'https://checkout.test' },
  });
  mockPrisma.contract.findFirst.mockResolvedValue(paymentStatusContract({ paymentRecord: successfulPayment }));

  const result = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });

  expect(result.payment.status).toBe('SUCCESSFUL');
  expect(result.contract.escrowStatus).toBe('FUNDED');
  expect(result).not.toHaveProperty('payment.checkoutUrl');
  expect(result.retryEligible).toBe(false);
  expect(result.cancelEligible).toBe(false);
});

test('employer payment status verifies returned transactions and keeps pending provider results processing', async () => {
  storedPayment = payment({
    transactionId: '456789',
    metadata: { contractId, checkoutUrl: 'https://checkout.test' },
  });
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentStatusContract({ paymentRecord: storedPayment }))
    .mockResolvedValueOnce(paymentContractLookup())
    .mockResolvedValueOnce(contractRecord())
    .mockImplementation(async () => paymentStatusContract({ paymentRecord: storedPayment }));
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'pending',
  });

  const result = await getEmployerContractPaymentStatus({
    contractId,
    employerId,
    providerReference,
    transactionId: '456789',
  });

  expect(verifyFlutterwaveTransaction).toHaveBeenCalledWith('456789');
  expect(result.payment.status).toBe('PROCESSING');
  expect(result.retryEligible).toBe(false);
  expect(result.cancelEligible).toBe(false);
  expect(result.providerConfirmationPending).toBe(true);
});

test('employer payment status cannot access another employer contract payment', async () => {
  mockPrisma.contract.findFirst.mockResolvedValue(null);

  await expect(getEmployerContractPaymentStatus({ contractId, employerId: '22222222-2222-4222-8222-222222222222', providerReference }))
    .rejects.toMatchObject({ status: 404 });
});

test('missing employer payment reference is rejected', async () => {
  await expect(getEmployerContractPaymentStatus({ contractId, employerId, providerReference: '' }))
    .rejects.toMatchObject({ status: 400 });
  expect(mockPrisma.contract.findFirst).not.toHaveBeenCalled();
});

test('successful and refunded contract payments cannot be cancelled or retried', async () => {
  const successfulPayment = payment({ status: 'SUCCESSFUL', transactionId: '456789' });
  mockPrisma.contract.findFirst.mockResolvedValueOnce(paymentStatusContract({ paymentRecord: successfulPayment }));

  const successful = await cancelEmployerContractPayment({ contractId, employerId, providerReference });

  expect(successful.payment.status).toBe('SUCCESSFUL');
  expect(successful.cancelEligible).toBe(false);
  expect(successful.retryEligible).toBe(false);
  expect(mockPrisma.payment.updateMany).not.toHaveBeenCalled();

  const refundedPayment = payment({ status: 'REFUNDED', transactionId: '456789' });
  mockPrisma.contract.findFirst.mockResolvedValueOnce(paymentStatusContract({
    status: 'ACTIVE',
    escrowStatus: 'REFUNDED',
    paymentRecord: refundedPayment,
  }));
  const refunded = await getEmployerContractPaymentStatus({ contractId, employerId, providerReference });
  expect(refunded.payment.status).toBe('REFUNDED');
  expect(refunded.retryEligible).toBe(false);
  expect(refunded.cancelEligible).toBe(false);
});

test('provider-confirmed failed or cancelled payment attempts are eligible for a fresh attempt', async () => {
  for (const finalStatus of ['FAILED', 'CANCELLED']) {
    const priorPayment = payment({ status: finalStatus, transactionId: '456789' });
    const record = contractRecord();
    record.freelanceDetails.escrow.payments = [priorPayment];
    mockPrisma.contract.findUnique.mockResolvedValue(record);

    const result = await initializeContractPayment({
      contractId,
      employerId,
      idempotencyKey: `retry-${finalStatus.toLowerCase()}`,
    });

    expect(result.payment.status).toBe('PENDING');
    expect(mockPrisma.payment.create.mock.calls.at(-1)[0].data.idempotencyKey).toBe(`retry-${finalStatus.toLowerCase()}`);
    expect(result.payment.providerReference).not.toBe(priorPayment.providerReference);
  }
});

test('cancellation of an unfinished checkout remains processing and non-retryable until provider reconciliation', async () => {
  storedPayment = payment({ metadata: { contractId, checkoutUrl: 'https://checkout.test' } });
  mockPrisma.contract.findFirst.mockImplementation(async () => paymentStatusContract({ paymentRecord: storedPayment }));
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data };
    return { count: 1 };
  });

  const result = await cancelEmployerContractPayment({ contractId, employerId, providerReference });

  expect(mockPrisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ status: 'PENDING', id: paymentId }),
    data: expect.objectContaining({
      status: 'PROCESSING',
      metadata: expect.objectContaining({ cancellationProviderReconciliationPending: true }),
    }),
  }));
  expect(result.payment.status).toBe('PROCESSING');
  expect(result.retryEligible).toBe(false);
  expect(result.providerConfirmationPending).toBe(true);
  expect(verifyFlutterwaveTransaction).not.toHaveBeenCalled();
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledTimes(1);
});

test('cancellation callback immediately verifies a matching Flutterwave transaction', async () => {
  storedPayment = payment({ metadata: { contractId, checkoutUrl: 'https://checkout.test' } });
  mockPrisma.contract.findFirst.mockImplementation(async () => paymentStatusContract({ paymentRecord: storedPayment }));
  mockPrisma.payment.updateMany.mockImplementation(async ({ where, data }) => {
    if (where.id === storedPayment.id && where.status === storedPayment.status) {
      storedPayment = { ...storedPayment, ...data };
      return { count: 1 };
    }
    return { count: 0 };
  });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({
    transactions: [{ id: 456789, tx_ref: providerReference }],
    totalPages: 1,
  });
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'cancelled',
  });

  const result = await cancelEmployerContractPayment({ contractId, employerId, providerReference });

  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledTimes(1);
  expect(verifyFlutterwaveTransaction).toHaveBeenCalledWith('456789');
  expect(result.payment.status).toBe('FAILED');
  expect(result.payment.providerCancellationConfirmed).toBe(true);
  expect(result.message).toMatch(/cancelled/i);
  expect(result.retryEligible).toBe(true);
});

test('cancellation immediately resolves a provider-confirmed failed transaction', async () => {
  storedPayment = payment({ metadata: { contractId, checkoutUrl: 'https://checkout.test' } });
  mockPrisma.contract.findFirst.mockImplementation(async () => paymentStatusContract({ paymentRecord: storedPayment }));
  mockPrisma.payment.findUnique.mockImplementation(async () => storedPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data, status: data.status ?? storedPayment.status };
    return { count: 1 };
  });
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data };
    return storedPayment;
  });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({
    transactions: [{ id: 456789, tx_ref: providerReference }],
    totalPages: 1,
  });
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'failed',
  });

  const result = await cancelEmployerContractPayment({ contractId, employerId, providerReference });

  expect(result.payment.status).toBe('FAILED');
  expect(result.retryEligible).toBe(true);
  expect(result.providerConfirmationPending).toBe(false);
  expect(getFlutterwaveTransactionByReference).toHaveBeenCalledTimes(1);
  expect(verifyFlutterwaveTransaction).toHaveBeenCalledWith('456789');
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('repeated contract cancellation preserves the original cancellation time', async () => {
  const cancellationRequestedAt = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  storedPayment = payment({
    status: 'PROCESSING',
    metadata: {
      contractId,
      checkoutUrl: 'https://checkout.test',
      cancellationRequestedAt,
      cancellationProviderReconciliationPending: true,
    },
  });
  mockPrisma.contract.findFirst.mockImplementation(async () => paymentStatusContract({ paymentRecord: storedPayment }));
  mockPrisma.payment.findUnique.mockImplementation(async () => storedPayment);
  mockPrisma.payment.updateMany.mockImplementation(async ({ data }) => {
    storedPayment = { ...storedPayment, ...data, status: data.status ?? storedPayment.status };
    return { count: 1 };
  });
  getFlutterwaveTransactionByReference.mockResolvedValueOnce({ transactions: [], totalPages: 0 });

  const result = await cancelEmployerContractPayment({ contractId, employerId, providerReference });

  expect(result.payment.status).toBe('PROCESSING');
  expect(storedPayment.metadata.cancellationRequestedAt).toBe(cancellationRequestedAt);
});

test('provider-confirmed Flutterwave cancellation becomes retry-eligible only after reconciliation', async () => {
  mockPrisma.contract.findFirst
    .mockResolvedValueOnce(paymentContractLookup())
    .mockResolvedValue(contractRecord());
  verifyFlutterwaveTransaction.mockResolvedValue({
    id: 456789,
    tx_ref: providerReference,
    amount: 525000,
    currency: 'NGN',
    status: 'cancelled',
  });

  await expect(verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' }))
    .rejects.toMatchObject({ status: 422, reconciliationComplete: true });

  expect(mockPrisma.payment.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      status: 'FAILED',
      metadata: expect.objectContaining({
        providerStatus: 'cancelled',
        verificationFailure: 'provider_payment_cancelled',
      }),
    }),
  }));
  expect(mockPrisma.escrow.update).not.toHaveBeenCalled();
});

test('a concurrent successful verification wins over cancellation', async () => {
  storedPayment = payment({ metadata: { contractId, checkoutUrl: 'https://checkout.test' } });
  mockPrisma.contract.findFirst.mockImplementation(async () => paymentStatusContract({ paymentRecord: storedPayment }));
  mockPrisma.payment.updateMany.mockImplementation(async () => {
    storedPayment = payment({ status: 'SUCCESSFUL', transactionId: '456789' });
    return { count: 0 };
  });

  const result = await cancelEmployerContractPayment({ contractId, employerId, providerReference });

  expect(result.payment.status).toBe('SUCCESSFUL');
  expect(result.contract.escrowStatus).toBe('FUNDED');
  expect(result.cancelEligible).toBe(false);
  expect(result.retryEligible).toBe(false);
});

test('a late failed verification cannot downgrade a successful funded payment', async () => {
  let currentPayment = payment();
  let escrowStatus = 'UNFUNDED';
  let resolveStaleVerification;
  mockPrisma.contract.findFirst.mockImplementation(async ({ select }) => select?.applicationId
    ? contractRecord()
    : {
      id: contractId,
      employerId,
      freelanceDetails: {
        currency: 'NGN',
        escrow: { id: escrowId, currency: 'NGN', payments: [currentPayment] },
      },
    });
  mockPrisma.payment.findUnique.mockImplementation(async () => currentPayment);
  mockPrisma.payment.update.mockImplementation(async ({ data }) => {
    currentPayment = { ...currentPayment, ...data };
    return currentPayment;
  });
  mockPrisma.escrow.findUnique.mockImplementation(async () => ({
    id: escrowId,
    status: escrowStatus,
    currency: 'NGN',
    grossAmount: new Prisma.Decimal('500000.00'),
    platformFeeAmount: new Prisma.Decimal('25000.00'),
    seekerNetAmount: new Prisma.Decimal('500000.00'),
  }));
  mockPrisma.escrow.update.mockImplementation(async ({ data }) => {
    escrowStatus = data.status;
    return {};
  });

  verifyFlutterwaveTransaction.mockImplementationOnce(() => new Promise((resolve) => { resolveStaleVerification = resolve; }));
  const staleVerification = verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });
  await new Promise((resolve) => setImmediate(resolve));
  verifyFlutterwaveTransaction.mockResolvedValueOnce({ id: 456789, tx_ref: providerReference, amount: 525000, currency: 'NGN', status: 'successful' });
  await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });
  resolveStaleVerification({ id: 456789, tx_ref: providerReference, amount: 525000, currency: 'NGN', status: 'failed' });
  const staleResult = await staleVerification;

  expect(staleResult.payment.status).toBe('SUCCESSFUL');
  expect(currentPayment.status).toBe('SUCCESSFUL');
  expect(escrowStatus).toBe('FUNDED');
  expect(mockPrisma.payment.update).toHaveBeenCalledTimes(1);
  expect(mockPrisma.escrow.update).toHaveBeenCalledTimes(1);
  expect(mockPrisma.financialLedgerEntry.createMany).toHaveBeenCalledTimes(1);
  const repeat = await verifyContractPayment({ contractId, employerId, providerReference, transactionId: '456789' });
  expect(repeat.payment.status).toBe('SUCCESSFUL');
  expect(verifyFlutterwaveTransaction).toHaveBeenCalledTimes(2);
  expect(mockPrisma.financialLedgerEntry.createMany).toHaveBeenCalledTimes(1);
});
