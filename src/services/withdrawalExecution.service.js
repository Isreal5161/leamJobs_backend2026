import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { decryptPayoutIdentifier } from '../utils/payoutEncryption.js';
import { isSupportedPayoutAccount } from '../config/payoutCountries.js';
import {
  createFlutterwaveTransfer,
  getFlutterwaveTransferById,
  isFlutterwaveConfigured,
  normalizeFlutterwaveTransferStatus,
  sanitizeFlutterwaveProviderMessage,
} from './flutterwave.service.js';
import {
  createPaystackTransfer,
  createPaystackTransferRecipient,
  getPaystackTransferByReference,
  getPaystackTransferByCode,
  isPaystackConfigured,
  normalizePaystackTransferStatus,
} from './paystack.service.js';
import { assertFreelancePaymentFeatureEnabled, resolveFreelancePaymentFeatures } from '../config/freelancePaymentFeatures.js';
import { isFlutterwaveUsdWithdrawalAvailable } from '../config/flutterwaveUsdCapabilities.js';
import { isWithdrawalCurrencyEnabled } from '../config/walletCurrencies.js';
import { decryptWithdrawalTransferMetadataSnapshot } from './withdrawalTransferMetadata.js';
import { FLUTTERWAVE_NIGERIAN_DOM_USD_AVAILABLE } from '../config/payoutCountries.js';

const finalizedStatuses = new Set(['SUCCESSFUL', 'FAILED', 'CANCELLED']);
export const withdrawalReference = (withdrawalId) => `lj_wd_${withdrawalId}`;
const withdrawalReconciliationEventType = 'withdrawal.reconciliation';
const withdrawalReconciliationEventId = (withdrawalId) => `withdrawal-reconciliation:${withdrawalId}`;
const withdrawalReconciliationLeaseMs = 2 * 60 * 1000;
const withdrawalReconciliationRetryDelaysMs = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
const withdrawalReconciliationMaxAttempts = 6;

const withdrawalDetails = {
  id: true,
  walletId: true,
  seekerId: true,
  payoutAccountId: true,
  amount: true,
  withdrawalFeeAmount: true,
  payoutAmount: true,
  currency: true,
  status: true,
  provider: true,
  providerReference: true,
  payoutMethodSnapshot: true,
  payoutCountrySnapshot: true,
  bankCodeSnapshot: true,
  bankNameSnapshot: true,
  accountNameSnapshot: true,
  encryptedAccountNumberSnapshot: true,
  encryptedTransferMetadataSnapshot: true,
  accountNumberLast4Snapshot: true,
  payoutAccountVerifiedAtSnapshot: true,
  processingAt: true,
  payoutAccount: { select: { userId: true, provider: true, payoutMethod: true, country: true, currency: true, bankCode: true, bankName: true, accountName: true, encryptedAccountNumber: true, encryptedPayoutMetadata: true, verifiedAt: true, disabledAt: true } },
  payout: { select: { id: true, amount: true, providerReference: true, status: true } },
};

const providerError = (message, status = 422) => Object.assign(new Error(message), { status });
const preSubmissionError = (message, status = 409) => Object.assign(providerError(message, status), { preSubmissionFailure: true });
const reconciliationEventWhere = (provider, withdrawalId) => ({
  provider_providerEventId: {
    provider,
    providerEventId: withdrawalReconciliationEventId(withdrawalId),
  },
});
const reconciliationEventFilter = (provider, withdrawalId) => ({
  provider,
  providerEventId: withdrawalReconciliationEventId(withdrawalId),
});
const retryDelayForAttempt = (attempts) => withdrawalReconciliationRetryDelaysMs[
  Math.min(Math.max(attempts - 1, 0), withdrawalReconciliationRetryDelaysMs.length - 1)
];
const reconciliationErrorMessage = (provider, error) => {
  const httpStatus = Number.isInteger(error?.originalHttpStatus) ? error.originalHttpStatus : null;
  const providerMessage = sanitizeFlutterwaveProviderMessage(
    error?.providerMessage ?? error?.message,
  );
  const message = `${provider} transfer verification failed${httpStatus ? ` (HTTP ${httpStatus})` : ''}${providerMessage ? `: ${providerMessage}` : ''}`;
  return message.slice(0, 500);
};

const ensureWithdrawalReconciliationEvent = async ({ withdrawal, transferId, now = new Date() }) => {
  const where = reconciliationEventWhere(withdrawal.provider, withdrawal.id);
  const event = await prisma.providerWebhookEvent.upsert({
    where,
    create: {
      provider: withdrawal.provider,
      providerEventId: withdrawalReconciliationEventId(withdrawal.id),
      eventType: withdrawalReconciliationEventType,
      paymentReference: withdrawal.providerReference,
      transactionId: String(transferId),
      nextAttemptAt: now,
    },
    update: {
      eventType: withdrawalReconciliationEventType,
      paymentReference: withdrawal.providerReference,
    },
  });
  if (event.transactionId && event.transactionId !== String(transferId)) {
    throw providerError('A different provider transfer is already associated with this withdrawal reconciliation', 409);
  }
  if (event.processedAt) {
    await prisma.providerWebhookEvent.updateMany({
      where: { ...reconciliationEventFilter(withdrawal.provider, withdrawal.id), processedAt: { not: null } },
      data: {
        processedAt: null,
        processingStartedAt: null,
        claimToken: null,
        nextAttemptAt: now,
        lastError: null,
      },
    });
  }
  if (!event.transactionId || event.processedAt) {
    await prisma.providerWebhookEvent.updateMany({
      where: {
        ...reconciliationEventFilter(withdrawal.provider, withdrawal.id),
        OR: [{ transactionId: null }, { transactionId: String(transferId) }],
      },
      data: { transactionId: String(transferId) },
    });
  }
  const current = await prisma.providerWebhookEvent.findUnique({ where });
  if (!current || current.transactionId !== String(transferId)) {
    throw providerError('Withdrawal reconciliation event could not be associated with its transfer', 409);
  }
  return current;
};

const claimWithdrawalReconciliationEvent = async ({ provider, withdrawalId, now = new Date() }) => {
  const where = reconciliationEventWhere(provider, withdrawalId);
  const token = randomUUID();
  const leaseCutoff = new Date(now.getTime() - withdrawalReconciliationLeaseMs);
  const claimed = await prisma.providerWebhookEvent.updateMany({
    where: {
      ...reconciliationEventFilter(provider, withdrawalId),
      processedAt: null,
      attempts: { lt: withdrawalReconciliationMaxAttempts },
      OR: [
        { processingStartedAt: null, nextAttemptAt: { lte: now } },
        { processingStartedAt: { lt: leaseCutoff } },
      ],
    },
    data: {
      attempts: { increment: 1 },
      processingStartedAt: now,
      claimToken: token,
      nextAttemptAt: null,
    },
  });
  const event = await prisma.providerWebhookEvent.findUnique({ where });
  if (!event || event.processedAt) return { state: 'processed', event };
  if (claimed.count !== 1) {
    return {
      state: event.attempts >= withdrawalReconciliationMaxAttempts
        ? 'exhausted'
        : event.processingStartedAt && event.processingStartedAt > leaseCutoff
          ? 'busy'
          : 'not-due',
      event,
    };
  }
  return { state: 'claimed', event, token };
};

const releaseWithdrawalReconciliationClaim = async ({ provider, withdrawalId, token, attempts, error, now = new Date() }) => {
  const retryAt = new Date(now.getTime() + retryDelayForAttempt(attempts));
  const updated = await prisma.providerWebhookEvent.updateMany({
    where: {
      ...reconciliationEventFilter(provider, withdrawalId),
      claimToken: token,
      processedAt: null,
    },
    data: {
      processingStartedAt: null,
      claimToken: null,
      nextAttemptAt: retryAt,
      lastError: error,
    },
  });
  if (updated.count !== 1) throw providerError('Withdrawal reconciliation claim expired before retry scheduling', 503);
  return retryAt;
};

const completeWithdrawalReconciliation = async ({ provider, withdrawalId, token }) => {
  const updated = await prisma.providerWebhookEvent.updateMany({
    where: {
      ...reconciliationEventFilter(provider, withdrawalId),
      claimToken: token,
      processedAt: null,
    },
    data: {
      processedAt: new Date(),
      processingStartedAt: null,
      claimToken: null,
      nextAttemptAt: null,
      lastError: null,
    },
  });
  if (updated.count !== 1) throw providerError('Withdrawal reconciliation claim expired before completion was recorded', 503);
};

const withdrawalIdFromReconciliationEventId = (providerEventId) => {
  if (typeof providerEventId !== 'string') return null;
  const prefix = `withdrawal-reconciliation:`;
  if (!providerEventId.startsWith(prefix)) return null;
  const withdrawalId = providerEventId.slice(prefix.length);
  return withdrawalId || null;
};

const resolveFinalizedWithdrawalReconciliationEvents = async (limit) => {
  const events = await prisma.$queryRaw`
    SELECT e."provider", e."providerEventId", e."paymentReference", e."transactionId",
           w."id" AS "withdrawalId", w."status" AS "withdrawalStatus",
           w."providerReference" AS "withdrawalProviderReference",
           latest_attempt."providerReference" AS "attemptTransferId"
    FROM "ProviderWebhookEvent" AS e
    JOIN "Withdrawal" AS w
      ON w."provider" = e."provider"
      AND w."providerReference" = e."paymentReference"
      AND e."providerEventId" = 'withdrawal-reconciliation:' || w."id"::text
    LEFT JOIN "Payout" AS p ON p."withdrawalId" = w."id"
    LEFT JOIN LATERAL (
      SELECT a."providerReference"
      FROM "PayoutAttempt" AS a
      WHERE a."payoutId" = p."id"
      ORDER BY a."attemptNumber" DESC, a."createdAt" DESC
      LIMIT 1
    ) AS latest_attempt ON TRUE
    WHERE e."eventType" = ${withdrawalReconciliationEventType}
      AND e."processedAt" IS NULL
      AND w."status" IN ('SUCCESSFUL', 'FAILED', 'CANCELLED')
      AND w."providerReference" IS NOT NULL
    ORDER BY e."createdAt" ASC, e."id" ASC
    LIMIT ${limit}
  `;
  for (const event of events) {
    try {
      const withdrawalId = withdrawalIdFromReconciliationEventId(event.providerEventId);
      if (!withdrawalId || withdrawalId !== event.withdrawalId) continue;
      if (!event.paymentReference || event.paymentReference !== event.withdrawalProviderReference) continue;
      if (!event.transactionId || !event.attemptTransferId || event.transactionId !== event.attemptTransferId) continue;
      const now = new Date();
      const leaseCutoff = new Date(now.getTime() - withdrawalReconciliationLeaseMs);
      await prisma.$transaction(async (transaction) => {
        const eligible = await transaction.$queryRaw`
          SELECT e."provider", e."providerEventId"
          FROM "ProviderWebhookEvent" AS e
          JOIN "Withdrawal" AS w
            ON w."provider" = e."provider"
            AND w."id" = ${withdrawalId}
            AND w."providerReference" = e."paymentReference"
            AND e."providerEventId" = ${withdrawalReconciliationEventId(withdrawalId)}
          LEFT JOIN "Payout" AS p ON p."withdrawalId" = w."id"
          LEFT JOIN LATERAL (
            SELECT a."providerReference"
            FROM "PayoutAttempt" AS a
            WHERE a."payoutId" = p."id"
            ORDER BY a."attemptNumber" DESC, a."createdAt" DESC
            LIMIT 1
          ) AS latest_attempt ON TRUE
          WHERE e."provider" = ${event.provider}
            AND e."providerEventId" = ${event.providerEventId}
            AND e."eventType" = ${withdrawalReconciliationEventType}
            AND e."processedAt" IS NULL
            AND e."transactionId" IS NOT NULL
            AND e."transactionId" = latest_attempt."providerReference"
            AND w."status" IN ('SUCCESSFUL', 'FAILED', 'CANCELLED')
            AND (e."processingStartedAt" IS NULL OR e."processingStartedAt" < ${leaseCutoff})
            AND (e."claimToken" IS NULL OR e."processingStartedAt" < ${leaseCutoff})
          FOR UPDATE OF e, w
          LIMIT 1
        `;
        if (!eligible.length) return;
        const eventStore = transaction.providerWebhookEvent ?? prisma.providerWebhookEvent;
        await eventStore.updateMany({
          where: {
            provider: event.provider,
            providerEventId: event.providerEventId,
            processedAt: null,
            OR: [
              { processingStartedAt: null },
              { processingStartedAt: { lt: leaseCutoff } },
            ],
          },
          data: {
            processedAt: now,
            processingStartedAt: null,
            claimToken: null,
            nextAttemptAt: null,
            lastError: null,
          },
        });
      });
    } catch (error) {
      console.error('Finalized withdrawal reconciliation event could not be resolved', {
        provider: event.provider,
        providerEventId: event.providerEventId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
};

const decryptDestinationValue = (encryptedValue, message) => {
  try {
    const value = decryptPayoutIdentifier(encryptedValue);
    if (!value.trim()) throw new Error('Empty payout value');
    return value;
  } catch {
    throw preSubmissionError(message);
  }
};

const getPayoutDestination = (withdrawal) => ({
  provider: withdrawal.provider ?? withdrawal.payoutAccount.provider,
  payoutMethod: withdrawal.payoutMethodSnapshot ?? withdrawal.payoutAccount.payoutMethod,
  country: withdrawal.payoutCountrySnapshot ?? withdrawal.payoutAccount.country,
  currency: withdrawal.currency,
  bankCode: withdrawal.payoutCountrySnapshot === 'United States'
    ? null
    : withdrawal.bankCodeSnapshot ?? withdrawal.payoutAccount.bankCode,
  bankName: withdrawal.bankNameSnapshot ?? withdrawal.payoutAccount.bankName,
  accountName: withdrawal.accountNameSnapshot ?? withdrawal.payoutAccount.accountName,
  encryptedAccountNumber: withdrawal.encryptedAccountNumberSnapshot ?? withdrawal.payoutAccount.encryptedAccountNumber,
  encryptedPayoutMetadata: withdrawal.encryptedTransferMetadataSnapshot ?? withdrawal.payoutAccount.encryptedPayoutMetadata,
  encryptedTransferMetadataSnapshot: withdrawal.encryptedTransferMetadataSnapshot,
  accountNumberLast4: withdrawal.accountNumberLast4Snapshot ?? withdrawal.payoutAccount.accountNumberLast4,
  verifiedAt: withdrawal.payoutAccountVerifiedAtSnapshot ?? withdrawal.payoutAccount.verifiedAt,
});

const createLegacyPaystackTransfer = async ({ withdrawal, accountNumber }) => {
  const recipient = await createPaystackTransferRecipient({
    name: withdrawal.payoutDestination.accountName,
    accountNumber,
    bankCode: withdrawal.payoutDestination.bankCode,
  });
  if (!recipient?.recipient_code) throw providerError('Paystack did not return a payout recipient', 502);
  return createPaystackTransfer({
    amount: withdrawal.payout.amount.toString(),
    recipientCode: recipient.recipient_code,
    reference: withdrawal.providerReference,
    reason: 'LeamJobs wallet withdrawal',
  });
};

const claimWithdrawal = async (withdrawalId) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`SELECT "id" FROM "Withdrawal" WHERE "id" = ${withdrawalId} FOR UPDATE`;
  const withdrawal = await transaction.withdrawal.findUnique({ where: { id: withdrawalId }, select: withdrawalDetails });
  if (!withdrawal) throw providerError('Withdrawal not found', 404);
  if (finalizedStatuses.has(withdrawal.status)) return { finalized: true, withdrawal };
  if (withdrawal.status === 'PROCESSING') return { processing: true, withdrawal };
  const payoutDestination = getPayoutDestination(withdrawal);
  const payoutProvider = payoutDestination.provider;
  if (!['FLUTTERWAVE', 'PAYSTACK'].includes(payoutProvider)) throw providerError('This payout account is not configured for bank withdrawals', 422);
  if (withdrawal.payoutAccount.userId !== withdrawal.seekerId) throw providerError('The payout account does not belong to the withdrawal owner', 403);
  if (withdrawal.payoutAccount.disabledAt) throw providerError('The payout account is disabled', 422);
  if (payoutProvider === 'PAYSTACK' && !payoutDestination.verifiedAt) {
    throw providerError('The legacy Paystack payout account is no longer verified', 422);
  }
  if (payoutProvider === 'FLUTTERWAVE' && !isSupportedPayoutAccount(payoutDestination)) {
    throw providerError('The Flutterwave payout account is not supported or validated', 422);
  }
  if (withdrawal.currency !== payoutDestination.currency) throw providerError('Withdrawal currency does not match the payout account', 422);
  if (payoutProvider === 'FLUTTERWAVE' && payoutDestination.country === 'Nigeria'
    && payoutDestination.currency === 'NGN' && !payoutDestination.verifiedAt) {
    throw providerError('The Nigerian payout account is no longer verified', 422);
  }
  if (payoutProvider === 'FLUTTERWAVE' && payoutDestination.currency === 'USD'
    && !payoutDestination.encryptedTransferMetadataSnapshot) {
    throw preSubmissionError('This USD withdrawal has no immutable transfer metadata snapshot and requires manual review.');
  }
  if (payoutProvider === 'FLUTTERWAVE' && payoutDestination.country === 'Nigeria'
    && payoutDestination.currency === 'USD' && !FLUTTERWAVE_NIGERIAN_DOM_USD_AVAILABLE) {
    throw providerError('Flutterwave currently reports Nigerian USD domiciliary IMTO transfers as unavailable. This route is disabled.', 503);
  }
  if (payoutDestination.country === 'Nigeria' && !/^\d{3,20}$/.test(String(payoutDestination.bankCode ?? ''))) {
    throw providerError('The payout account is missing a valid bank code', 422);
  }
  if (payoutDestination.country === 'United States' && payoutDestination.currency === 'USD'
    && !payoutDestination.encryptedTransferMetadataSnapshot) {
    throw preSubmissionError('The US payout account is missing its immutable bank routing metadata snapshot.');
  }

  const isUsdFlutterwave = payoutProvider === 'FLUTTERWAVE' && payoutDestination.currency === 'USD';
  if (isUsdFlutterwave && !withdrawal.encryptedAccountNumberSnapshot) {
    throw preSubmissionError('This USD withdrawal has no immutable account-number snapshot and requires manual review.');
  }
  const accountNumber = decryptDestinationValue(
    isUsdFlutterwave ? withdrawal.encryptedAccountNumberSnapshot : payoutDestination.encryptedAccountNumber,
    'The saved payout account could not be decrypted. The withdrawal remains reserved and pending review.',
  );
  let transferMetadata;
  if (isUsdFlutterwave) {
    try {
      transferMetadata = decryptWithdrawalTransferMetadataSnapshot(withdrawal.encryptedTransferMetadataSnapshot);
    } catch {
      throw preSubmissionError('The saved USD bank metadata could not be decrypted or is incomplete. The withdrawal remains reserved and pending review.');
    }
  }

  const reference = withdrawal.providerReference || withdrawalReference(withdrawal.id);
  const payout = withdrawal.payout ?? await transaction.payout.create({
    data: {
      withdrawalId: withdrawal.id,
      recipientUserId: withdrawal.seekerId,
      amount: withdrawal.payoutAmount,
      currency: withdrawal.currency,
      provider: payoutProvider,
      providerReference: reference,
      status: 'PROCESSING',
    },
    select: { id: true, amount: true, providerReference: true, status: true },
  });
  if (!new Prisma.Decimal(payout.amount).eq(withdrawal.payoutAmount)) {
    throw providerError('Payout amount does not match the saved withdrawal terms', 409);
  }
  const attemptCount = await transaction.payoutAttempt.count({ where: { payoutId: payout.id } });
  const attempt = await transaction.payoutAttempt.create({ data: { payoutId: payout.id, attemptNumber: attemptCount + 1, status: 'PROCESSING' }, select: { id: true } });
  const claimed = await transaction.withdrawal.updateMany({ where: { id: withdrawal.id, status: 'PENDING' }, data: { status: 'PROCESSING', provider: payoutProvider, providerReference: reference, processingAt: new Date() } });
  if (claimed.count !== 1) return { processing: true, withdrawal };
  await transaction.payout.update({ where: { id: payout.id }, data: { status: 'PROCESSING', provider: payoutProvider, providerReference: reference } });
  return {
    withdrawal: {
      ...withdrawal,
      payoutDestination: { ...payoutDestination, accountNumber, transferMetadata },
      providerReference: reference,
      payout: { ...payout, id: payout.id },
    },
    attemptId: attempt.id,
    payoutId: payout.id,
  };
});

const updateAttempt = async (attemptId, data) => prisma.payoutAttempt.update({ where: { id: attemptId }, data }).catch(() => undefined);
const associateAttemptTransfer = async (attemptId, transferId, additionalData = {}) => {
  const transferReference = String(transferId);
  const association = await prisma.payoutAttempt.updateMany({
    where: {
      id: attemptId,
      OR: [{ providerReference: null }, { providerReference: transferReference }],
    },
    data: { ...additionalData, providerReference: transferReference },
  });
  if (association.count !== 1) {
    throw Object.assign(
      providerError('A different provider transfer is already associated with this withdrawal attempt', 409),
      { transferAssociationConflict: true },
    );
  }
};

const assertTransferMatchesWithdrawal = (withdrawal, providerTransfer, provider) => {
  const providerAmount = providerTransfer?.amount;
  const expectedAmount = provider === 'PAYSTACK'
    ? new Prisma.Decimal(withdrawal.payout.amount).mul(100)
    : new Prisma.Decimal(withdrawal.payout.amount);
  const providerCurrency = String(providerTransfer?.currency ?? '').toUpperCase();
  const amountMatches = provider === 'PAYSTACK'
    ? Number.isSafeInteger(Number(providerAmount)) && new Prisma.Decimal(providerAmount).eq(expectedAmount)
    : providerAmount !== undefined && providerAmount !== null && new Prisma.Decimal(providerAmount).eq(expectedAmount);
  const referenceMatches = String(providerTransfer?.reference ?? '') === withdrawal.providerReference;
  if (!amountMatches || providerCurrency !== String(withdrawal.currency).toUpperCase() || !referenceMatches) {
    throw providerError(`${provider} transfer reference, amount, or currency does not match the withdrawal`, 409);
  }
};

const applyOutcome = async ({ withdrawalId, status, providerTransfer, preSubmissionFailure = false }) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`SELECT "id" FROM "Withdrawal" WHERE "id" = ${withdrawalId} FOR UPDATE`;
  const withdrawal = await transaction.withdrawal.findUnique({ where: { id: withdrawalId }, select: { id: true, walletId: true, amount: true, withdrawalFeeAmount: true, currency: true, status: true, provider: true, providerReference: true, payout: { select: { id: true, amount: true } } } });
  if (!withdrawal) throw providerError('Withdrawal not found', 404);
  const isReversal = status === 'REVERSED';
  if (finalizedStatuses.has(withdrawal.status) && !(isReversal && withdrawal.status === 'SUCCESSFUL')) return { alreadyFinalized: true, status: withdrawal.status };
  if (isReversal && !['PROCESSING', 'SUCCESSFUL'].includes(withdrawal.status)) {
    throw providerError('A withdrawal can only be reversed while processing or after success', 409);
  }
  if (!withdrawal.payout) throw providerError('Withdrawal payout record is missing', 409);

  const provider = withdrawal.provider;
  const reversalAfterSuccess = isReversal && withdrawal.status === 'SUCCESSFUL';
  const reversalWhileProcessing = isReversal && withdrawal.status === 'PROCESSING';
  const providerReference = provider === 'PAYSTACK' && providerTransfer?.transfer_code
    ? String(providerTransfer.transfer_code)
    : withdrawal.providerReference;
  const withdrawalFeeAmount = new Prisma.Decimal(withdrawal.withdrawalFeeAmount ?? 0);
  const attempt = await transaction.payoutAttempt.findFirst({
    where: { payoutId: withdrawal.payout.id, ...(isReversal ? {} : { status: { in: ['PROCESSING', 'PENDING'] } }) },
    orderBy: [{ attemptNumber: 'desc' }, { createdAt: 'desc' }],
    select: { id: true, providerReference: true },
  });
  if (provider === 'FLUTTERWAVE' && !preSubmissionFailure) {
    const transferId = providerTransfer?.id === undefined || providerTransfer?.id === null
      ? ''
      : String(providerTransfer.id);
    if (!attempt?.providerReference || attempt.providerReference !== transferId) {
      throw providerError('Flutterwave transfer ID does not match the transfer associated with this withdrawal attempt', 409);
    }
  }
  if (provider === 'FLUTTERWAVE' && preSubmissionFailure && attempt?.providerReference) {
    throw providerError('A Flutterwave transfer is already associated with this attempt; the rejection cannot release its reservation', 409);
  }
  if (status === 'SUCCESSFUL' || status === 'FAILED' || isReversal) assertTransferMatchesWithdrawal(withdrawal, providerTransfer, provider);
  if (status === 'SUCCESSFUL') {
    const processedAt = new Date();
    const walletRows = await transaction.$queryRaw`SELECT "id", "pendingWithdrawalBalance" FROM "Wallet" WHERE "id" = ${withdrawal.walletId} AND "currency" = ${withdrawal.currency} FOR UPDATE`;
    const wallet = walletRows[0];
    if (!wallet || new Prisma.Decimal(wallet.pendingWithdrawalBalance).lt(withdrawal.amount)) throw providerError('Reserved withdrawal balance is inconsistent', 409);
    await transaction.wallet.update({ where: { id: withdrawal.walletId }, data: { pendingWithdrawalBalance: { decrement: withdrawal.amount }, version: { increment: 1 } } });
    await transaction.withdrawal.update({ where: { id: withdrawal.id }, data: { status: 'SUCCESSFUL', completedAt: processedAt, failureReason: null } });
    await transaction.payout.update({ where: { id: withdrawal.payout.id }, data: { status: 'SUCCESSFUL', processedAt, providerReference } });
    if (attempt) {
      const attemptData = { status: 'SUCCESSFUL', processedAt };
      const attemptTransferReference = provider === 'FLUTTERWAVE'
        ? (providerTransfer?.id === undefined || providerTransfer?.id === null ? null : String(providerTransfer.id))
        : (providerTransfer?.id ? String(providerTransfer.id) : providerReference);
      if (attemptTransferReference !== null) attemptData.providerReference = attemptTransferReference;
      await transaction.payoutAttempt.update({ where: { id: attempt.id }, data: attemptData });
    }
    await transaction.financialLedgerEntry.create({ data: { entryType: 'WITHDRAWAL_SUCCESSFUL', amount: withdrawal.payout.amount, currency: withdrawal.currency, idempotencyKey: `${withdrawal.id}:successful`, description: `Net withdrawal payout completed by ${provider}`, walletId: withdrawal.walletId, withdrawalId: withdrawal.id, payoutId: withdrawal.payout.id } });
    if (withdrawalFeeAmount.gt(0)) {
      await transaction.financialLedgerEntry.create({ data: { entryType: 'WITHDRAWAL_FEE', amount: withdrawalFeeAmount, currency: withdrawal.currency, idempotencyKey: `${withdrawal.id}:fee`, description: 'Platform withdrawal charge collected', walletId: withdrawal.walletId, withdrawalId: withdrawal.id, payoutId: withdrawal.payout.id } });
    }
    return { status: 'SUCCESSFUL' };
  }

  if (status === 'FAILED' || isReversal) {
    const processedAt = new Date();
    const walletRows = await transaction.$queryRaw`SELECT "id", "availableBalance", "pendingWithdrawalBalance" FROM "Wallet" WHERE "id" = ${withdrawal.walletId} AND "currency" = ${withdrawal.currency} FOR UPDATE`;
    const wallet = walletRows[0];
    const releasesPendingReservation = !isReversal || reversalWhileProcessing;
    if (!wallet || (releasesPendingReservation && new Prisma.Decimal(wallet.pendingWithdrawalBalance).lt(withdrawal.amount))) {
      throw providerError('Reserved withdrawal balance is inconsistent', 409);
    }
    await transaction.wallet.update({
      where: { id: withdrawal.walletId },
      data: {
        availableBalance: { increment: withdrawal.amount },
        ...(releasesPendingReservation ? { pendingWithdrawalBalance: { decrement: withdrawal.amount } } : {}),
        version: { increment: 1 },
      },
    });
    const failureReason = providerTransfer?.failure_reason || providerTransfer?.complete_message || `${provider} transfer failed`;
    await transaction.withdrawal.update({ where: { id: withdrawal.id }, data: { status: 'FAILED', failedAt: processedAt, failureReason } });
    await transaction.payout.update({ where: { id: withdrawal.payout.id }, data: { status: 'FAILED', failedAt: processedAt, failureReason, providerReference } });
    if (attempt) {
      const attemptData = { status: 'FAILED', processedAt, failureReason };
      const attemptTransferReference = provider === 'FLUTTERWAVE'
        ? (providerTransfer?.id === undefined || providerTransfer?.id === null ? null : String(providerTransfer.id))
        : (providerTransfer?.id ? String(providerTransfer.id) : providerReference);
      if (attemptTransferReference !== null) attemptData.providerReference = attemptTransferReference;
      await transaction.payoutAttempt.update({ where: { id: attempt.id }, data: attemptData });
    }
    const ledgerDescription = reversalAfterSuccess
      ? `${provider} withdrawal reversed after payout success`
      : reversalWhileProcessing
        ? `${provider} withdrawal transfer reversed while processing; reservation returned`
        : `Withdrawal reservation released after ${provider} failure`;
    await transaction.financialLedgerEntry.create({ data: { entryType: 'WITHDRAWAL_FAILED_REVERSAL', amount: withdrawal.amount, currency: withdrawal.currency, balanceAfter: new Prisma.Decimal(wallet.availableBalance).plus(withdrawal.amount), idempotencyKey: `${withdrawal.id}:failed-reversal`, description: ledgerDescription, walletId: withdrawal.walletId, withdrawalId: withdrawal.id, payoutId: withdrawal.payout.id } });
    if (reversalAfterSuccess && withdrawalFeeAmount.gt(0)) {
      await transaction.financialLedgerEntry.create({ data: { entryType: 'WITHDRAWAL_FEE_REVERSAL', amount: withdrawalFeeAmount, currency: withdrawal.currency, idempotencyKey: `${withdrawal.id}:fee-reversal`, description: 'Platform withdrawal charge reversed after payout reversal', walletId: withdrawal.walletId, withdrawalId: withdrawal.id, payoutId: withdrawal.payout.id } });
    }
    return { status: 'FAILED' };
  }

  return { status: 'PROCESSING' };
});

const recordWithdrawalReconciliationAudit = async ({ withdrawal, transferId, attempts }) => {
  try {
    await prisma.financialAuditLog.create({
      data: {
        entityType: 'WITHDRAWAL',
        entityId: withdrawal.id,
        action: 'RECONCILED',
        fromStatus: withdrawal.status,
        toStatus: withdrawal.status,
        reason: 'Provider reconciliation attempted',
        metadata: {
          provider: withdrawal.provider,
          ...(transferId ? { transferId: String(transferId) } : {}),
          ...(attempts ? { attempt: attempts } : {}),
        },
      },
    });
  } catch (error) {
    console.error('Withdrawal reconciliation audit event could not be recorded', {
      withdrawalId: withdrawal.id,
      provider: withdrawal.provider,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
};

const reconcileProcessingFlutterwaveWithdrawal = async ({ withdrawal, transferCode, attempt }) => {
  const now = new Date();
  await ensureWithdrawalReconciliationEvent({
    withdrawal,
    transferId: transferCode,
    now,
  });
  const claim = await claimWithdrawalReconciliationEvent({
    provider: 'FLUTTERWAVE',
    withdrawalId: withdrawal.id,
    now,
  });
  if (claim.state !== 'claimed') {
    if (claim.state === 'exhausted') {
      return {
        status: 'PROCESSING',
        unresolved: true,
        reconciliationExhausted: true,
        ...(claim.event?.nextAttemptAt ? { nextAttemptAt: claim.event.nextAttemptAt } : {}),
      };
    }
    if (claim.state === 'busy') {
      const latest = await prisma.withdrawal.findUnique({
        where: { id: withdrawal.id },
        select: { status: true },
      });
      if (latest && finalizedStatuses.has(latest.status)) {
        return { alreadyFinalized: true, status: latest.status };
      }
    }
    return {
      status: 'PROCESSING',
      unresolved: true,
      ...(claim.event?.nextAttemptAt ? { nextAttemptAt: claim.event.nextAttemptAt } : {}),
      ...(claim.state === 'busy' ? { reconciliationInProgress: true } : {}),
    };
  }

  await recordWithdrawalReconciliationAudit({
    withdrawal,
    transferId: transferCode,
    attempts: claim.event.attempts,
  });

  try {
    const transfer = await getFlutterwaveTransferById(transferCode);
    if (String(transfer.id) !== String(transferCode)) {
      throw providerError('Flutterwave transfer ID does not match the saved withdrawal attempt', 409);
    }
    assertTransferMatchesWithdrawal(withdrawal, transfer, 'FLUTTERWAVE');
    const status = normalizeFlutterwaveTransferStatus(transfer.status);
    if (status === 'PROCESSING') {
      const retryAt = await releaseWithdrawalReconciliationClaim({
        provider: 'FLUTTERWAVE',
        withdrawalId: withdrawal.id,
        token: claim.token,
        attempts: claim.event.attempts,
        error: `Flutterwave reports transfer status ${String(transfer.status).toUpperCase()}`,
      });
      if (attempt?.id) {
        await prisma.payoutAttempt.update({ where: { id: attempt.id }, data: { failureReason: null } });
      }
      return { status: 'PROCESSING', unresolved: true, nextAttemptAt: retryAt };
    }

    const result = await applyOutcome({ withdrawalId: withdrawal.id, status, providerTransfer: transfer });
    if (result.status === 'PROCESSING') {
      const retryAt = await releaseWithdrawalReconciliationClaim({
        provider: 'FLUTTERWAVE',
        withdrawalId: withdrawal.id,
        token: claim.token,
        attempts: claim.event.attempts,
        error: `Flutterwave reports transfer status ${String(transfer.status).toUpperCase()}`,
      });
      return { ...result, unresolved: true, nextAttemptAt: retryAt };
    }
    try {
      await completeWithdrawalReconciliation({
        provider: 'FLUTTERWAVE',
        withdrawalId: withdrawal.id,
        token: claim.token,
      });
    } catch (error) {
      console.error('Finalized withdrawal reconciliation event completion failed', {
        withdrawalId: withdrawal.id,
        status: result.status,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return { ...result, reconciliationEventPending: true };
    }
    return result;
  } catch (error) {
    const diagnostic = reconciliationErrorMessage('Flutterwave', error);
    if (attempt?.id) {
      await prisma.payoutAttempt.update({
        where: { id: attempt.id },
        data: { failureReason: diagnostic },
      });
    }
    const retryAt = await releaseWithdrawalReconciliationClaim({
      provider: 'FLUTTERWAVE',
      withdrawalId: withdrawal.id,
      token: claim.token,
      attempts: claim.event.attempts,
      error: diagnostic,
    });
    console.error('Flutterwave withdrawal verification failed; retry scheduled', {
      withdrawalId: withdrawal.id,
      attempt: claim.event.attempts,
      retryAt: retryAt.toISOString(),
      errorName: error instanceof Error ? error.name : 'UnknownError',
      status: Number.isInteger(error?.originalHttpStatus) ? error.originalHttpStatus : error?.status ?? null,
    });
    throw error;
  }
};

export const reconcileWithdrawal = async (withdrawalId) => {
  const withdrawal = await prisma.withdrawal.findUnique({
    where: { id: withdrawalId },
    select: {
      id: true,
      status: true,
      provider: true,
      providerReference: true,
      currency: true,
      payout: {
        select: {
          amount: true,
          attempts: {
            orderBy: [{ attemptNumber: 'desc' }],
            take: 1,
            select: { id: true, providerReference: true, failureReason: true },
          },
        },
      },
    },
  });
  if (!withdrawal) throw providerError('Withdrawal not found', 404);
  if (finalizedStatuses.has(withdrawal.status)) {
    return { alreadyFinalized: true, status: withdrawal.status };
  }
  if (!['PAYSTACK', 'FLUTTERWAVE'].includes(withdrawal.provider) || !withdrawal.providerReference) {
    throw providerError('Withdrawal is not ready for provider reconciliation', 422);
  }
  const attempt = withdrawal.payout?.attempts?.[0];
  const transferCode = attempt?.providerReference;
  if (withdrawal.provider === 'FLUTTERWAVE' && !transferCode) {
    return {
      status: 'PROCESSING',
      unresolved: true,
      manualReviewRequired: true,
      message: attempt?.failureReason
        ?? 'Flutterwave did not return a transfer ID. Keep the reservation and reconcile manually; do not submit another payout.',
    };
  }
  if (withdrawal.provider === 'FLUTTERWAVE' && withdrawal.status === 'PROCESSING') {
    if (!withdrawal.payout?.amount) throw providerError('Withdrawal payout record is missing', 409);
    return reconcileProcessingFlutterwaveWithdrawal({ withdrawal, transferCode, attempt });
  }

  await recordWithdrawalReconciliationAudit({ withdrawal, transferId: transferCode });
  const transfer = withdrawal.provider === 'FLUTTERWAVE'
    ? await getFlutterwaveTransferById(transferCode)
    : transferCode
      ? await getPaystackTransferByCode(transferCode)
      : await getPaystackTransferByReference(withdrawal.providerReference);
  if (!transfer) return { status: 'PROCESSING', unresolved: true };
  const status = withdrawal.provider === 'FLUTTERWAVE'
    ? normalizeFlutterwaveTransferStatus(transfer.status)
    : normalizePaystackTransferStatus(transfer.status);
  return applyOutcome({ withdrawalId, status, providerTransfer: transfer });
};

export const recoverFlutterwaveTransfer = async (withdrawalId, transferId, adminId) => {
  if (!/^\d+$/.test(String(transferId ?? ''))) throw providerError('A valid Flutterwave transfer ID is required', 400);
  const withdrawal = await prisma.withdrawal.findUnique({
    where: { id: withdrawalId },
    select: {
      id: true,
      seekerId: true,
      status: true,
      provider: true,
      providerReference: true,
      currency: true,
      payout: {
        select: {
          id: true,
          amount: true,
          recipientUserId: true,
          attempts: {
            orderBy: [{ attemptNumber: 'desc' }],
            take: 1,
            select: { id: true, providerReference: true, status: true },
          },
        },
      },
    },
  });
  const attempt = withdrawal?.payout?.attempts?.[0];
  if (!withdrawal || withdrawal.status !== 'PROCESSING' || withdrawal.provider !== 'FLUTTERWAVE'
    || !withdrawal.providerReference || !withdrawal.payout || !attempt
    || attempt.status !== 'PROCESSING'
    || withdrawal.payout.recipientUserId !== withdrawal.seekerId) {
    throw providerError('This withdrawal is not eligible for Flutterwave transfer recovery', 409);
  }
  if (attempt.providerReference && attempt.providerReference !== String(transferId)) {
    throw providerError('A Flutterwave transfer is already associated with this withdrawal', 409);
  }

  const transfer = await getFlutterwaveTransferById(String(transferId));
  if (!transfer || String(transfer.id) !== String(transferId)) {
    throw providerError('Flutterwave did not verify the specified transfer', 404);
  }
  let amountMatches = false;
  try {
    amountMatches = transfer.amount !== undefined && transfer.amount !== null
      && new Prisma.Decimal(transfer.amount).eq(withdrawal.payout.amount);
  } catch {
    amountMatches = false;
  }
  if (String(transfer.reference ?? '') !== withdrawal.providerReference
    || !amountMatches
    || String(transfer.currency ?? '').toUpperCase() !== withdrawal.currency) {
    throw providerError('The verified Flutterwave transfer does not match the saved withdrawal reference, amount, and currency', 409);
  }

  await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "Withdrawal" WHERE "id" = ${withdrawalId} FOR UPDATE`;
    const current = await transaction.withdrawal.findUnique({
      where: { id: withdrawalId },
      select: {
        id: true,
        seekerId: true,
        status: true,
        provider: true,
        providerReference: true,
        currency: true,
        payout: { select: { id: true, amount: true, recipientUserId: true } },
      },
    });
    if (!current?.payout) throw providerError('Withdrawal recovery state changed; refresh and review before continuing', 409);
    const currentAttempt = await transaction.payoutAttempt.findFirst({
      where: { payoutId: current.payout.id },
      orderBy: [{ attemptNumber: 'desc' }],
      select: { id: true, providerReference: true, status: true },
    });
    if (!current || current.status !== 'PROCESSING' || current.provider !== 'FLUTTERWAVE'
      || current.providerReference !== withdrawal.providerReference
      || current.currency !== withdrawal.currency
      || current.seekerId !== current.payout?.recipientUserId
      || !current.payout
      || !currentAttempt
      || currentAttempt.id !== attempt.id
      || currentAttempt.status !== 'PROCESSING'
      || (currentAttempt.providerReference && currentAttempt.providerReference !== String(transfer.id))) {
      throw providerError('Withdrawal recovery state changed; refresh and review before continuing', 409);
    }
    if (!new Prisma.Decimal(current.payout.amount).eq(withdrawal.payout.amount)) {
      throw providerError('Withdrawal recovery amount changed; refresh and review before continuing', 409);
    }
    const updated = await transaction.payoutAttempt.updateMany({
      where: {
        id: currentAttempt.id,
        status: 'PROCESSING',
        OR: [{ providerReference: null }, { providerReference: String(transfer.id) }],
      },
      data: { providerReference: String(transfer.id) },
    });
    if (updated.count !== 1) throw providerError('A different Flutterwave transfer is already associated with this withdrawal', 409);
    await transaction.financialAuditLog.create({
      data: {
        actorUserId: adminId,
        entityType: 'WITHDRAWAL',
        entityId: current.id,
        action: 'VERIFIED',
        fromStatus: current.status,
        toStatus: current.status,
        amount: current.payout.amount,
        currency: current.currency,
        reason: 'Admin associated a provider-verified Flutterwave transfer for withdrawal recovery',
        metadata: {
          provider: 'FLUTTERWAVE',
          providerReference: current.providerReference,
          transferId: String(transfer.id),
          verification: 'Flutterwave transfer lookup',
        },
      },
    });
  });

  const status = normalizeFlutterwaveTransferStatus(transfer.status);
  if (status === 'PROCESSING') return { status: 'PROCESSING', unresolved: true, transferAssociated: true };
  return applyOutcome({ withdrawalId, status, providerTransfer: transfer });
};

export const executeWithdrawal = async (withdrawalId) => {
  const existingWithdrawal = await prisma.withdrawal.findUnique({
    where: { id: withdrawalId },
    select: { status: true, provider: true, currency: true, payoutAccount: { select: { provider: true } } },
  });
  if (!existingWithdrawal) throw providerError('Withdrawal not found', 404);
  if (finalizedStatuses.has(existingWithdrawal.status) || existingWithdrawal.status === 'PROCESSING') {
    return { status: existingWithdrawal.status, alreadyHandled: true };
  }
  assertFreelancePaymentFeatureEnabled('withdrawalsEnabled');
  if (existingWithdrawal.currency === 'USD' && !isFlutterwaveUsdWithdrawalAvailable()) {
    throw providerError('USD withdrawals are unavailable until an approved beneficiary verification and settlement route are implemented', 503);
  }
  if (existingWithdrawal.currency === 'USD' && !resolveFreelancePaymentFeatures().usdWithdrawalsEnabled) {
    throw providerError('USD withdrawals are currently disabled', 503);
  }
  const payoutProvider = existingWithdrawal.provider ?? existingWithdrawal.payoutAccount?.provider;
  if (payoutProvider === 'FLUTTERWAVE' && !isFlutterwaveConfigured()) throw providerError('Flutterwave payout configuration is unavailable', 503);
  if (payoutProvider === 'PAYSTACK' && !isPaystackConfigured()) throw providerError('Paystack payout configuration is unavailable', 503);
  if (!['FLUTTERWAVE', 'PAYSTACK'].includes(payoutProvider)) throw providerError('This payout account is not configured for bank withdrawals', 422);
  const claim = await claimWithdrawal(withdrawalId);
  if (claim.finalized || claim.processing) return { status: claim.withdrawal.status, alreadyHandled: true };
  try {
    const { accountNumber, transferMetadata: meta } = claim.withdrawal.payoutDestination;
    const transfer = payoutProvider === 'FLUTTERWAVE'
      ? await createFlutterwaveTransfer({
        amount: claim.withdrawal.payout.amount.toString(),
        accountNumber,
        bankCode: claim.withdrawal.payoutDestination.bankCode,
        beneficiaryName: claim.withdrawal.payoutDestination.accountName,
        reference: claim.withdrawal.providerReference,
        narration: 'LeamJobs wallet withdrawal',
        currency: claim.withdrawal.currency,
        debitCurrency: claim.withdrawal.currency,
        ...(meta ? { meta } : {}),
      })
      : await createLegacyPaystackTransfer({ withdrawal: claim.withdrawal, accountNumber });
    const transferId = payoutProvider === 'FLUTTERWAVE' ? transfer?.id : transfer?.transfer_code;
    const transferIdMissing = payoutProvider === 'FLUTTERWAVE' && !transferId;
    const manualReviewMessage = 'Flutterwave returned no transfer ID. Keep the withdrawal reserved and reconcile manually; do not submit another payout.';
    if (transferId) {
      await associateAttemptTransfer(claim.attemptId, transferId, { failureReason: null });
    } else {
      await updateAttempt(claim.attemptId, { failureReason: manualReviewMessage });
    }
    const status = payoutProvider === 'FLUTTERWAVE'
      ? normalizeFlutterwaveTransferStatus(transfer.status)
      : normalizePaystackTransferStatus(transfer.status);
    if (status === 'PROCESSING') {
      if (transferIdMissing) {
        await prisma.$transaction(async (transaction) => {
          await transaction.withdrawal.updateMany({
            where: { id: withdrawalId, status: 'PROCESSING' },
            data: { failureReason: manualReviewMessage },
          });
          await transaction.payout.updateMany({
            where: { id: claim.payoutId, status: 'PROCESSING' },
            data: { failureReason: manualReviewMessage },
          });
        });
      }
      return {
        status: 'PROCESSING',
        unresolved: true,
        ...(transferIdMissing ? { manualReviewRequired: true, message: manualReviewMessage } : {}),
      };
    }
    return applyOutcome({ withdrawalId, status, providerTransfer: transfer });
  } catch (error) {
    if (payoutProvider === 'FLUTTERWAVE' && error?.name === 'FlutterwaveRequestError') {
      console.error('flutterwave_withdrawal_request_failed', {
        withdrawalId,
        provider: 'FLUTTERWAVE',
        originalHttpStatus: error.originalHttpStatus ?? null,
        providerStatus: error.providerStatus ?? null,
        providerCode: error.providerCode ?? null,
        providerMessage: error.providerMessage ?? null,
        normalizedStatus: error.status ?? null,
        outcomeUnknown: Boolean(error.outcomeUnknown),
      });
    }
    const definitiveRejection = payoutProvider === 'FLUTTERWAVE'
      ? error?.name === 'FlutterwaveRequestError' && !error.outcomeUnknown && [422, 503].includes(error.status)
      : error?.name === 'PaystackRequestError' && error.retryable === false;
    if (definitiveRejection) {
      const failureAmount = payoutProvider === 'PAYSTACK'
        ? Number(new Prisma.Decimal(claim.withdrawal.payout.amount).mul(100))
        : claim.withdrawal.payout.amount.toString();
      const failedTransfer = { amount: failureAmount, currency: claim.withdrawal.currency, reference: claim.withdrawal.providerReference, failure_reason: `${payoutProvider} rejected the withdrawal request` };
      return applyOutcome({ withdrawalId, status: 'FAILED', providerTransfer: failedTransfer, preSubmissionFailure: true });
    }
    const manualReviewRequired = payoutProvider === 'FLUTTERWAVE' && Boolean(error.outcomeUnknown);
    const failureReason = error.transferAssociationConflict
      ? 'A conflicting provider transfer ID is associated with this attempt. Keep the withdrawal reserved and reconcile manually; do not submit another payout.'
      : manualReviewRequired
        ? 'Flutterwave may have accepted the transfer, but no transfer ID was recorded. Keep the withdrawal reserved and reconcile manually; do not submit another payout.'
        : `${payoutProvider} transfer request outcome requires reconciliation`;
    await updateAttempt(claim.attemptId, { status: 'PROCESSING', failureReason });
    if (manualReviewRequired) {
      await prisma.$transaction(async (transaction) => {
        await transaction.withdrawal.updateMany({
          where: { id: withdrawalId, status: 'PROCESSING' },
          data: { failureReason },
        });
        await transaction.payout.updateMany({
          where: { id: claim.payoutId, status: 'PROCESSING' },
          data: { failureReason },
        });
      });
    }
    return {
      status: 'PROCESSING',
      unresolved: true,
      ...(manualReviewRequired || error.transferAssociationConflict ? { manualReviewRequired: true, message: failureReason } : {}),
      retryable: payoutProvider === 'PAYSTACK' ? error.retryable !== false : Boolean(error.outcomeUnknown),
    };
  }
};

export const executePendingWithdrawals = async ({ batchSize = 25 } = {}) => {
  const features = resolveFreelancePaymentFeatures();
  if (!features.withdrawalsEnabled) return [];
  const currencyFilter = isWithdrawalCurrencyEnabled('USD', features)
    ? { currency: { in: ['NGN', 'USD'] } }
    : { currency: 'NGN' };
  const withdrawals = await prisma.withdrawal.findMany({ where: { status: 'PENDING', ...currencyFilter }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: Math.min(Math.max(Number(batchSize) || 25, 1), 100), select: { id: true } });
  const results = [];
  for (const withdrawal of withdrawals) {
    try {
      results.push({ withdrawalId: withdrawal.id, ...(await executeWithdrawal(withdrawal.id)) });
    } catch (error) {
      results.push({
        withdrawalId: withdrawal.id,
        status: error?.preSubmissionFailure ? 'PENDING' : 'PROCESSING',
        unresolved: true,
        ...(error?.preSubmissionFailure ? { manualReviewRequired: true } : {}),
        error: {
          name: typeof error?.name === 'string' ? error.name : 'Error',
          message: typeof error?.message === 'string' ? error.message : 'Withdrawal execution failed',
        },
      });
    }
  }
  return results;
};

export const reconcilePendingWithdrawals = async ({ batchSize = 25 } = {}) => {
  const limit = Math.min(Math.max(Number(batchSize) || 25, 1), 100);
  const now = new Date();
  const leaseCutoff = new Date(now.getTime() - withdrawalReconciliationLeaseMs);
  await resolveFinalizedWithdrawalReconciliationEvents(limit);
  const dueEvents = await prisma.providerWebhookEvent.findMany({
    where: {
      provider: 'FLUTTERWAVE',
      eventType: withdrawalReconciliationEventType,
      processedAt: null,
      attempts: { lt: withdrawalReconciliationMaxAttempts },
      OR: [
        { processingStartedAt: null, nextAttemptAt: { lte: now } },
        { processingStartedAt: { lt: leaseCutoff } },
      ],
    },
    orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }],
    take: limit,
    select: { providerEventId: true, paymentReference: true, transactionId: true },
  });
  const dueReferences = [...new Set(dueEvents.map(({ paymentReference }) => paymentReference).filter(Boolean))];
  const dueWithdrawalIds = [
    ...new Set(dueEvents
      .map(({ providerEventId }) => withdrawalIdFromReconciliationEventId(providerEventId))
      .filter(Boolean)),
  ];
  const dueFlutterwaveWithdrawals = dueReferences.length
    ? await prisma.withdrawal.findMany({
      where: {
        status: 'PROCESSING',
        provider: 'FLUTTERWAVE',
        providerReference: { in: dueReferences },
        ...(dueWithdrawalIds.length ? { id: { in: dueWithdrawalIds } } : {}),
      },
      orderBy: [{ processingAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true },
    })
    : [];
  const unqueuedFlutterwaveIds = await prisma.$queryRaw`
    SELECT w."id"
    FROM "Withdrawal" AS w
    JOIN "Payout" AS p ON p."withdrawalId" = w."id"
    JOIN LATERAL (
      SELECT a."providerReference"
      FROM "PayoutAttempt" AS a
      WHERE a."payoutId" = p."id"
      ORDER BY a."attemptNumber" DESC
      LIMIT 1
    ) AS latest_attempt ON latest_attempt."providerReference" IS NOT NULL
    WHERE w."status" = 'PROCESSING'
      AND w."provider" = 'FLUTTERWAVE'
      AND w."providerReference" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM "ProviderWebhookEvent" AS e
        WHERE e."provider" = 'FLUTTERWAVE'
          AND e."providerEventId" = ${'withdrawal-reconciliation:'} || w."id"
      )
    ORDER BY w."processingAt" ASC NULLS FIRST, w."id" ASC
    LIMIT ${limit}
  `;
  const paystackWithdrawals = await prisma.withdrawal.findMany({
    where: { status: 'PROCESSING', provider: 'PAYSTACK' },
    orderBy: [{ processingAt: 'asc' }, { id: 'asc' }],
    take: limit,
    select: { id: true },
  });
  const withdrawals = [
    ...new Map([
      ...dueFlutterwaveWithdrawals,
      ...unqueuedFlutterwaveIds,
      ...paystackWithdrawals,
    ].map(({ id }) => [id, { id }])).values(),
  ].slice(0, limit);
  const results = [];
  for (const withdrawal of withdrawals) {
    try {
      results.push({ withdrawalId: withdrawal.id, ...(await reconcileWithdrawal(withdrawal.id)) });
    } catch (error) {
      results.push({
        withdrawalId: withdrawal.id,
        status: 'PROCESSING',
        unresolved: true,
        error: {
          name: typeof error?.name === 'string' ? error.name : 'Error',
          message: typeof error?.message === 'string' ? error.message : 'Withdrawal reconciliation failed',
        },
      });
    }
  }
  return results;
};
