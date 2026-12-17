import { jest } from '@jest/globals';
import { Prisma } from '@prisma/client';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'withdrawal-execution-secret';
process.env.JWT_ISSUER = 'test-issuer';
process.env.JWT_AUDIENCE = 'test-audience';
process.env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED = 'true';
process.env.LEAMJOBS_FREELANCE_WITHDRAWALS_ENABLED = 'true';
process.env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = 'false';

const mockPrisma = {
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
  withdrawal: { findUnique: jest.fn(), findMany: jest.fn() },
  financialAuditLog: { create: jest.fn().mockResolvedValue({}) },
  payoutAttempt: { update: jest.fn().mockResolvedValue({}), findFirst: jest.fn(), updateMany: jest.fn() },
  providerWebhookEvent: {
    upsert: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
  },
};
const paystack = {
  isPaystackConfigured: jest.fn(() => true),
  createPaystackTransferRecipient: jest.fn(),
  createPaystackTransfer: jest.fn(),
  getPaystackTransferByReference: jest.fn(),
  getPaystackTransferByCode: jest.fn(),
  normalizePaystackTransferStatus: jest.fn((status) => status === 'success' ? 'SUCCESSFUL' : status === 'failed' ? 'FAILED' : status === 'reversed' ? 'REVERSED' : 'PROCESSING'),
};
const flutterwave = {
  isFlutterwaveConfigured: jest.fn(() => true),
  createFlutterwaveTransfer: jest.fn(),
  getFlutterwaveTransferById: jest.fn(),
  normalizeFlutterwaveTransferStatus: jest.fn((status) => ['SUCCESSFUL', 'FAILED', 'REVERSED'].includes(status) ? status : 'PROCESSING'),
  sanitizeFlutterwaveProviderMessage: jest.fn((message) => typeof message === 'string' ? message : null),
};
const decryptPayoutIdentifier = jest.fn((value) => value === 'encrypted-us-meta'
  ? JSON.stringify({
    routing_number: '101019644',
    swift_code: 'IRVTUS3N',
    bank_name: 'BANK OF AMERICA, N.A.',
    account_type: 'checking',
    beneficiary_address: '4 Newton Street, San Francisco',
    postal_code: '94105',
    street_number: '4',
    street_name: 'Newton Street',
  })
  : value === 'encrypted-transfer-metadata'
    ? JSON.stringify([{
      route: 'INTERNATIONAL_USD',
      routing_number: '101019644',
      swift_code: 'IRVTUS3N',
      bank_name: 'BANK OF AMERICA, N.A.',
      account_type: 'checking',
      beneficiary_address: '4 Newton Street, San Francisco',
      postal_code: '94105',
      street_number: '4',
      street_name: 'Newton Street',
      city: 'San Francisco',
    }])
  : '0123456789');
jest.unstable_mockModule('../src/config/database.js', () => ({ prisma: mockPrisma }));
jest.unstable_mockModule('../src/utils/payoutEncryption.js', () => ({ decryptPayoutIdentifier }));
jest.unstable_mockModule('../src/services/paystack.service.js', () => paystack);
jest.unstable_mockModule('../src/services/flutterwave.service.js', () => flutterwave);
const {
  executePendingWithdrawals,
  executeWithdrawal,
  reconcilePendingWithdrawals,
  reconcileWithdrawal,
  recoverFlutterwaveTransfer,
  withdrawalReference,
} = await import('../src/services/withdrawalExecution.service.js');
const { env } = await import('../src/config/env.js');

const withdrawalId = 'withdrawal-1';
let activeReconciliationEvent;
const baseWithdrawal = {
  id: withdrawalId,
  walletId: 'wallet-1',
  seekerId: 'seeker-1',
  payoutAccountId: 'account-1',
  amount: new Prisma.Decimal('80000.00'),
  withdrawalFeeAmount: new Prisma.Decimal('0.00'),
  payoutAmount: new Prisma.Decimal('80000.00'),
  currency: 'NGN',
  status: 'PENDING',
  provider: 'PAYSTACK',
  providerReference: null,
  payoutAccount: { userId: 'seeker-1', provider: 'PAYSTACK', payoutMethod: 'BANK_ACCOUNT', country: 'Nigeria', currency: 'NGN', bankCode: '058', accountName: 'Jane Doe', encryptedAccountNumber: 'encrypted', verifiedAt: new Date(), disabledAt: null },
  payout: null,
};

const setupTransaction = ({ finalStatus = 'SUCCESSFUL', withdrawal = baseWithdrawal } = {}) => {
  let latestAttemptReference = null;
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    withdrawal: { findUnique: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn() },
    payout: { create: jest.fn().mockImplementation(({ data }) => ({ id: 'payout-1', amount: data.amount, providerReference: 'lj_wd_withdrawal-1', status: 'PROCESSING' })), update: jest.fn(), updateMany: jest.fn() },
    payoutAttempt: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'attempt-1' }), findFirst: jest.fn().mockImplementation(async () => ({ id: 'attempt-1', providerReference: latestAttemptReference, status: 'PROCESSING' })), update: jest.fn(), updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
      const requestedReference = where.OR?.[1]?.providerReference;
      if (latestAttemptReference !== null && latestAttemptReference !== requestedReference) return { count: 0 };
      latestAttemptReference = data.providerReference;
      return { count: 1 };
    }) },
    wallet: { update: jest.fn() },
    financialLedgerEntry: { create: jest.fn() },
    financialAuditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const processing = { ...withdrawal, status: 'PROCESSING', provider: withdrawal.provider ?? withdrawal.payoutAccount.provider, providerReference: 'lj_wd_withdrawal-1', payout: { id: 'payout-1', amount: withdrawal.payoutAmount } };
  tx.withdrawal.findUnique.mockResolvedValueOnce(withdrawal).mockResolvedValueOnce(processing);
  tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'wallet-1', pendingWithdrawalBalance: withdrawal.amount, availableBalance: new Prisma.Decimal('20000.00') }]);
  mockPrisma.withdrawal.findUnique.mockResolvedValue({
    status: withdrawal.status,
    provider: withdrawal.provider,
    currency: withdrawal.currency,
    payoutAccount: withdrawal.payoutAccount,
  });
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(tx));
  mockPrisma.payoutAttempt.update.mockImplementation(async ({ data }) => {
    if (data.providerReference !== undefined) latestAttemptReference = data.providerReference;
    return {};
  });
  mockPrisma.payoutAttempt.updateMany.mockImplementation(async ({ where, data }) => {
    const requestedReference = where.OR?.[1]?.providerReference;
    if (latestAttemptReference !== null && latestAttemptReference !== requestedReference) return { count: 0 };
    latestAttemptReference = data.providerReference;
    return { count: 1 };
  });
  tx.setAttemptReference = (reference) => { latestAttemptReference = reference; };
  return tx;
};

const setupFlutterwaveRecovery = ({ transfer, attemptReference = null } = {}) => {
  const attempt = { id: 'attempt-recovery', providerReference: attemptReference, status: 'PROCESSING' };
  const withdrawal = {
    id: withdrawalId,
    seekerId: 'seeker-1',
    status: 'PROCESSING',
    provider: 'FLUTTERWAVE',
    providerReference: 'lj_wd_withdrawal-1',
    currency: 'USD',
    payout: {
      id: 'payout-recovery',
      amount: new Prisma.Decimal('1000.00'),
      recipientUserId: 'seeker-1',
      attempts: [attempt],
    },
  };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    withdrawal: {
      findUnique: jest.fn().mockResolvedValue(withdrawal),
    },
    payoutAttempt: {
      findFirst: jest.fn().mockResolvedValue(attempt),
      updateMany: jest.fn().mockImplementation(async ({ data }) => {
        attempt.providerReference = data.providerReference;
        return { count: 1 };
      }),
    },
    financialAuditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  mockPrisma.withdrawal.findUnique.mockResolvedValue(withdrawal);
  flutterwave.getFlutterwaveTransferById.mockResolvedValue(transfer);
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(tx));
  return { tx, withdrawal, attempt };
};

const executeFlutterwaveRequestFailure = async (error) => {
  setupTransaction({
    withdrawal: {
      ...baseWithdrawal,
      provider: null,
      payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
    },
  });
  flutterwave.createFlutterwaveTransfer.mockRejectedValue(error);
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const result = await executeWithdrawal(withdrawalId);
    return { result, calls: [...errorLog.mock.calls] };
  } finally {
    errorLog.mockRestore();
  }
};

const usUsdWithdrawal = (overrides = {}) => ({
  ...baseWithdrawal,
  amount: new Prisma.Decimal('1000.00'),
  payoutAmount: new Prisma.Decimal('1000.00'),
  currency: 'USD',
  status: 'PENDING',
  provider: 'FLUTTERWAVE',
  encryptedAccountNumberSnapshot: 'snapshot-us-account',
  encryptedTransferMetadataSnapshot: 'encrypted-transfer-metadata',
  payoutMethodSnapshot: 'BANK_ACCOUNT',
  payoutCountrySnapshot: 'United States',
  bankCodeSnapshot: null,
  bankNameSnapshot: 'BANK OF AMERICA, N.A.',
  accountNameSnapshot: 'Jane Doe',
  payoutAccount: {
    ...baseWithdrawal.payoutAccount,
    provider: 'FLUTTERWAVE',
    country: 'United States',
    currency: 'USD',
    bankCode: '999',
    encryptedAccountNumber: 'changed-account',
    encryptedPayoutMetadata: 'changed-metadata',
    verifiedAt: null,
  },
  ...overrides,
});

const setupFlutterwaveOutcome = ({
  transfer,
  attemptReference,
  withdrawalStatus = 'PROCESSING',
  amount = '1000.00',
  feeAmount = '0.00',
  payoutAmount = '1000.00',
  pendingWithdrawalBalance = amount,
} = {}) => {
  const tx = {
    $queryRaw: jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{
        id: 'wallet-1',
        pendingWithdrawalBalance: new Prisma.Decimal(pendingWithdrawalBalance),
        availableBalance: new Prisma.Decimal('0.00'),
      }]),
    withdrawal: {
      findUnique: jest.fn().mockResolvedValue({
        id: withdrawalId,
        walletId: 'wallet-1',
        amount: new Prisma.Decimal(amount),
        withdrawalFeeAmount: new Prisma.Decimal(feeAmount),
        currency: 'USD',
        status: withdrawalStatus,
        provider: 'FLUTTERWAVE',
        currency: 'USD',
        providerReference: 'lj_wd_withdrawal-1',
        payout: { id: 'payout-1', amount: new Prisma.Decimal(payoutAmount) },
      }),
      update: jest.fn(),
    },
    payoutAttempt: {
      findFirst: jest.fn().mockResolvedValue({ id: 'attempt-1', providerReference: attemptReference }),
      update: jest.fn(),
    },
    payout: { update: jest.fn() },
    wallet: { update: jest.fn() },
    financialLedgerEntry: { create: jest.fn() },
  };
  mockPrisma.withdrawal.findUnique.mockResolvedValue({
    id: withdrawalId,
    status: withdrawalStatus,
    provider: 'FLUTTERWAVE',
    currency: 'USD',
    providerReference: 'lj_wd_withdrawal-1',
    payout: {
      amount: new Prisma.Decimal(payoutAmount),
      attempts: [{ id: 'attempt-1', providerReference: attemptReference }],
    },
  });
  flutterwave.getFlutterwaveTransferById.mockResolvedValue(transfer);
  mockPrisma.$transaction.mockImplementation(async (callback) => callback(tx));
  return tx;
};

beforeEach(() => {
  jest.clearAllMocks();
  activeReconciliationEvent = null;
  mockPrisma.$queryRaw.mockResolvedValue([]);
  mockPrisma.providerWebhookEvent.findMany.mockResolvedValue([]);
  mockPrisma.providerWebhookEvent.upsert.mockImplementation(async ({ create, update }) => {
    if (!activeReconciliationEvent) {
      activeReconciliationEvent = {
        id: 'reconciliation-event-1',
        attempts: 0,
        processedAt: null,
        processingStartedAt: null,
        claimToken: null,
        lastError: null,
        ...create,
      };
    } else {
      activeReconciliationEvent = { ...activeReconciliationEvent, ...update };
    }
    return activeReconciliationEvent;
  });
  mockPrisma.providerWebhookEvent.findUnique.mockImplementation(async () => activeReconciliationEvent);
  mockPrisma.providerWebhookEvent.updateMany.mockImplementation(async ({ where, data }) => {
    if (Object.hasOwn(where, 'provider_providerEventId')) {
      throw new Error('updateMany must use scalar provider and providerEventId filters');
    }
    if (!activeReconciliationEvent) return { count: 0 };
    if (where.claimToken && activeReconciliationEvent.claimToken !== where.claimToken) return { count: 0 };
    if (where.processedAt === null && activeReconciliationEvent.processedAt) return { count: 0 };
    if (where.processedAt?.not === null && !activeReconciliationEvent.processedAt) return { count: 0 };
    if (data.attempts?.increment) {
      const now = data.processingStartedAt;
      const leaseCutoff = new Date(now.getTime() - 2 * 60 * 1000);
      const leaseActive = activeReconciliationEvent.processingStartedAt
        && activeReconciliationEvent.processingStartedAt > leaseCutoff;
      const retryNotDue = activeReconciliationEvent.nextAttemptAt
        && activeReconciliationEvent.nextAttemptAt > now;
      if (activeReconciliationEvent.processedAt || leaseActive || retryNotDue) return { count: 0 };
    }
    activeReconciliationEvent = {
      ...activeReconciliationEvent,
      ...data,
      ...(data.attempts?.increment ? { attempts: activeReconciliationEvent.attempts + data.attempts.increment } : {}),
    };
    return { count: 1 };
  });
  env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED = true;
  env.LEAMJOBS_FREELANCE_WITHDRAWALS_ENABLED = true;
  env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = false;
  paystack.createPaystackTransferRecipient.mockResolvedValue({ recipient_code: 'RCP_test' });
  paystack.createPaystackTransfer.mockResolvedValue({ transfer_code: 'TRF_test', reference: 'lj_wd_withdrawal-1', status: 'success', amount: 8000000, currency: 'NGN' });
  flutterwave.createFlutterwaveTransfer.mockResolvedValue({ id: 12345, reference: 'lj_wd_withdrawal-1', status: 'SUCCESSFUL', amount: 80000, currency: 'NGN' });
  flutterwave.getFlutterwaveTransferById.mockResolvedValue(null);
});

test('generates a deterministic Paystack reference within the 50-character limit', () => {
  const withdrawalId = '12345678-1234-4234-8234-123456789012';
  expect(withdrawalReference(withdrawalId)).toBe('lj_wd_12345678-1234-4234-8234-123456789012');
  expect(withdrawalReference(withdrawalId)).toHaveLength(42);
  expect(withdrawalReference(withdrawalId).length).toBeLessThanOrEqual(50);
});

test('successful Paystack transfer finalizes the reservation once', async () => {
  const tx = setupTransaction();
  const result = await executeWithdrawal(withdrawalId);
  expect(result.status).toBe('SUCCESSFUL');
  expect(tx.wallet.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ pendingWithdrawalBalance: { decrement: new Prisma.Decimal('80000.00') } }) }));
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entryType: 'WITHDRAWAL_SUCCESSFUL', idempotencyKey: `${withdrawalId}:successful` }) }));
});

test('disabled withdrawal feature blocks pending transfer execution before creating a payout', async () => {
  setupTransaction();
  env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED = false;

  await expect(executeWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 503 });

  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  expect(paystack.createPaystackTransferRecipient).not.toHaveBeenCalled();
  expect(paystack.createPaystackTransfer).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('worker does not claim pending withdrawals while execution is disabled', async () => {
  env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED = false;

  await expect(executePendingWithdrawals()).resolves.toEqual([]);

  expect(mockPrisma.withdrawal.findMany).not.toHaveBeenCalled();
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
});

test('provider reconciliation remains available while new transfer execution is disabled', async () => {
  env.LEAMJOBS_FREELANCE_PAYMENTS_ENABLED = false;
  mockPrisma.withdrawal.findUnique.mockResolvedValue({
    id: withdrawalId,
    status: 'PROCESSING',
    provider: 'PAYSTACK',
    providerReference: 'lj_wd_withdrawal-1',
    payout: { attempts: [{ providerReference: 'TRF_test' }] },
  });
  paystack.getPaystackTransferByCode.mockResolvedValue(null);

  await expect(reconcileWithdrawal(withdrawalId)).resolves.toEqual({ status: 'PROCESSING', unresolved: true });

  expect(paystack.getPaystackTransferByCode).toHaveBeenCalledWith('TRF_test');
  expect(mockPrisma.financialAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      entityType: 'WITHDRAWAL',
      entityId: withdrawalId,
      action: 'RECONCILED',
      reason: 'Provider reconciliation attempted',
    }),
  }));
  expect(paystack.createPaystackTransfer).not.toHaveBeenCalled();
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
});

test('new Flutterwave payouts send the saved net NGN amount in naira and finalize the reservation', async () => {
  const flwWithdrawal = {
    ...baseWithdrawal,
    provider: null,
    payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
  };
  const tx = setupTransaction({ withdrawal: flwWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockResolvedValue({
    id: 12345,
    reference: 'lj_wd_withdrawal-1',
    status: 'SUCCESSFUL',
    amount: 80000,
    currency: 'NGN',
  });

  const result = await executeWithdrawal(withdrawalId);

  expect(result.status).toBe('SUCCESSFUL');
  expect(tx.payout.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ provider: 'FLUTTERWAVE', amount: new Prisma.Decimal('80000.00') }),
  }));
  expect(flutterwave.createFlutterwaveTransfer).toHaveBeenCalledWith(expect.objectContaining({
    amount: '80000',
    accountNumber: '0123456789',
    bankCode: '058',
    beneficiaryName: 'Jane Doe',
  }));
  expect(paystack.createPaystackTransfer).not.toHaveBeenCalled();
  expect(tx.wallet.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ pendingWithdrawalBalance: { decrement: new Prisma.Decimal('80000.00') } }),
  }));
});

test('payout execution uses the immutable destination snapshot instead of changed account details', async () => {
  const snapshottedWithdrawal = {
    ...baseWithdrawal,
    provider: 'FLUTTERWAVE',
    payoutMethodSnapshot: 'BANK_ACCOUNT',
    payoutCountrySnapshot: 'Nigeria',
    bankCodeSnapshot: '044',
    bankNameSnapshot: 'Snapshot Bank',
    accountNameSnapshot: 'Original Beneficiary',
    encryptedAccountNumberSnapshot: 'snapshot-encrypted-identifier',
    accountNumberLast4Snapshot: '7890',
    payoutAccountVerifiedAtSnapshot: new Date(),
    payoutAccount: {
      ...baseWithdrawal.payoutAccount,
      provider: 'PAYSTACK',
      bankCode: '058',
      bankName: 'Updated Bank',
      accountName: 'Updated Beneficiary',
      encryptedAccountNumber: 'updated-encrypted-identifier',
    },
  };
  const tx = setupTransaction({ withdrawal: snapshottedWithdrawal });

  await executeWithdrawal(withdrawalId);

  expect(decryptPayoutIdentifier).toHaveBeenCalledWith('snapshot-encrypted-identifier');
  expect(flutterwave.createFlutterwaveTransfer).toHaveBeenCalledWith(expect.objectContaining({
    bankCode: '044',
    beneficiaryName: 'Original Beneficiary',
  }));
  expect(paystack.createPaystackTransfer).not.toHaveBeenCalled();
});

test('does not execute a US/USD withdrawal when no approved settlement route is available', async () => {
  const usWithdrawal = {
    ...baseWithdrawal,
    currency: 'USD',
    provider: 'FLUTTERWAVE',
    payoutAccount: {
      ...baseWithdrawal.payoutAccount,
      provider: 'FLUTTERWAVE',
      country: 'United States',
      currency: 'USD',
      bankCode: '101019644',
      encryptedPayoutMetadata: 'encrypted-us-meta',
      verifiedAt: null,
    },
  };
  setupTransaction({ withdrawal: usWithdrawal });

  await expect(executeWithdrawal(withdrawalId)).rejects.toThrow(/approved beneficiary verification and settlement route/i);

  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
});

test('USD execution remains blocked even when a USD feature flag is enabled without an approved route', async () => {
  env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = true;
  const usWithdrawal = usUsdWithdrawal({
    accountNumberLast4Snapshot: '1872',
    payoutAccount: {
      ...usUsdWithdrawal().payoutAccount,
      bankName: 'Changed Bank',
      accountName: 'Changed Name',
    },
  });
  setupTransaction({ withdrawal: usWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockResolvedValue({
    id: 9234,
    reference: 'lj_wd_withdrawal-1',
    status: 'NEW',
    amount: 1000,
    currency: 'USD',
  });

  await expect(executeWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 503 });
  expect(decryptPayoutIdentifier).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(paystack.createPaystackTransfer).not.toHaveBeenCalled();
});

test('does not execute USD withdrawal without a verified route, regardless of account-number snapshot', async () => {
  env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = true;
  const tx = setupTransaction({ withdrawal: usUsdWithdrawal({ encryptedAccountNumberSnapshot: null }) });

  await expect(executeWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 503 });

  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(paystack.createPaystackTransfer).not.toHaveBeenCalled();
  expect(decryptPayoutIdentifier).not.toHaveBeenCalledWith('changed-account');
  expect(tx.payout.create).not.toHaveBeenCalled();
  expect(tx.payoutAttempt.create).not.toHaveBeenCalled();
  expect(tx.withdrawal.updateMany).not.toHaveBeenCalled();
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('does not execute USD withdrawal without a verified route, regardless of metadata snapshot', async () => {
  env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = true;
  const tx = setupTransaction({ withdrawal: usUsdWithdrawal({ encryptedTransferMetadataSnapshot: null }) });

  await expect(executeWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 503 });

  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(paystack.createPaystackTransfer).not.toHaveBeenCalled();
  expect(decryptPayoutIdentifier).not.toHaveBeenCalledWith('changed-metadata');
  expect(tx.payout.create).not.toHaveBeenCalled();
  expect(tx.payoutAttempt.create).not.toHaveBeenCalled();
  expect(tx.withdrawal.updateMany).not.toHaveBeenCalled();
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('USD transfer execution fails closed before decryption while no route is approved', async () => {
  env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = true;
  const tx = setupTransaction({ withdrawal: usUsdWithdrawal() });

  await expect(executeWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 503 });

  expect(decryptPayoutIdentifier).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(paystack.createPaystackTransfer).not.toHaveBeenCalled();
  expect(tx.payout.create).not.toHaveBeenCalled();
  expect(tx.payoutAttempt.create).not.toHaveBeenCalled();
  expect(tx.withdrawal.updateMany).not.toHaveBeenCalled();
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('worker does not claim an unapproved USD withdrawal', async () => {
  env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = true;
  setupTransaction({ withdrawal: usUsdWithdrawal() });
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);

  await expect(executePendingWithdrawals()).resolves.toEqual([]);

  expect(mockPrisma.withdrawal.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { status: 'PENDING', currency: 'NGN' },
  }));
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('USD metadata is not decrypted or submitted while no route is approved', async () => {
  env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = true;
  const tx = setupTransaction({ withdrawal: usUsdWithdrawal() });

  await expect(executeWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 503 });

  expect(decryptPayoutIdentifier).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(tx.payout.create).not.toHaveBeenCalled();
  expect(tx.payoutAttempt.create).not.toHaveBeenCalled();
  expect(tx.withdrawal.updateMany).not.toHaveBeenCalled();
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('a USD withdrawal is not submitted while its settlement route is unavailable', async () => {
  env.LEAMJOBS_FREELANCE_USD_WITHDRAWALS_ENABLED = true;
  const usWithdrawal = {
    ...baseWithdrawal,
    amount: new Prisma.Decimal('1000.00'),
    payoutAmount: new Prisma.Decimal('1000.00'),
    currency: 'USD',
    provider: 'FLUTTERWAVE',
    encryptedAccountNumberSnapshot: 'snapshot-us-account',
    encryptedTransferMetadataSnapshot: 'encrypted-transfer-metadata',
    payoutMethodSnapshot: 'BANK_ACCOUNT',
    payoutCountrySnapshot: 'United States',
    bankNameSnapshot: 'BANK OF AMERICA, N.A.',
    accountNameSnapshot: 'Jane Doe',
    payoutAccount: {
      ...baseWithdrawal.payoutAccount,
      provider: 'FLUTTERWAVE',
      country: 'United States',
      currency: 'USD',
      bankCode: null,
      verifiedAt: null,
    },
  };
  setupTransaction({ withdrawal: usWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockRejectedValue(Object.assign(new Error('timeout'), {
    name: 'FlutterwaveRequestError',
    outcomeUnknown: true,
    status: 502,
  }));

  await expect(executeWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 503 });
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
});

test('Flutterwave transfer failures release the gross reservation', async () => {
  const flwWithdrawal = {
    ...baseWithdrawal,
    provider: null,
    payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
  };
  const tx = setupTransaction({ withdrawal: flwWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockResolvedValue({
    id: 12346,
    reference: 'lj_wd_withdrawal-1',
    status: 'FAILED',
    amount: 80000,
    currency: 'NGN',
    complete_message: 'Bank rejected transfer',
  });

  const result = await executeWithdrawal(withdrawalId);

  expect(result.status).toBe('FAILED');
  expect(tx.wallet.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      availableBalance: { increment: new Prisma.Decimal('80000.00') },
      pendingWithdrawalBalance: { decrement: new Prisma.Decimal('80000.00') },
    }),
  }));
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ entryType: 'WITHDRAWAL_FAILED_REVERSAL' }),
  }));
});

test('execution cannot replace a concurrently associated transfer or finalize the conflicting result', async () => {
  const flwWithdrawal = {
    ...baseWithdrawal,
    provider: null,
    payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
  };
  const tx = setupTransaction({ withdrawal: flwWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockImplementation(async () => {
    tx.setAttemptReference('12345');
    return {
      id: 98765,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 80000,
      currency: 'NGN',
    };
  });

  await expect(executeWithdrawal(withdrawalId)).resolves.toMatchObject({
    status: 'PROCESSING',
    unresolved: true,
    manualReviewRequired: true,
    message: expect.stringContaining('conflicting provider transfer ID'),
  });

  expect(mockPrisma.payoutAttempt.updateMany).toHaveBeenCalledWith({
    where: {
      id: 'attempt-1',
      OR: [{ providerReference: null }, { providerReference: '98765' }],
    },
    data: { failureReason: null, providerReference: '98765' },
  });
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.withdrawal.update).not.toHaveBeenCalled();
  expect(tx.payout.update).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL' }),
  }));
  expect(tx.payout.update).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'FAILED' }),
  }));
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('execution can associate a verified transfer ID when no association exists', async () => {
  const flwWithdrawal = {
    ...baseWithdrawal,
    provider: null,
    payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
  };
  const tx = setupTransaction({ withdrawal: flwWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockResolvedValue({
    id: 12345,
    reference: 'lj_wd_withdrawal-1',
    status: 'SUCCESSFUL',
    amount: 80000,
    currency: 'NGN',
  });

  await expect(executeWithdrawal(withdrawalId)).resolves.toMatchObject({ status: 'SUCCESSFUL' });

  expect(mockPrisma.payoutAttempt.updateMany).toHaveBeenCalledWith({
    where: {
      id: 'attempt-1',
      OR: [{ providerReference: null }, { providerReference: '12345' }],
    },
    data: { failureReason: null, providerReference: '12345' },
  });
});

test('execution accepts an already associated matching transfer ID', async () => {
  const flwWithdrawal = {
    ...baseWithdrawal,
    provider: null,
    payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
  };
  const tx = setupTransaction({ withdrawal: flwWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockImplementation(async () => {
    tx.setAttemptReference('12345');
    return {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 80000,
      currency: 'NGN',
    };
  });

  await expect(executeWithdrawal(withdrawalId)).resolves.toMatchObject({ status: 'SUCCESSFUL' });
  expect(mockPrisma.payoutAttempt.updateMany).toHaveBeenCalledTimes(1);
});

test('logs safe diagnostic metadata for a definitive Flutterwave rejection', async () => {
  const { result, calls } = await executeFlutterwaveRequestFailure(Object.assign(new Error('rejected'), {
    name: 'FlutterwaveRequestError',
    status: 422,
    outcomeUnknown: false,
    originalHttpStatus: 422,
    providerStatus: 'error',
    providerCode: 'INVALID_ACCOUNT',
    providerMessage: 'Account [REDACTED] could not be verified',
  }));

  expect(result).toMatchObject({ status: 'FAILED' });
  expect(calls).toContainEqual([
    'flutterwave_withdrawal_request_failed',
    {
      withdrawalId,
      provider: 'FLUTTERWAVE',
      originalHttpStatus: 422,
      providerStatus: 'error',
      providerCode: 'INVALID_ACCOUNT',
      providerMessage: 'Account [REDACTED] could not be verified',
      normalizedStatus: 422,
      outcomeUnknown: false,
    },
  ]);
});

test('logs unknown Flutterwave request outcomes without changing processing status', async () => {
  const { result, calls } = await executeFlutterwaveRequestFailure(Object.assign(new Error('timeout'), {
    name: 'FlutterwaveRequestError',
    status: 502,
    outcomeUnknown: true,
    originalHttpStatus: 504,
    providerStatus: 'error',
    providerCode: 'TEMPORARY_FAILURE',
    providerMessage: 'Account [REDACTED] could not be verified',
  }));

  expect(result).toMatchObject({ status: 'PROCESSING', manualReviewRequired: true });
  expect(calls).toContainEqual([
    'flutterwave_withdrawal_request_failed',
    expect.objectContaining({
      withdrawalId,
      providerMessage: 'Account [REDACTED] could not be verified',
      outcomeUnknown: true,
    }),
  ]);
});

test('Flutterwave withdrawal diagnostics exclude payout details and raw provider response', async () => {
  const error = Object.assign(new Error('do not log this provider message'), {
    name: 'FlutterwaveRequestError',
    status: 422,
    outcomeUnknown: false,
    originalHttpStatus: 422,
    providerStatus: 'error',
    providerCode: 'INVALID_ACCOUNT',
    providerMessage: 'Contact [REDACTED] at [REDACTED], account [REDACTED]',
    rawProviderResponse: 'raw-provider-response-must-not-be-logged',
  });
  const { calls } = await executeFlutterwaveRequestFailure(error);
  const serializedCalls = JSON.stringify(calls);

  expect(serializedCalls).toContain('flutterwave_withdrawal_request_failed');
  expect(serializedCalls).not.toContain('raw-provider-response-must-not-be-logged');
  expect(serializedCalls).not.toContain('do not log this provider message');
  expect(serializedCalls).toContain('Contact [REDACTED] at [REDACTED], account [REDACTED]');
  expect(serializedCalls).not.toContain('jane@example.com');
  expect(serializedCalls).not.toContain('+234 803-123-4567');
  expect(serializedCalls).not.toContain('123456789012');
  expect(serializedCalls).not.toContain('0123456789');
  expect(serializedCalls).not.toContain('Jane Doe');
});

test('definitive Flutterwave pre-submission rejection releases reservation without storing a merchant reference as transfer ID', async () => {
  const flwWithdrawal = {
    ...baseWithdrawal,
    provider: null,
    payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
  };
  const tx = setupTransaction({ withdrawal: flwWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockRejectedValue(Object.assign(new Error('rejected'), {
    name: 'FlutterwaveRequestError',
    outcomeUnknown: false,
    status: 422,
  }));

  await expect(executeWithdrawal(withdrawalId)).resolves.toMatchObject({ status: 'FAILED' });

  expect(tx.wallet.update).toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ entryType: 'WITHDRAWAL_FAILED_REVERSAL' }),
  }));
  expect(tx.payoutAttempt.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 'attempt-1' },
    data: expect.not.objectContaining({ providerReference: 'lj_wd_withdrawal-1' }),
  }));
  expect(mockPrisma.payoutAttempt.updateMany).not.toHaveBeenCalled();
});

test('a pre-submission rejection cannot release a reservation after a transfer was associated', async () => {
  const flwWithdrawal = {
    ...baseWithdrawal,
    provider: null,
    payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
  };
  const tx = setupTransaction({ withdrawal: flwWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockImplementation(async () => {
    tx.setAttemptReference('12345');
    throw Object.assign(new Error('rejected'), {
      name: 'FlutterwaveRequestError',
      outcomeUnknown: false,
      status: 422,
    });
  });

  await expect(executeWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 409 });

  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('an unknown Flutterwave transfer outcome keeps the reservation pending to prevent duplicate payouts', async () => {
  const flwWithdrawal = {
    ...baseWithdrawal,
    provider: null,
    payoutAccount: { ...baseWithdrawal.payoutAccount, provider: 'FLUTTERWAVE' },
  };
  const tx = setupTransaction({ withdrawal: flwWithdrawal });
  flutterwave.createFlutterwaveTransfer.mockRejectedValue(Object.assign(new Error('timeout'), {
    name: 'FlutterwaveRequestError',
    outcomeUnknown: true,
    status: 502,
  }));

  await expect(executeWithdrawal(withdrawalId)).resolves.toMatchObject({
    status: 'PROCESSING',
    unresolved: true,
    manualReviewRequired: true,
    message: expect.stringContaining('do not submit another payout'),
  });
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).toHaveBeenCalledTimes(1);
  expect(mockPrisma.payoutAttempt.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'PROCESSING' }),
  }));
});

test('Flutterwave reconciliation without a transfer ID remains visible for manual review', async () => {
  setupTransaction();
  mockPrisma.withdrawal.findUnique.mockResolvedValue({
    id: withdrawalId,
    status: 'PROCESSING',
    provider: 'FLUTTERWAVE',
    providerReference: 'lj_wd_withdrawal-1',
    payout: { attempts: [{ providerReference: null, failureReason: 'Flutterwave transfer ID was not recorded.' }] },
  });

  await expect(reconcileWithdrawal(withdrawalId)).resolves.toMatchObject({
    status: 'PROCESSING',
    unresolved: true,
    manualReviewRequired: true,
    message: 'Flutterwave transfer ID was not recorded.',
  });
  expect(flutterwave.getFlutterwaveTransferById).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('admin recovery associates only a provider-verified original transfer and audits the actor', async () => {
  const verifiedTransfer = {
    id: 12345,
    reference: 'lj_wd_withdrawal-1',
    status: 'NEW',
    amount: 1000,
    currency: 'USD',
  };
  const { tx } = setupFlutterwaveRecovery({ transfer: verifiedTransfer });

  await expect(recoverFlutterwaveTransfer(withdrawalId, '12345', 'admin-1')).resolves.toEqual({
    status: 'PROCESSING',
    unresolved: true,
    transferAssociated: true,
  });

  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledWith('12345');
  expect(tx.payoutAttempt.updateMany).toHaveBeenCalledWith({
    where: {
      id: 'attempt-recovery',
      status: 'PROCESSING',
      OR: [{ providerReference: null }, { providerReference: '12345' }],
    },
    data: { providerReference: '12345' },
  });
  expect(tx.financialAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      actorUserId: 'admin-1',
      entityType: 'WITHDRAWAL',
      entityId: withdrawalId,
      action: 'VERIFIED',
      amount: new Prisma.Decimal('1000.00'),
      currency: 'USD',
      metadata: expect.objectContaining({
        transferId: '12345',
        verification: 'Flutterwave transfer lookup',
      }),
    }),
  }));
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('repeated recovery of the same verified transfer is safe and idempotent', async () => {
  setupFlutterwaveRecovery({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'NEW',
      amount: 1000,
      currency: 'USD',
    },
  });

  await recoverFlutterwaveTransfer(withdrawalId, '12345', 'admin-1');
  await expect(recoverFlutterwaveTransfer(withdrawalId, '12345', 'admin-1')).resolves.toMatchObject({
    status: 'PROCESSING',
    transferAssociated: true,
  });

  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledTimes(2);
});

test.each([
  ['reference', { reference: 'lj_wd_other' }],
  ['amount', { amount: 1001 }],
  ['currency', { currency: 'NGN' }],
])('admin recovery rejects a provider-verified transfer with mismatched %s', async (_label, mismatch) => {
  setupFlutterwaveRecovery({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
      ...mismatch,
    },
  });

  await expect(recoverFlutterwaveTransfer(withdrawalId, '12345', 'admin-1')).rejects.toMatchObject({ status: 409 });

  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('admin recovery with no provider result leaves the withdrawal unresolved and unchanged', async () => {
  setupFlutterwaveRecovery({ transfer: null });

  await expect(recoverFlutterwaveTransfer(withdrawalId, '12345', 'admin-1')).rejects.toMatchObject({ status: 404 });

  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('admin recovery rejects a payout whose recipient does not own the withdrawal', async () => {
  const { withdrawal } = setupFlutterwaveRecovery({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'NEW',
      amount: 1000,
      currency: 'USD',
    },
  });
  withdrawal.payout.recipientUserId = 'another-seeker';

  await expect(recoverFlutterwaveTransfer(withdrawalId, '12345', 'admin-1')).rejects.toMatchObject({ status: 409 });

  expect(flutterwave.getFlutterwaveTransferById).not.toHaveBeenCalled();
  expect(mockPrisma.$transaction).not.toHaveBeenCalled();
});

test('duplicate admin recovery cannot associate a second transfer', async () => {
  setupFlutterwaveRecovery({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'NEW',
      amount: 1000,
      currency: 'USD',
    },
  });
  await recoverFlutterwaveTransfer(withdrawalId, '12345', 'admin-1');
  mockPrisma.withdrawal.findUnique.mockResolvedValue({
    id: withdrawalId,
    seekerId: 'seeker-1',
    status: 'PROCESSING',
    provider: 'FLUTTERWAVE',
    providerReference: 'lj_wd_withdrawal-1',
    currency: 'USD',
    payout: {
      id: 'payout-recovery',
      amount: new Prisma.Decimal('1000.00'),
      recipientUserId: 'seeker-1',
      attempts: [{ id: 'attempt-recovery', providerReference: '12345', status: 'PROCESSING' }],
    },
  });

  await expect(recoverFlutterwaveTransfer(withdrawalId, '98765', 'admin-1')).rejects.toMatchObject({ status: 409 });

  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledTimes(1);
});

test('a conflicting Flutterwave outcome cannot finalize or mutate reserved funds', async () => {
  const tx = setupFlutterwaveOutcome({
    attemptReference: '12345',
    transfer: {
      id: 98765,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
    },
  });

  await expect(reconcileWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 409 });

  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.withdrawal.update).not.toHaveBeenCalled();
  expect(tx.payout.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('a matching Flutterwave transfer ID follows the existing success outcome path', async () => {
  const tx = setupFlutterwaveOutcome({
    attemptReference: '12345',
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
    },
  });

  await expect(reconcileWithdrawal(withdrawalId)).resolves.toEqual({ status: 'SUCCESSFUL' });

  expect(tx.wallet.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ pendingWithdrawalBalance: { decrement: new Prisma.Decimal('1000.00') } }),
  }));
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ entryType: 'WITHDRAWAL_SUCCESSFUL', idempotencyKey: `${withdrawalId}:successful` }),
  }));
  const completedAt = tx.withdrawal.update.mock.calls[0][0].data.completedAt;
  expect(tx.payout.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL', processedAt: completedAt }),
  }));
  expect(tx.payoutAttempt.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL', processedAt: completedAt }),
  }));
  expect(tx.withdrawal.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'SUCCESSFUL', completedAt }),
  }));
});

test('confirmed Flutterwave failure releases its reservation and ledger entry once', async () => {
  const tx = setupFlutterwaveOutcome({
    attemptReference: '12345',
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'FAILED',
      amount: 1000,
      currency: 'USD',
      failure_reason: 'Beneficiary bank rejected transfer',
    },
  });

  await expect(reconcileWithdrawal(withdrawalId)).resolves.toEqual({ status: 'FAILED' });
  const failedAt = tx.withdrawal.update.mock.calls[0][0].data.failedAt;
  expect(tx.payout.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'FAILED', failedAt }),
  }));
  expect(tx.payoutAttempt.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ status: 'FAILED', processedAt: failedAt }),
  }));
  expect(tx.wallet.update).toHaveBeenCalledTimes(1);
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledTimes(1);
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      entryType: 'WITHDRAWAL_FAILED_REVERSAL',
      idempotencyKey: `${withdrawalId}:failed-reversal`,
    }),
  }));
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('pending Flutterwave verification retains the reservation and schedules a retry', async () => {
  const tx = setupFlutterwaveOutcome({
    attemptReference: '12345',
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'PENDING',
      amount: 1000,
      currency: 'USD',
    },
  });

  const result = await reconcileWithdrawal(withdrawalId);

  expect(result).toMatchObject({ status: 'PROCESSING', unresolved: true });
  expect(result.nextAttemptAt).toBeInstanceOf(Date);
  expect(activeReconciliationEvent.nextAttemptAt).toEqual(result.nextAttemptAt);
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('a reconciliation audit write failure does not alter a confirmed provider outcome', async () => {
  const tx = setupFlutterwaveOutcome({
    attemptReference: '12345',
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
    },
  });
  mockPrisma.financialAuditLog.create.mockRejectedValueOnce(new Error('audit store unavailable'));
  const logError = jest.spyOn(console, 'error').mockImplementation(() => {});

  try {
    await expect(reconcileWithdrawal(withdrawalId)).resolves.toEqual({ status: 'SUCCESSFUL' });
  } finally {
    logError.mockRestore();
  }

  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledWith('12345');
  expect(tx.wallet.update).toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ entryType: 'WITHDRAWAL_SUCCESSFUL' }),
  }));
});

test('pays the saved net amount and records the withdrawal charge separately', async () => {
  const feeWithdrawal = {
    ...baseWithdrawal,
    withdrawalFeeAmount: new Prisma.Decimal('4000.00'),
    payoutAmount: new Prisma.Decimal('76000.00'),
  };
  const tx = setupTransaction({ withdrawal: feeWithdrawal });
  paystack.createPaystackTransfer.mockResolvedValue({ transfer_code: 'TRF_test', reference: 'lj_wd_withdrawal-1', status: 'success', amount: 7600000, currency: 'NGN' });

  const result = await executeWithdrawal(withdrawalId);

  expect(result.status).toBe('SUCCESSFUL');
  expect(tx.payout.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ amount: new Prisma.Decimal('76000.00') }),
  }));
  expect(paystack.createPaystackTransfer).toHaveBeenCalledWith(expect.objectContaining({ amount: '76000' }));
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ entryType: 'WITHDRAWAL_SUCCESSFUL', amount: new Prisma.Decimal('76000.00') }),
  }));
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ entryType: 'WITHDRAWAL_FEE', amount: new Prisma.Decimal('4000.00'), idempotencyKey: `${withdrawalId}:fee` }),
  }));
});

test('confirmed Paystack failure releases the reservation exactly once', async () => {
  const tx = setupTransaction({ finalStatus: 'FAILED' });
  paystack.createPaystackTransfer.mockResolvedValue({ transfer_code: 'TRF_test', reference: 'lj_wd_withdrawal-1', status: 'failed', amount: 8000000, currency: 'NGN', failure_reason: 'rejected' });
  const result = await executeWithdrawal(withdrawalId);
  expect(result.status).toBe('FAILED');
  expect(tx.wallet.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ availableBalance: { increment: new Prisma.Decimal('80000.00') }, pendingWithdrawalBalance: { decrement: new Prisma.Decimal('80000.00') } }) }));
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entryType: 'WITHDRAWAL_FAILED_REVERSAL', idempotencyKey: `${withdrawalId}:failed-reversal` }) }));
});

test('pending provider status preserves the wallet reservation', async () => {
  const tx = setupTransaction();
  paystack.createPaystackTransfer.mockResolvedValue({ transfer_code: 'TRF_test', reference: 'lj_wd_withdrawal-1', status: 'pending', amount: 8000000, currency: 'NGN' });
  paystack.getPaystackTransferByReference.mockResolvedValue({ reference: 'lj_wd_withdrawal-1', status: 'pending' });
  const result = await executeWithdrawal(withdrawalId);
  expect(result.status).toBe('PROCESSING');
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('retrying a submitted processing withdrawal does not initiate a second transfer', async () => {
  const tx = setupTransaction();
  paystack.createPaystackTransfer.mockResolvedValue({ transfer_code: 'TRF_test', reference: 'lj_wd_withdrawal-1', status: 'pending', amount: 8000000, currency: 'NGN' });
  paystack.getPaystackTransferByReference.mockResolvedValue({ reference: 'lj_wd_withdrawal-1', status: 'pending' });

  await expect(executeWithdrawal(withdrawalId)).resolves.toMatchObject({ status: 'PROCESSING' });
  mockPrisma.withdrawal.findUnique.mockResolvedValue({
    status: 'PROCESSING',
    provider: 'PAYSTACK',
    currency: 'NGN',
    payoutAccount: { provider: 'PAYSTACK' },
  });
  await expect(executeWithdrawal(withdrawalId)).resolves.toEqual({ status: 'PROCESSING', alreadyHandled: true });

  expect(paystack.createPaystackTransfer).toHaveBeenCalledTimes(1);
  expect(tx.wallet.update).not.toHaveBeenCalled();
});

test.each(['SUCCESSFUL', 'FAILED', 'CANCELLED'])(
  'finalized %s withdrawal skips provider lookup and financial mutations',
  async (status) => {
    const tx = setupFlutterwaveOutcome({ withdrawalStatus: status, attemptReference: '12345' });
    await expect(reconcileWithdrawal(withdrawalId)).resolves.toEqual({
      alreadyFinalized: true,
      status,
    });

    expect(flutterwave.getFlutterwaveTransferById).not.toHaveBeenCalled();
    expect(paystack.getPaystackTransferByCode).not.toHaveBeenCalled();
    expect(tx.wallet.update).not.toHaveBeenCalled();
    expect(tx.withdrawal.update).not.toHaveBeenCalled();
    expect(tx.payout.update).not.toHaveBeenCalled();
    expect(tx.payoutAttempt.update).not.toHaveBeenCalled();
    expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
  },
);

test('Flutterwave reversal while processing returns available funds and releases the reservation once', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'REVERSED',
      amount: 950,
      currency: 'USD',
    },
    attemptReference: '12345',
    amount: '1000.00',
    feeAmount: '50.00',
    payoutAmount: '950.00',
    pendingWithdrawalBalance: '1000.00',
  });

  await expect(reconcileWithdrawal(withdrawalId)).resolves.toEqual({ status: 'FAILED' });

  expect(tx.wallet.update).toHaveBeenCalledWith({
    where: { id: 'wallet-1' },
    data: {
      availableBalance: { increment: new Prisma.Decimal('1000.00') },
      pendingWithdrawalBalance: { decrement: new Prisma.Decimal('1000.00') },
      version: { increment: 1 },
    },
  });
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({
      entryType: 'WITHDRAWAL_FAILED_REVERSAL',
      description: 'FLUTTERWAVE withdrawal transfer reversed while processing; reservation returned',
      idempotencyKey: `${withdrawalId}:failed-reversal`,
    }),
  }));
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ entryType: 'WITHDRAWAL_FEE_REVERSAL' }),
  }));

  mockPrisma.withdrawal.findUnique.mockResolvedValue({
    id: withdrawalId,
    status: 'FAILED',
    provider: 'FLUTTERWAVE',
    providerReference: 'lj_wd_withdrawal-1',
  });
  await expect(reconcileWithdrawal(withdrawalId)).resolves.toEqual({ alreadyFinalized: true, status: 'FAILED' });
  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledTimes(1);
  expect(tx.wallet.update).toHaveBeenCalledTimes(1);
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledTimes(1);
});

test('concurrent reconciliation applies a processing reversal only once', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'REVERSED',
      amount: 1000,
      currency: 'USD',
    },
    attemptReference: '12345',
  });
  let currentStatus = 'PROCESSING';
  tx.withdrawal.findUnique.mockImplementation(async () => ({
    id: withdrawalId,
    walletId: 'wallet-1',
    amount: new Prisma.Decimal('1000.00'),
    withdrawalFeeAmount: new Prisma.Decimal('0.00'),
    currency: 'USD',
    status: currentStatus,
    provider: 'FLUTTERWAVE',
    providerReference: 'lj_wd_withdrawal-1',
    payout: { id: 'payout-1', amount: new Prisma.Decimal('1000.00') },
  }));
  let transactionTail = Promise.resolve();
  mockPrisma.$transaction.mockImplementation(async (callback) => {
    const previousTransaction = transactionTail;
    let releaseTransaction;
    transactionTail = new Promise((resolve) => { releaseTransaction = resolve; });
    await previousTransaction;
    try {
      const result = await callback(tx);
      const latestUpdate = tx.withdrawal.update.mock.calls.at(-1)?.[0]?.data;
      if (latestUpdate?.status) currentStatus = latestUpdate.status;
      return result;
    } finally {
      releaseTransaction();
    }
  });

  const results = await Promise.all([
    reconcileWithdrawal(withdrawalId),
    reconcileWithdrawal(withdrawalId),
  ]);

  expect(results.map((result) => result.status).sort()).toEqual(['FAILED', 'PROCESSING']);
  expect(results.filter((result) => result.alreadyFinalized)).toHaveLength(0);
  expect(tx.wallet.update).toHaveBeenCalledTimes(1);
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledTimes(1);
});

test('concurrent webhook and scheduled reconciliation callers share one provider verification claim', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
    },
    attemptReference: '12345',
  });

  const results = await Promise.all([
    reconcileWithdrawal(withdrawalId),
    reconcileWithdrawal(withdrawalId),
  ]);

  expect(results.map(({ status }) => status).sort()).toEqual(['PROCESSING', 'SUCCESSFUL']);
  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledTimes(1);
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(tx.wallet.update).toHaveBeenCalledTimes(1);
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledTimes(1);
});

test('a finalized outcome repairs a reconciliation event after event completion failed', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
    },
    attemptReference: '12345',
  });
  const updateEvent = mockPrisma.providerWebhookEvent.updateMany.getMockImplementation();
  mockPrisma.providerWebhookEvent.updateMany.mockImplementation(async (args) => {
    if (args.data.processedAt && args.where.claimToken) return { count: 0 };
    return updateEvent(args);
  });
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});

  try {
    await expect(reconcileWithdrawal(withdrawalId)).resolves.toMatchObject({
      status: 'SUCCESSFUL',
      reconciliationEventPending: true,
    });
  } finally {
    errorLog.mockRestore();
  }

  expect(activeReconciliationEvent.processedAt).toBeNull();
  const financialMutationCounts = {
    wallet: tx.wallet.update.mock.calls.length,
    ledger: tx.financialLedgerEntry.create.mock.calls.length,
    withdrawal: tx.withdrawal.update.mock.calls.length,
    payout: tx.payout.update.mock.calls.length,
    attempt: tx.payoutAttempt.update.mock.calls.length,
  };
  mockPrisma.$queryRaw
    .mockResolvedValueOnce([{
      provider: 'FLUTTERWAVE',
      providerEventId: 'withdrawal-reconciliation:withdrawal-1',
      withdrawalId,
      paymentReference: 'lj_wd_withdrawal-1',
      withdrawalProviderReference: 'lj_wd_withdrawal-1',
      transactionId: '12345',
      attemptTransferId: '12345',
    }])
    .mockResolvedValueOnce([]);
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);
  tx.$queryRaw.mockReset().mockResolvedValue([{
    provider: 'FLUTTERWAVE',
    providerEventId: 'withdrawal-reconciliation:withdrawal-1',
  }]);

  await expect(reconcilePendingWithdrawals()).resolves.toEqual([]);

  expect(activeReconciliationEvent.processedAt).toBeInstanceOf(Date);
  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledTimes(1);
  expect(tx.wallet.update).toHaveBeenCalledTimes(financialMutationCounts.wallet);
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledTimes(financialMutationCounts.ledger);
  expect(tx.withdrawal.update).toHaveBeenCalledTimes(financialMutationCounts.withdrawal);
  expect(tx.payout.update).toHaveBeenCalledTimes(financialMutationCounts.payout);
  expect(tx.payoutAttempt.update).toHaveBeenCalledTimes(financialMutationCounts.attempt);
});

test.each([
  ['mismatched event ID', {
    providerEventId: 'withdrawal-reconciliation:withdrawal-other',
  }],
  ['incorrect payment reference', {
    paymentReference: 'lj_wd_other-withdrawal',
    withdrawalProviderReference: 'lj_wd_withdrawal-1',
  }],
  ['missing event transfer association', {
    transactionId: null,
  }],
  ['conflicting transfer association', {
    transactionId: '98765',
    attemptTransferId: '12345',
  }],
])('finalized recovery rejects %s without completing the event', async (_label, override) => {
  const tx = setupFlutterwaveOutcome({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
    },
    attemptReference: '12345',
  });
  tx.$queryRaw.mockReset().mockResolvedValue([]);
  mockPrisma.$queryRaw
    .mockResolvedValueOnce([{
      provider: 'FLUTTERWAVE',
      providerEventId: 'withdrawal-reconciliation:withdrawal-1',
      withdrawalId: withdrawalId,
      paymentReference: 'lj_wd_withdrawal-1',
      withdrawalProviderReference: 'lj_wd_withdrawal-1',
      transactionId: '12345',
      attemptTransferId: '12345',
      ...override,
    }])
    .mockResolvedValueOnce([]);
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);

  await expect(reconcilePendingWithdrawals()).resolves.toEqual([]);

  expect(activeReconciliationEvent?.processedAt).not.toBeInstanceOf(Date);
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.payout.update).not.toHaveBeenCalled();
  expect(tx.withdrawal.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('reconciliation updateMany calls use scalar Prisma event filters', async () => {
  setupFlutterwaveOutcome({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
    },
    attemptReference: '12345',
  });

  await expect(reconcileWithdrawal(withdrawalId)).resolves.toMatchObject({ status: 'SUCCESSFUL' });

  const updates = mockPrisma.providerWebhookEvent.updateMany.mock.calls.map(([args]) => args);
  expect(updates.length).toBeGreaterThan(0);
  for (const { where } of updates) {
    expect(where).not.toHaveProperty('provider_providerEventId');
    expect(where).toMatchObject({
      provider: 'FLUTTERWAVE',
      providerEventId: 'withdrawal-reconciliation:withdrawal-1',
    });
  }
});

test('finalized recovery leaves an event incomplete while its lease is active', async () => {
  setupFlutterwaveOutcome({
    transfer: null,
    attemptReference: '12345',
  });
  mockPrisma.$queryRaw
    .mockResolvedValueOnce([{
      provider: 'FLUTTERWAVE',
      providerEventId: 'withdrawal-reconciliation:withdrawal-1',
      withdrawalId,
      paymentReference: 'lj_wd_withdrawal-1',
      withdrawalProviderReference: 'lj_wd_withdrawal-1',
      transactionId: '12345',
      attemptTransferId: '12345',
    }])
    .mockResolvedValueOnce([]);
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);
  activeReconciliationEvent = {
    id: 'reconciliation-event-1',
    provider: 'FLUTTERWAVE',
    providerEventId: 'withdrawal-reconciliation:withdrawal-1',
    paymentReference: 'lj_wd_withdrawal-1',
    transactionId: '12345',
    attempts: 1,
    processedAt: null,
    processingStartedAt: new Date(),
    claimToken: 'active-webhook-claim',
    nextAttemptAt: null,
  };

  await expect(reconcilePendingWithdrawals()).resolves.toEqual([]);

  expect(activeReconciliationEvent.processedAt).toBeNull();
  expect(activeReconciliationEvent.claimToken).toBe('active-webhook-claim');
  expect(activeReconciliationEvent.processingStartedAt).toBeInstanceOf(Date);
});

test('finalized recovery can complete an expired lease exactly once across simultaneous workers', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: null,
    attemptReference: '12345',
  });
  mockPrisma.$queryRaw
    .mockResolvedValueOnce([{
      provider: 'FLUTTERWAVE',
      providerEventId: 'withdrawal-reconciliation:withdrawal-1',
      withdrawalId,
      paymentReference: 'lj_wd_withdrawal-1',
      withdrawalProviderReference: 'lj_wd_withdrawal-1',
      transactionId: '12345',
      attemptTransferId: '12345',
    }])
    .mockResolvedValueOnce([]);
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);
  activeReconciliationEvent = {
    id: 'reconciliation-event-1',
    provider: 'FLUTTERWAVE',
    providerEventId: 'withdrawal-reconciliation:withdrawal-1',
    paymentReference: 'lj_wd_withdrawal-1',
    transactionId: '12345',
    attempts: 1,
    processedAt: null,
    processingStartedAt: new Date(Date.now() - 10 * 60 * 1000),
    claimToken: 'expired-claim',
    nextAttemptAt: null,
  };
  tx.$queryRaw.mockReset().mockResolvedValue([{ provider: 'FLUTTERWAVE', providerEventId: 'withdrawal-reconciliation:withdrawal-1' }]);

  await Promise.all([reconcilePendingWithdrawals(), reconcilePendingWithdrawals()]);

  expect(activeReconciliationEvent.processedAt).toBeInstanceOf(Date);
  expect(activeReconciliationEvent.claimToken).toBeNull();
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('failed finalized event recovery remains eligible for a later retry', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: null,
    attemptReference: '12345',
  });
  activeReconciliationEvent = {
    id: 'reconciliation-event-1',
    provider: 'FLUTTERWAVE',
    providerEventId: 'withdrawal-reconciliation:withdrawal-1',
    paymentReference: 'lj_wd_withdrawal-1',
    transactionId: '12345',
    attempts: 1,
    processedAt: null,
    processingStartedAt: null,
    claimToken: null,
    nextAttemptAt: null,
  };
  const candidate = [{
    provider: 'FLUTTERWAVE',
    providerEventId: 'withdrawal-reconciliation:withdrawal-1',
    withdrawalId,
    paymentReference: 'lj_wd_withdrawal-1',
    withdrawalProviderReference: 'lj_wd_withdrawal-1',
    transactionId: '12345',
    attemptTransferId: '12345',
  }];
  mockPrisma.$queryRaw
    .mockResolvedValueOnce(candidate)
    .mockResolvedValueOnce([]);
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);
  tx.$queryRaw.mockReset().mockResolvedValue([{ provider: 'FLUTTERWAVE', providerEventId: 'withdrawal-reconciliation:withdrawal-1' }]);
  const updateEvent = mockPrisma.providerWebhookEvent.updateMany.getMockImplementation();
  mockPrisma.providerWebhookEvent.updateMany
    .mockRejectedValueOnce(new Error('event store temporarily unavailable'))
    .mockImplementation(updateEvent);
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await reconcilePendingWithdrawals();
    mockPrisma.$queryRaw
      .mockResolvedValueOnce(candidate)
      .mockResolvedValueOnce([]);
    await reconcilePendingWithdrawals();
  } finally {
    errorLog.mockRestore();
  }

  expect(activeReconciliationEvent?.processedAt).toBeInstanceOf(Date);
});

test('withdrawal with a failed event creation is rediscovered and reconciled on the next run', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'SUCCESSFUL',
      amount: 1000,
      currency: 'USD',
    },
    attemptReference: '12345',
  });
  mockPrisma.providerWebhookEvent.upsert.mockRejectedValueOnce(new Error('event store unavailable'));
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);
  mockPrisma.$queryRaw
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: withdrawalId }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: withdrawalId }]);

  const [firstResult] = await reconcilePendingWithdrawals();
  expect(firstResult).toMatchObject({
    withdrawalId,
    status: 'PROCESSING',
    unresolved: true,
    error: { message: 'event store unavailable' },
  });
  expect(flutterwave.getFlutterwaveTransferById).not.toHaveBeenCalled();

  const [retryResult] = await reconcilePendingWithdrawals();
  expect(retryResult).toMatchObject({ withdrawalId, status: 'SUCCESSFUL' });
  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledTimes(1);
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(tx.wallet.update).toHaveBeenCalledTimes(1);
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledTimes(1);
});

test('processing reversal rejects an insufficient pending reservation without financial mutation', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: {
      id: 12345,
      reference: 'lj_wd_withdrawal-1',
      status: 'REVERSED',
      amount: 1000,
      currency: 'USD',
    },
    attemptReference: '12345',
    pendingWithdrawalBalance: '0.00',
  });

  await expect(reconcileWithdrawal(withdrawalId)).rejects.toMatchObject({ status: 409 });
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.withdrawal.update).not.toHaveBeenCalled();
  expect(tx.payout.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
});

test('provider lookup failure leaves a withdrawal unresolved and never starts another transfer', async () => {
  const tx = setupFlutterwaveOutcome({
    transfer: null,
    attemptReference: '12345',
  });
  flutterwave.getFlutterwaveTransferById.mockRejectedValue(new Error('provider lookup unavailable'));
  mockPrisma.withdrawal.findMany.mockResolvedValue([{ id: withdrawalId }]);

  const [result] = await reconcilePendingWithdrawals();

  expect(result).toMatchObject({
    withdrawalId,
    status: 'PROCESSING',
    unresolved: true,
    error: { message: 'provider lookup unavailable' },
  });
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
  expect(activeReconciliationEvent.attempts).toBe(1);
  expect(activeReconciliationEvent.nextAttemptAt).toBeInstanceOf(Date);
  expect(activeReconciliationEvent.lastError).toContain('provider lookup unavailable');
  expect(mockPrisma.payoutAttempt.update).toHaveBeenCalledWith(expect.objectContaining({
    data: { failureReason: expect.stringContaining('provider lookup unavailable') },
  }));
  await expect(reconcileWithdrawal(withdrawalId)).resolves.toMatchObject({
    status: 'PROCESSING',
    unresolved: true,
    nextAttemptAt: activeReconciliationEvent.nextAttemptAt,
  });
  expect(flutterwave.getFlutterwaveTransferById).toHaveBeenCalledTimes(1);
});

test.each([
  ['400', { status: 422, originalHttpStatus: 400 }],
  ['401', { status: 503, originalHttpStatus: 401 }],
  ['403', { status: 503, originalHttpStatus: 403 }],
  ['429', { status: 422, originalHttpStatus: 429 }],
  ['500', { status: 502, originalHttpStatus: 500 }],
  ['503', { status: 502, originalHttpStatus: 503 }],
  ['timeout', { status: 502, outcomeUnknown: true }],
])('Flutterwave lookup HTTP %s remains unresolved and is retried', async (_label, errorDetails) => {
  const tx = setupFlutterwaveOutcome({
    transfer: null,
    attemptReference: '12345',
  });
  flutterwave.getFlutterwaveTransferById.mockRejectedValue(Object.assign(new Error('temporary provider lookup error'), errorDetails));
  const logError = jest.spyOn(console, 'error').mockImplementation(() => {});

  try {
    await expect(reconcileWithdrawal(withdrawalId)).rejects.toMatchObject(errorDetails);
  } finally {
    logError.mockRestore();
  }

  expect(activeReconciliationEvent.nextAttemptAt).toBeInstanceOf(Date);
  expect(activeReconciliationEvent.lastError).toContain('temporary provider lookup error');
  expect(tx.wallet.update).not.toHaveBeenCalled();
  expect(tx.financialLedgerEntry.create).not.toHaveBeenCalled();
  expect(flutterwave.createFlutterwaveTransfer).not.toHaveBeenCalled();
});

test('withdrawal reconciliation batch size is clamped and bounded', async () => {
  mockPrisma.withdrawal.findMany.mockResolvedValue([]);
  mockPrisma.providerWebhookEvent.findMany.mockResolvedValue([]);
  mockPrisma.$queryRaw.mockResolvedValue([]);
  await reconcilePendingWithdrawals({ batchSize: 5000 });

  expect(mockPrisma.providerWebhookEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));
  expect(mockPrisma.withdrawal.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { status: 'PROCESSING', provider: 'PAYSTACK' },
    take: 100,
  }));
});

test('amount mismatch does not finalize a provider result', async () => {
  const tx = setupTransaction();
  paystack.createPaystackTransfer.mockResolvedValue({ transfer_code: 'lj_wd_transfer', reference: 'lj_wd_withdrawal-1', status: 'success', amount: 800000, currency: 'NGN' });
  await expect(executeWithdrawal(withdrawalId)).rejects.toThrow(/amount, or currency/);
  expect(tx.wallet.update).not.toHaveBeenCalled();
});

test('non-retryable Paystack rejection releases the protected reservation', async () => {
  const tx = setupTransaction({ finalStatus: 'FAILED' });
  paystack.createPaystackTransfer.mockRejectedValue(Object.assign(new Error('rejected'), { name: 'PaystackRequestError', retryable: false }));
  const result = await executeWithdrawal(withdrawalId);
  expect(result.status).toBe('FAILED');
  expect(tx.financialLedgerEntry.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ entryType: 'WITHDRAWAL_FAILED_REVERSAL' }) }));
});
