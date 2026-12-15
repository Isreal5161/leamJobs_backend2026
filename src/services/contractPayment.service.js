import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import {
  getFlutterwaveTransactionByReference,
  FLUTTERWAVE_CHECKOUT_SESSION_MS,
  getFlutterwaveTransactionsByReference,
  initializeFlutterwavePayment,
  verifyFlutterwaveTransaction,
} from './flutterwave.service.js';
import { initializePaystackPayment, isPaystackConfigured, verifyPaystackTransaction } from './paystack.service.js';
import { contractSelect, ContractNotFoundError, mapContract } from './contract.service.js';
import { createNotification } from './notification.service.js';
import { assertCollectionCurrencyEnabled } from '../config/walletCurrencies.js';
import { assertFreelancePaymentFeatureEnabled } from '../config/freelancePaymentFeatures.js';
import { initializeSeekerWallet } from './wallet.service.js';
import { assertFlutterwaveUsdCollectionAvailable } from '../config/flutterwaveUsdCapabilities.js';
import { buildFlutterwaveReturnUrl } from '../utils/flutterwaveReturnUrl.js';
import { buildFlutterwaveDateWindows } from '../utils/flutterwaveTransactionWindows.js';
import {
  createPaymentVerificationMismatch,
  createSafeReconciliationError,
  sanitizePaymentVerificationMismatches,
} from '../utils/paymentReconciliationDiagnostics.js';

export class ContractPaymentError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = 'ContractPaymentError';
    this.status = status;
  }
}

const paymentSelect = {
  id: true,
  userId: true,
  escrowId: true,
  providerReference: true,
  transactionId: true,
  idempotencyKey: true,
  amount: true,
  currency: true,
  status: true,
  paymentType: true,
  provider: true,
  metadata: true,
  verifiedAt: true,
  createdAt: true,
};

const isSafelyResolvedAbandonedPayment = (payment) => {
  if (payment.provider !== 'FLUTTERWAVE') return false;
  const searchCompleteAt = Date.parse(payment.metadata?.reconciliationSearchCompleteAt);
  const graceElapsedAt = Date.parse(payment.metadata?.abandonmentGraceElapsedAt);
  const graceDeadline = checkoutAbandonmentGraceDeadline(payment);
  const reconciliationLeaseUntil = Date.parse(payment.metadata?.reconciliationLeaseUntil);
  return ['FAILED', 'CANCELLED'].includes(payment.status)
    && payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
    && payment.metadata?.providerLookupResult === 'EMPTY'
    && Number.isFinite(searchCompleteAt)
    && Number.isFinite(graceElapsedAt)
    && Number.isFinite(graceDeadline)
    && searchCompleteAt >= graceDeadline
    && searchCompleteAt >= graceElapsedAt
    && searchCompleteAt <= Date.now()
    && graceElapsedAt >= graceDeadline
    && graceElapsedAt <= Date.now()
    && (payment.metadata?.reconciliationLastError === null
      || payment.metadata?.reconciliationLastError === undefined)
    && payment.metadata?.reconciliationAutoPaused !== true
    && payment.metadata?.manualReviewRequired !== true
    && (!Number.isFinite(reconciliationLeaseUntil) || reconciliationLeaseUntil <= Date.now())
    && !payment.metadata?.[INITIALIZATION_CLAIM_KEY]
    && !payment.transactionId
    && !payment.metadata?.providerTransactionId;
};

const paymentResponse = (payment) => ({
  id: payment.id,
  providerReference: payment.providerReference,
  transactionId: payment.transactionId,
  amount: payment.amount.toFixed(2),
  currency: payment.currency,
  status: payment.status,
  paymentType: payment.paymentType,
  provider: payment.provider,
  checkoutUrl: payment.metadata?.checkoutUrl ?? null,
  checkoutExpiresAt: payment.metadata?.checkoutExpiresAt
    ?? (payment.provider === 'FLUTTERWAVE' && payment.createdAt instanceof Date
      ? new Date(payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS).toISOString()
      : null),
  cancellationRequested: payment.metadata?.cancellationProviderReconciliationPending === true
    && !isSafelyResolvedAbandonedPayment(payment),
  checkoutSessionExpiredAt: payment.metadata?.checkoutSessionExpiredAt ?? null,
  providerCancellationConfirmed: ['cancelled', 'canceled'].includes(
    String(payment.metadata?.providerStatus ?? '').toLowerCase(),
  ),
  locallyAbandoned: payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
    && ['PENDING', 'PROCESSING'].includes(payment.status),
  manualReviewRequired: payment.metadata?.manualReviewRequired === true,
  manualReviewReason: typeof payment.metadata?.manualReviewReason === 'string'
    ? payment.metadata.manualReviewReason
    : null,
  verifiedAt: payment.verifiedAt,
  createdAt: payment.createdAt,
});

const isAbandonedTerminalPayment = (payment) => (
  ['FAILED', 'CANCELLED'].includes(payment.status)
  && payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
);

const isUnresolvedAbandonedTerminalPayment = (payment) => (
  isAbandonedTerminalPayment(payment) && !isSafelyResolvedAbandonedPayment(payment)
);

const MAX_PAYMENT_AMOUNT = new Prisma.Decimal('9999999999.99');
const INITIALIZATION_CLAIM_KEY = 'checkoutInitialization';
const MAX_WEBHOOK_ATTEMPTS = 6;
const WEBHOOK_LEASE_MS = 15 * 60 * 1000;
const WEBHOOK_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];
const PAYMENT_RECONCILIATION_GRACE_MS = 5 * 60 * 1000;
const PAYMENT_RECONCILIATION_LEASE_MS = 2 * 60 * 1000;
const PAYMENT_RECONCILIATION_BASE_DELAY_MS = 60 * 1000;
// Retries are 1, 2, 4, 8, then 15 minutes; after eight attempts unresolved payments may wait up to one hour.
const PAYMENT_RECONCILIATION_MAX_DELAY_MS = 15 * 60 * 1000;
const PAYMENT_RECONCILIATION_LONG_TERM_MAX_DELAY_MS = 60 * 60 * 1000;
const PAYMENT_RECONCILIATION_MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
const PAYMENT_RECONCILIATION_ESCALATION_ATTEMPTS = 8;
const MAX_FLUTTERWAVE_TRANSACTION_PAGES = 10;

const reconciliationRetryDelay = (attempt, retryAfterMs = 0, longTerm = false) => {
  const maximumDelay = longTerm && attempt >= PAYMENT_RECONCILIATION_ESCALATION_ATTEMPTS
    ? PAYMENT_RECONCILIATION_LONG_TERM_MAX_DELAY_MS
    : PAYMENT_RECONCILIATION_MAX_DELAY_MS;
  const exponentialDelay = Math.min(
    PAYMENT_RECONCILIATION_BASE_DELAY_MS * (2 ** Math.min(Math.max(attempt - 1, 0), 16)),
    maximumDelay,
  );
  const providerDelay = Math.min(Math.max(retryAfterMs, 0), PAYMENT_RECONCILIATION_MAX_RETRY_AFTER_MS);
  return Math.max(exponentialDelay, providerDelay);
};

const contractPaymentNextRetryAt = (metadata, now = Date.now()) => {
  const scheduledAt = Date.parse(metadata?.reconciliationNextRetryAt);
  if (!Number.isFinite(scheduledAt)) return Number.NaN;
  const lastAttemptAt = Date.parse(
    metadata?.reconciliationLastAttemptAt ?? metadata?.reconciliationLastCheckedAt,
  );
  const retryCeiling = (Number.isFinite(lastAttemptAt) ? lastAttemptAt : now)
    + PAYMENT_RECONCILIATION_MAX_RETRY_AFTER_MS;
  return Math.min(scheduledAt, retryCeiling);
};

const classifyContractReconciliationError = (error) => {
  const status = Number.isInteger(error?.originalHttpStatus) ? error.originalHttpStatus : error?.status;
  if (status === 401 || status === 403 || (status >= 400 && status < 500 && status !== 408 && status !== 429)) return 'DETERMINISTIC';
  if (status === 408 || status === 429 || status >= 500 || error?.outcomeUnknown) return 'TRANSIENT';
  return 'INCONCLUSIVE';
};

const appendContractReconciliationEvent = (metadata, event) => ({
  reconciliationHistory: [
    ...(Array.isArray(metadata?.reconciliationHistory) ? metadata.reconciliationHistory : []),
    { ...event, at: event.at ?? new Date().toISOString() },
  ].slice(-50),
});

// Legacy snapshots store a lower seeker net; zero-fee rows are equivalent under either model.
const isAdditiveFundingSnapshot = (details) => (
  new Prisma.Decimal(details.seekerNetAmount).eq(details.agreedAmount)
);

const lockPaymentContract = async (transaction, contractId) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Contract"
    WHERE "id" = ${contractId}
    FOR UPDATE
  `;
  return transaction.contract.findUnique({
    where: { id: contractId },
    select: {
      id: true,
      applicationId: true,
      seekerId: true,
      type: true,
      status: true,
      employerId: true,
      employerArchivedAt: true,
      employer: { select: { email: true } },
      freelanceDetails: {
        select: {
          agreedAmount: true,
          currency: true,
          platformFeePercentage: true,
          platformFeeAmount: true,
          seekerNetAmount: true,
          escrow: {
            select: {
              id: true,
              status: true,
              grossAmount: true,
              platformFeeAmount: true,
              seekerNetAmount: true,
              payments: {
                where: { paymentType: 'CONTRACT_FUNDING' },
                orderBy: { createdAt: 'desc' },
                select: paymentSelect,
              },
            },
          },
        },
      },
    },
  });
};

const assertPaymentContract = (contract, employerId) => {
  if (!contract || contract.employerId !== employerId) throw new ContractNotFoundError();
  if (contract.employerArchivedAt) throw new ContractPaymentError('This contract is no longer available for funding', 409);
  if (contract.type === 'CONTRACT_PROJECT') {
    if (contract.status !== 'PENDING') throw new ContractPaymentError('This Contract Job is not awaiting payment');
  } else if (contract.type === 'FREELANCE_PROJECT') {
    if (!['PENDING', 'ACTIVE'].includes(contract.status)) {
      throw new ContractPaymentError('This freelance project is not eligible for funding');
    }
  } else {
    throw new ContractPaymentError('This contract type cannot be funded');
  }
  if (!contract.freelanceDetails?.escrow) throw new ContractPaymentError('The contract escrow is unavailable', 422);
  if (!['UNFUNDED', 'FUNDING'].includes(contract.freelanceDetails.escrow.status)) {
    throw new ContractPaymentError('This contract escrow is already funded');
  }
  if (!contract.freelanceDetails.agreedAmount || new Prisma.Decimal(contract.freelanceDetails.agreedAmount).lte(0)) {
    throw new ContractPaymentError('The contract amount is invalid', 422);
  }
  if (!/^[A-Z]{3}$/.test(contract.freelanceDetails.currency)) {
    throw new ContractPaymentError('The contract currency is invalid', 422);
  }
  const details = contract.freelanceDetails;
  if ([details.platformFeePercentage, details.platformFeeAmount, details.seekerNetAmount].some((value) => value === null || value === undefined)) {
    throw new ContractPaymentError('The contract funding terms are unavailable', 422);
  }
  const projectAmount = new Prisma.Decimal(details.agreedAmount);
  const percentage = new Prisma.Decimal(details.platformFeePercentage);
  const fee = new Prisma.Decimal(details.platformFeeAmount);
  const expectedFee = projectAmount.mul(percentage).dividedBy(100).toDecimalPlaces(2);
  if (percentage.lt(0) || percentage.gt(100) || fee.lt(0) || !fee.eq(expectedFee)) {
    throw new ContractPaymentError('The contract funding fee snapshot is invalid', 422);
  }
  if (!new Prisma.Decimal(details.seekerNetAmount).eq(projectAmount)
    && !new Prisma.Decimal(details.seekerNetAmount).eq(projectAmount.minus(fee).toDecimalPlaces(2))) {
    throw new ContractPaymentError('The contract seeker entitlement snapshot is invalid', 422);
  }
  const escrow = details.escrow;
  if (!new Prisma.Decimal(escrow.grossAmount).eq(projectAmount)
    || !new Prisma.Decimal(escrow.platformFeeAmount).eq(fee)
    || !new Prisma.Decimal(escrow.seekerNetAmount).eq(details.seekerNetAmount)) {
    throw new ContractPaymentError('The contract escrow funding snapshot is invalid', 422);
  }
};

const fundingPaymentAmount = (details) => {
  const projectAmount = new Prisma.Decimal(details.agreedAmount);
  const fee = new Prisma.Decimal(details.platformFeeAmount);
  return isAdditiveFundingSnapshot(details) ? projectAmount.plus(fee) : projectAmount;
};

const fundingBreakdown = (details, paymentAmount) => ({
  projectAmount: new Prisma.Decimal(details.agreedAmount).toFixed(2),
  fundingPercentage: new Prisma.Decimal(details.platformFeePercentage).toFixed(2),
  fundingCharge: new Prisma.Decimal(details.platformFeeAmount).toFixed(2),
  totalEmployerPayment: new Prisma.Decimal(paymentAmount).toFixed(2),
  seekerEntitlement: new Prisma.Decimal(details.seekerNetAmount).toFixed(2),
  currency: details.currency,
});

const getPaymentReturnPath = (redirectPath, contractId, providerReference) => {
  const fallbackPath = `/employer/contracts/${encodeURIComponent(contractId)}`;
  const returnUrl = new URL(redirectPath || fallbackPath, 'https://leamjobs.invalid');
  if ([
    '/employer/contracts/payment-result',
    '/admin/contracts/payment-result',
  ].includes(returnUrl.pathname)) {
    returnUrl.searchParams.set('contractId', contractId);
    returnUrl.searchParams.set('providerReference', providerReference);
  }
  return `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`;
};

const findExistingAttempt = (payments, idempotencyKey) => payments.find((payment) => (
  payment.idempotencyKey === idempotencyKey
  || ['PENDING', 'PROCESSING', 'SUCCESSFUL'].includes(payment.status)
));

const assertPaystackCollectionAvailable = (currency) => {
  if (!env.PAYSTACK_COLLECTION_ENABLED || !isPaystackConfigured() || !env.PAYSTACK_CONTRACT_CALLBACK_URL) {
    throw new ContractPaymentError('Paystack contract funding is not enabled or fully configured', 503);
  }
  if (currency !== 'NGN') {
    throw new ContractPaymentError('Paystack contract funding currently supports NGN only', 422);
  }
};

export const initializeContractPayment = async ({ contractId, employerId, idempotencyKey, redirectPath }) => {
  assertFreelancePaymentFeatureEnabled('contractFundingEnabled');
  const requestedKey = idempotencyKey?.trim();
  if (requestedKey && requestedKey.length > 100) throw new ContractPaymentError('Idempotency key is too long', 400);
  const initializationToken = crypto.randomUUID();

  const attempt = await prisma.$transaction(async (transaction) => {
    const contract = await lockPaymentContract(transaction, contractId);
    assertPaymentContract(contract, employerId);
    assertCollectionCurrencyEnabled(contract.freelanceDetails.currency);
    if (contract.freelanceDetails.escrow.payments.some((payment) => (
      payment.metadata?.manualReviewRequired === true
    ))) {
      throw new ContractPaymentError(
        'A previous payment requires administrator review. Do not start another payment until it is resolved.',
        409,
      );
    }
    if (contract.freelanceDetails.escrow.payments.some((payment) => (
      payment.metadata?.cancellationProviderReconciliationPending === true
      && !isSafelyResolvedAbandonedPayment(payment)
    ))) {
      throw new ContractPaymentError('A previous payment attempt is still awaiting provider reconciliation', 409);
    }
    if (contract.freelanceDetails.escrow.payments.some((payment) => (
      payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
      && !isSafelyResolvedAbandonedPayment(payment)
    ))) {
      throw new ContractPaymentError(
        'A previous checkout has no confirmed provider outcome. Check its status or ask an administrator to reconcile it before paying again.',
        409,
      );
    }
    const existing = findExistingAttempt(contract.freelanceDetails.escrow.payments, requestedKey);
    const provider = existing?.provider
      ?? contract.freelanceDetails.escrow.payments[0]?.provider
      ?? 'FLUTTERWAVE';
    if (existing?.status === 'SUCCESSFUL') {
      return {
        alreadyFunded: existing.metadata?.manualReviewRequired !== true,
        payment: existing,
        fundingBreakdown: fundingBreakdown(contract.freelanceDetails, existing.amount),
      };
    }
    const totalAmount = existing ? new Prisma.Decimal(existing.amount) : fundingPaymentAmount(contract.freelanceDetails);
    if (totalAmount.gt(MAX_PAYMENT_AMOUNT)) throw new ContractPaymentError('The total funding amount exceeds the supported limit', 422);

    if (existing) {
      await transaction.$queryRaw`
        SELECT "id"
        FROM "Payment"
        WHERE "id" = ${existing.id}
        FOR UPDATE
      `;
      const lockedPayment = await transaction.payment.findUnique({ where: { id: existing.id }, select: paymentSelect });
      if (lockedPayment?.status === 'FAILED' && lockedPayment.idempotencyKey === requestedKey) {
        return {
          alreadyFunded: false,
          payment: lockedPayment,
          fundingBreakdown: fundingBreakdown(contract.freelanceDetails, lockedPayment.amount),
        };
      }
      if (lockedPayment?.status !== 'FAILED'
        && (lockedPayment?.metadata?.checkoutUrl || lockedPayment?.metadata?.[INITIALIZATION_CLAIM_KEY])) {
        return {
          alreadyFunded: false,
          payment: lockedPayment,
          fundingBreakdown: fundingBreakdown(contract.freelanceDetails, lockedPayment.amount),
        };
      }
      if (lockedPayment?.provider === 'FLUTTERWAVE' && contract.freelanceDetails.currency === 'USD') {
        assertFlutterwaveUsdCollectionAvailable();
      }
      if (lockedPayment?.provider === 'PAYSTACK') {
        assertPaystackCollectionAvailable(contract.freelanceDetails.currency);
      }
      const metadata = { ...(lockedPayment?.metadata ?? {}) };
      const returnPath = getPaymentReturnPath(redirectPath, contractId, lockedPayment.providerReference);
      const payment = await transaction.payment.update({
        where: { id: existing.id },
        data: {
          metadata: {
            ...metadata,
            projectAmount: new Prisma.Decimal(contract.freelanceDetails.agreedAmount).toFixed(2),
            platformFeeAmount: new Prisma.Decimal(contract.freelanceDetails.platformFeeAmount).toFixed(2),
            fundingModel: isAdditiveFundingSnapshot(contract.freelanceDetails) ? 'ADDITIVE' : 'LEGACY_DEDUCTED',
            returnPath,
            ...(lockedPayment.provider === 'FLUTTERWAVE'
              ? {
                checkoutInitializationStartedAt: new Date().toISOString(),
                checkoutExpiresAt: new Date(Date.now() + FLUTTERWAVE_CHECKOUT_SESSION_MS).toISOString(),
              }
              : {}),
            [INITIALIZATION_CLAIM_KEY]: initializationToken,
          },
        },
        select: paymentSelect,
      });
      return {
        alreadyFunded: false,
        provider: lockedPayment.provider,
        payment,
        initializationToken,
        email: contract.employer.email,
        amount: payment.amount,
        currency: payment.currency,
        fundingBreakdown: fundingBreakdown(contract.freelanceDetails, payment.amount),
      };
    }

    if (provider === 'PAYSTACK') {
      assertPaystackCollectionAvailable(contract.freelanceDetails.currency);
    }
    if (provider === 'FLUTTERWAVE' && contract.freelanceDetails.currency === 'USD') {
      assertFlutterwaveUsdCollectionAvailable();
    }
    await initializeSeekerWallet(transaction, contract.seekerId, contract.freelanceDetails.currency);
    const providerReference = `leamjobs_${contractId}_${crypto.randomUUID()}`;
    const returnPath = getPaymentReturnPath(redirectPath, contractId, providerReference);
    const payment = await transaction.payment.create({
      data: {
        userId: employerId,
        escrowId: contract.freelanceDetails.escrow.id,
        providerReference,
        idempotencyKey: requestedKey || `contract:${contractId}:${crypto.randomUUID()}`,
        amount: totalAmount,
        currency: contract.freelanceDetails.currency,
        status: 'PENDING',
        paymentType: 'CONTRACT_FUNDING',
        provider,
        metadata: {
          contractId,
          returnPath,
          projectAmount: new Prisma.Decimal(contract.freelanceDetails.agreedAmount).toFixed(2),
          platformFeeAmount: new Prisma.Decimal(contract.freelanceDetails.platformFeeAmount).toFixed(2),
          fundingModel: isAdditiveFundingSnapshot(contract.freelanceDetails) ? 'ADDITIVE' : 'LEGACY_DEDUCTED',
          ...(provider === 'FLUTTERWAVE'
            ? {
              checkoutInitializationStartedAt: new Date().toISOString(),
              checkoutExpiresAt: new Date(Date.now() + FLUTTERWAVE_CHECKOUT_SESSION_MS).toISOString(),
              reconciliationHistory: [{ event: 'CHECKOUT_CREATED', at: new Date().toISOString() }],
            }
            : {}),
          [INITIALIZATION_CLAIM_KEY]: initializationToken,
        },
      },
      select: paymentSelect,
    });
    return {
      alreadyFunded: false,
      provider,
      payment,
      initializationToken,
      email: contract.employer.email,
      amount: totalAmount,
      currency: contract.freelanceDetails.currency,
      fundingBreakdown: fundingBreakdown(contract.freelanceDetails, totalAmount),
    };
  });

  if (attempt.alreadyFunded) {
    return {
      alreadyFunded: Boolean(attempt.alreadyFunded),
      payment: paymentResponse(attempt.payment),
      fundingBreakdown: attempt.fundingBreakdown,
    };
  }
  if (attempt.payment.metadata?.checkoutUrl || !attempt.initializationToken) {
    return {
      alreadyFunded: false,
      payment: paymentResponse(attempt.payment),
      fundingBreakdown: attempt.fundingBreakdown,
    };
  }
  if (!attempt.email) {
    await releaseInitializationClaim(attempt.payment.id, attempt.initializationToken);
    throw new ContractPaymentError('Employer email is required to start payment', 422);
  }
  const frontendBaseUrl = env.FRONTEND_URL_PROD || env.FRONTEND_URL;
  if (!frontendBaseUrl) {
    await releaseInitializationClaim(attempt.payment.id, attempt.initializationToken);
    throw new ContractPaymentError('Frontend return URL is not configured', 503);
  }

  let checkoutCreated = false;
  let checkout;
  try {
    const amount = new Prisma.Decimal(attempt.amount).toFixed(2);
    checkout = attempt.provider === 'PAYSTACK'
      ? await initializePaystackPayment({
        amount,
        currency: attempt.currency,
        email: attempt.email,
        reference: attempt.payment.providerReference,
        callbackUrl: env.PAYSTACK_CONTRACT_CALLBACK_URL,
        metadata: {
          contractId,
          paymentId: attempt.payment.id,
          returnPath: redirectPath || `/employer/contracts/${encodeURIComponent(contractId)}`,
        },
      })
      : await initializeFlutterwavePayment({
        amount,
        currency: attempt.currency,
        email: attempt.email,
        txRef: attempt.payment.providerReference,
        meta: {
          contractId,
          projectAmount: attempt.payment.metadata?.projectAmount ?? amount,
          platformFeeAmount: attempt.payment.metadata?.platformFeeAmount ?? '0.00',
        },
        redirectUrl: buildFlutterwaveReturnUrl(attempt.payment.providerReference, frontendBaseUrl),
      });
    if (checkout.providerReference !== attempt.payment.providerReference) {
      const referenceError = new ContractPaymentError('Payment provider returned an unexpected reference', 502);
      referenceError.outcomeUnknown = true;
      throw referenceError;
    }
    checkoutCreated = true;
    const updated = await persistInitializedCheckout(
      attempt.payment.id,
      attempt.initializationToken,
      checkout.checkoutUrl,
    );
    if (!updated?.metadata?.checkoutUrl) {
      const error = new ContractPaymentError('Checkout is awaiting provider reconciliation', 503);
      error.outcomeUnknown = true;
      throw error;
    }
    return {
      alreadyFunded: false,
      payment: paymentResponse(updated ?? attempt.payment),
      fundingBreakdown: attempt.fundingBreakdown,
    };
  } catch (error) {
    if (checkoutCreated && checkout?.checkoutUrl) {
      try {
        const recovered = await persistInitializedCheckout(
          attempt.payment.id,
          attempt.initializationToken,
          checkout.checkoutUrl,
        );
        if (recovered?.metadata?.checkoutUrl) {
          return {
            alreadyFunded: false,
            payment: paymentResponse(recovered),
            fundingBreakdown: attempt.fundingBreakdown,
          };
        }
      } catch (recoveryError) {
        console.error('Contract checkout URL recovery persistence failed:', {
          paymentId: attempt.payment.id,
          provider: attempt.provider,
          errorName: typeof recoveryError?.name === 'string' ? recoveryError.name : 'Error',
        });
      }
      return {
        alreadyFunded: false,
        payment: {
          ...paymentResponse(attempt.payment),
          checkoutUrl: checkout.checkoutUrl,
        },
        fundingBreakdown: attempt.fundingBreakdown,
      };
    }
    if (!checkoutCreated && !error.outcomeUnknown) {
      await markInitializationFailed(attempt.payment.id, attempt.initializationToken);
    }
    throw error;
  }
};

const releaseInitializationClaim = async (paymentId, token) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "id" = ${paymentId}
    FOR UPDATE
  `;
  const current = await transaction.payment.findUnique({ where: { id: paymentId }, select: paymentSelect });
  if (!current || current.metadata?.[INITIALIZATION_CLAIM_KEY] !== token) return;
  const metadata = { ...(current.metadata ?? {}) };
  delete metadata[INITIALIZATION_CLAIM_KEY];
  await transaction.payment.update({ where: { id: paymentId }, data: { metadata }, select: paymentSelect });
});

const persistInitializedCheckout = async (paymentId, token, checkoutUrl) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "id" = ${paymentId}
    FOR UPDATE
  `;
  const current = await transaction.payment.findUnique({ where: { id: paymentId }, select: paymentSelect });
  if (!current || current.metadata?.checkoutUrl || current.metadata?.[INITIALIZATION_CLAIM_KEY] !== token) return current;
  return transaction.payment.update({
    where: { id: paymentId },
    data: {
      metadata: {
        ...(current.metadata ?? {}),
        checkoutUrl,
        ...(current.provider === 'FLUTTERWAVE'
          ? {
            checkoutInitializedAt: current.metadata?.checkoutInitializationStartedAt ?? new Date().toISOString(),
            checkoutExpiresAt: current.metadata?.checkoutExpiresAt
              ?? new Date(Date.now() + FLUTTERWAVE_CHECKOUT_SESSION_MS).toISOString(),
          }
          : {}),
        [INITIALIZATION_CLAIM_KEY]: null,
      },
    },
    select: paymentSelect,
  });
});

const markInitializationFailed = async (paymentId, token) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "id" = ${paymentId}
    FOR UPDATE
  `;
  const current = await transaction.payment.findUnique({ where: { id: paymentId }, select: paymentSelect });
  if (!current || current.metadata?.[INITIALIZATION_CLAIM_KEY] !== token) return;
  const metadata = { ...(current.metadata ?? {}) };
  delete metadata[INITIALIZATION_CLAIM_KEY];
  delete metadata.checkoutUrl;
  await transaction.payment.update({
    where: { id: paymentId },
    data: {
      status: current.status === 'PENDING' ? 'FAILED' : current.status,
      metadata: {
        ...metadata,
        checkoutInitializationFailedAt: new Date().toISOString(),
      },
    },
    select: paymentSelect,
  });
});

const validateProviderPayment = (providerPayment, payment, transactionId) => {
  const isPaystack = payment.provider === 'PAYSTACK';
  const providerReference = isPaystack ? providerPayment.reference : (providerPayment.tx_ref || providerPayment.reference);
  const providerTransactionId = String(providerPayment.id ?? '');
  const referenceMatches = providerReference === payment.providerReference;
  const transactionMatches = isPaystack
    ? /^\d+$/.test(providerTransactionId) && (!/^\d+$/.test(String(transactionId ?? '')) || providerTransactionId === String(transactionId))
    : providerTransactionId === String(transactionId);
  const amountMatches = isPaystack
    ? Number.isInteger(Number(providerPayment.amount))
      && new Prisma.Decimal(providerPayment.amount ?? 0).eq(new Prisma.Decimal(payment.amount).mul(100))
    : (() => {
      try {
        return new Prisma.Decimal(providerPayment.amount ?? 0).eq(payment.amount);
      } catch {
        return false;
      }
    })();
  const currencyMatches = String(providerPayment.currency || '').toUpperCase() === String(payment.currency || '').toUpperCase();
  const status = String(providerPayment.status ?? '').toLowerCase();
  if (!referenceMatches || !transactionMatches) {
    throw new ContractPaymentError(`${payment.provider} payment verification failed`, 422);
  }
  if (!amountMatches || !currencyMatches) {
    const error = new ContractPaymentError(`${payment.provider} payment verification failed`, 422);
    if (!isPaystack && status === 'successful') {
      error.verificationMismatch = createPaymentVerificationMismatch({
        reason: !amountMatches ? 'AMOUNT_MISMATCH' : 'CURRENCY_MISMATCH',
        providerReference: payment.providerReference,
        transactionId: providerTransactionId,
        expectedAmount: payment.amount.toString(),
        actualAmount: providerPayment.amount,
        expectedCurrency: payment.currency,
        actualCurrency: providerPayment.currency,
      });
    }
    throw error;
  }
  const paymentStatus = isPaystack
    ? status === 'success'
      ? 'SUCCESSFUL'
      : status === 'abandoned'
        ? 'CANCELLED'
        : status === 'failed' || status === 'expired'
        ? 'FAILED'
        : 'PROCESSING'
    : status === 'successful'
      ? 'SUCCESSFUL'
      : status === 'cancelled' || status === 'canceled'
        ? 'CANCELLED'
        : status === 'failed' || status === 'expired'
        ? 'FAILED'
        : 'PROCESSING';
  return { status: paymentStatus, transactionId: providerTransactionId };
};

const recordContractSuccessfulMismatch = async ({ payment, contract, transactionId, mismatch }) => {
  const updatedPayment = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Contract"
      WHERE "id" = ${contract.id}
      FOR UPDATE
    `;
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Escrow"
      WHERE "id" = ${payment.escrowId}
      FOR UPDATE
    `;
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Payment"
      WHERE "id" = ${payment.id}
      FOR UPDATE
    `;
    const current = await transaction.payment.findUnique({
      where: { id: payment.id },
      select: paymentSelect,
    });
    const escrow = await transaction.escrow.findUnique({
      where: { id: payment.escrowId },
      select: { id: true, status: true, currency: true },
    });
    if (!current || !escrow) throw new ContractPaymentError('Payment escrow is unavailable', 422);
    assertContractFundingPayment(current, contract, escrow);

    const manualReviewReasons = [...new Set([
      ...(Array.isArray(current.metadata?.manualReviewReasons)
        ? current.metadata.manualReviewReasons.filter((reason) => typeof reason === 'string')
        : []),
      'PROVIDER_SUCCESS_DETAILS_MISMATCH',
      ...(current.transactionId && current.transactionId !== transactionId
        ? ['MULTIPLE_PROVIDER_SUCCESSES']
        : []),
    ])];
    const verificationMismatches = sanitizePaymentVerificationMismatches(current.metadata);
    verificationMismatches.push(mismatch);
    const uniqueVerificationMismatches = sanitizePaymentVerificationMismatches({
      verificationMismatches,
    });
    const additionalProviderTransactionIds = [...new Set([
      ...(Array.isArray(current.metadata?.additionalProviderTransactionIds)
        ? current.metadata.additionalProviderTransactionIds.filter((id) => typeof id === 'string' && /^\d+$/.test(id))
        : []),
      ...(current.transactionId && current.transactionId !== transactionId ? [transactionId] : []),
    ])];
    const updateData = {
      status: 'SUCCESSFUL',
      transactionId: current.transactionId ?? transactionId,
      verifiedAt: current.verifiedAt ?? new Date(),
      metadata: {
        ...(current.metadata ?? {}),
        providerStatus: 'successful',
        providerTransactionId: current.transactionId ?? transactionId,
        verificationFailure: mismatch.reason,
        verificationMismatch: mismatch,
        verificationMismatches: uniqueVerificationMismatches,
        manualReviewRequired: true,
        manualReviewReason: 'PROVIDER_SUCCESS_DETAILS_MISMATCH',
        manualReviewReasons,
        additionalProviderTransactionIds,
        localResolution: null,
        cancellationProviderReconciliationPending: false,
        [INITIALIZATION_CLAIM_KEY]: null,
      },
    };
    return transaction.payment.update({
      where: { id: current.id },
      data: updateData,
      select: paymentSelect,
    });
  });
  await createNotification({
    recipientUserId: payment.userId,
    type: 'ALERT',
    category: 'PAYMENT',
    eventKey: `contract:payment-verification-mismatch:${payment.id}`,
    title: 'Contract payment requires review',
    message: 'Flutterwave confirmed a successful transaction, but its details do not match the saved funding request. No additional escrow funding was applied; do not make another payment until this is reviewed.',
    link: `/employer/contracts/${contract.id}`,
  }).catch(() => undefined);
  return updatedPayment;
};

const assertContractFundingPayment = (payment, contract, escrow) => {
  if (
    !['FLUTTERWAVE', 'PAYSTACK'].includes(payment.provider)
    || payment.paymentType !== 'CONTRACT_FUNDING'
    || payment.userId !== contract.employerId
    || payment.escrowId !== escrow.id
  ) {
    throw new ContractPaymentError('Payment is not consistently associated with its contract escrow', 409);
  }
  const paymentCurrency = String(payment.currency || '').toUpperCase();
  const escrowCurrency = String(escrow.currency || '').toUpperCase();
  const contractCurrency = String(contract.freelanceDetails?.currency || '').toUpperCase();
  if (!paymentCurrency || paymentCurrency !== escrowCurrency || paymentCurrency !== contractCurrency) {
    throw new ContractPaymentError('Payment currency does not match its contract escrow', 409);
  }
};

const assertWebhookClaim = async (transaction, webhookClaim) => {
  if (!webhookClaim) return;
  const rows = await transaction.$queryRaw`
    SELECT "id"
    FROM "ProviderWebhookEvent"
    WHERE "id" = ${webhookClaim.id}
      AND "claimToken" = ${webhookClaim.token}
      AND "processedAt" IS NULL
    FOR UPDATE
  `;
  if (rows.length !== 1) throw new ContractPaymentError('Webhook recovery claim expired; retry reconciliation', 503);
};

const transitionPaymentStatus = async (payment, status, metadata, webhookClaim = null) => prisma.$transaction(async (transaction) => {
  if (typeof payment.metadata?.contractId === 'string') {
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Contract"
      WHERE "id" = ${payment.metadata.contractId}
      FOR UPDATE
    `;
  }
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Escrow"
    WHERE "id" = ${payment.escrowId}
    FOR UPDATE
  `;
  await assertWebhookClaim(transaction, webhookClaim);
  const [current, escrow] = await Promise.all([
    transaction.payment.findUnique({ where: { id: payment.id }, select: paymentSelect }),
    transaction.escrow.findUnique({ where: { id: payment.escrowId }, select: { id: true, status: true } }),
  ]);
  if (!current || !escrow) throw new ContractPaymentError('Payment escrow is unavailable', 422);
  if (current.status === 'SUCCESSFUL' || escrow.status === 'FUNDED') return current;
  if (current.status === 'CANCELLED'
    && ['FAILED', 'CANCELLED'].includes(status)
    && current.metadata?.localResolution !== 'CHECKOUT_ABANDONED'
    && ['UNFUNDED', 'FUNDING'].includes(escrow.status)) {
    return transaction.payment.update({
      where: { id: payment.id },
      data: {
        status: 'CANCELLED',
        metadata: {
          ...(current.metadata ?? {}),
          ...metadata,
          cancellationProviderReconciliationPending: false,
        },
      },
      select: paymentSelect,
    });
  }
  const locallyAbandonedTerminal = isAbandonedTerminalPayment(current);
  if ((!['PENDING', 'PROCESSING'].includes(current.status) && !locallyAbandonedTerminal)
    || !['UNFUNDED', 'FUNDING'].includes(escrow.status)) return current;
  return transaction.payment.update({
    where: { id: payment.id },
    data: {
      status,
      metadata: {
        ...(current.metadata ?? {}),
        ...metadata,
        ...(current.metadata?.localResolution === 'CHECKOUT_ABANDONED'
          && status === 'SUCCESSFUL'
          ? { localResolution: null }
          : {}),
      },
    },
    select: paymentSelect,
  });
});

const findPaymentForVerification = async ({ contractId, employerId, providerReference }) => {
  if (!contractId) {
    if (!providerReference) throw new ContractNotFoundError();
    const payment = await prisma.payment.findUnique({
      where: { providerReference },
      select: {
        ...paymentSelect,
        escrow: {
          select: {
            id: true,
            currency: true,
            freelanceContract: {
              select: {
                contract: {
                  select: {
                    id: true,
                    employerId: true,
                    freelanceDetails: { select: { currency: true } },
                  },
                },
              },
            },
          },
        },
      },
    });
    const resolvedContract = payment?.escrow?.freelanceContract?.contract;
    if (!payment || !resolvedContract || (employerId && resolvedContract.employerId !== employerId)) throw new ContractNotFoundError();
    assertContractFundingPayment(payment, resolvedContract, payment.escrow);
    const fullContract = await prisma.contract.findUnique({ where: { id: resolvedContract.id }, select: contractSelect });
    return { contract: fullContract, payment };
  }

  const contract = await prisma.contract.findFirst({
    where: { ...(contractId ? { id: contractId } : {}), ...(employerId ? { employerId } : {}) },
    select: {
      id: true,
      employerId: true,
      freelanceDetails: {
        select: {
          currency: true,
          escrow: {
            select: {
              id: true,
              currency: true,
              payments: { where: { paymentType: 'CONTRACT_FUNDING' }, orderBy: { createdAt: 'desc' }, select: paymentSelect },
            },
          },
        },
      },
    },
  });
  if (!contract?.freelanceDetails?.escrow) throw new ContractNotFoundError();
  const payment = providerReference
    ? contract.freelanceDetails.escrow.payments.find((item) => item.providerReference === providerReference)
    : contract.freelanceDetails.escrow.payments.find((item) => ['PENDING', 'PROCESSING'].includes(item.status));
  if (!payment) throw new ContractPaymentError('Payment attempt not found', 404);
  assertContractFundingPayment(payment, contract, contract.freelanceDetails.escrow);
  return { contract, payment };
};

export const verifyContractPayment = async ({
  contractId,
  employerId,
  providerReference,
  transactionId,
  webhookClaim = null,
  expectedProvider,
  reconciliationClaimed = false,
  forceReconciliation = false,
}) => {
  const foundPayment = await findPaymentForVerification({ contractId, employerId, providerReference });
  const contract = foundPayment.contract;
  let payment = foundPayment.payment;
  if (expectedProvider && payment.provider !== expectedProvider) {
    throw new ContractPaymentError('Webhook provider does not match the stored payment provider', 409);
  }
  const resolvedContractId = contractId || contract.id;
  if (payment.status === 'SUCCESSFUL') {
    const suppliedTransactionId = String(transactionId ?? '');
    const transactionMatches = payment.provider === 'PAYSTACK'
      ? (!/^\d+$/.test(suppliedTransactionId) || payment.transactionId === suppliedTransactionId)
        && (!suppliedTransactionId || suppliedTransactionId === payment.providerReference || /^\d+$/.test(suppliedTransactionId))
      : payment.transactionId === suppliedTransactionId;
    if (!transactionMatches) {
      if (payment.provider === 'FLUTTERWAVE' && /^\d+$/.test(suppliedTransactionId)) {
        const additionalProviderPayment = await verifyFlutterwaveTransaction(suppliedTransactionId);
        let additionalVerification;
        try {
          additionalVerification = validateProviderPayment(additionalProviderPayment, payment, suppliedTransactionId);
        } catch (error) {
          if (!error.verificationMismatch) throw error;
          const reviewedPayment = await recordContractSuccessfulMismatch({
            payment,
            contract,
            transactionId: suppliedTransactionId,
            mismatch: error.verificationMismatch,
          });
          return {
            payment: paymentResponse(reviewedPayment),
            manualReviewRequired: true,
            contract: await getContractForPayment(resolvedContractId, employerId),
          };
        }
        if (additionalVerification.status === 'PROCESSING') {
          return {
            payment: paymentResponse(payment),
            pending: true,
            contract: await getContractForPayment(resolvedContractId, employerId),
          };
        }
        if (additionalVerification.status === 'SUCCESSFUL') {
          const updatedPayment = await recordAdditionalFlutterwaveSuccesses(
            payment.id,
            payment.transactionId,
            [additionalVerification.transactionId],
          );
          if (!updatedPayment) throw new ContractPaymentError('Payment changed while recording the additional provider transaction', 409);
          await createNotification({
            recipientUserId: contract.employerId,
            type: 'ALERT',
            category: 'PAYMENT',
            eventKey: `contract:payment-manual-review:${payment.id}`,
            title: 'Additional contract payment needs review',
            message: 'Flutterwave confirmed more than one successful transaction for this contract payment reference. Escrow funding is protected against duplicates; an administrator must review the charges and escrow status.',
            link: `/employer/contracts/${resolvedContractId}`,
          });
          return {
            payment: paymentResponse(updatedPayment),
            manualReviewRequired: true,
            contract: await getContractForPayment(resolvedContractId, employerId),
          };
        }
        return {
          payment: paymentResponse(payment),
          contract: await getContractForPayment(resolvedContractId, employerId),
        };
      }
      throw new ContractPaymentError(`${payment.provider} transaction does not match the reconciled payment`, 409);
    }
    return {
      payment: paymentResponse(payment),
      manualReviewRequired: payment.metadata?.manualReviewRequired === true,
      contract: await getContractForPayment(resolvedContractId, employerId),
    };
  }
  if (!webhookClaim && !reconciliationClaimed && ['PENDING', 'PROCESSING'].includes(payment.status)) {
    const claim = await recordContractPaymentReconciliationAttempt(payment, { force: forceReconciliation });
    if (!claim) {
      return {
        payment: paymentResponse(payment),
        pending: true,
        contract: await getContractForPayment(resolvedContractId, employerId),
      };
    }
    payment = { ...payment, metadata: claim.metadata };
  }
  let providerPayment;
  try {
    providerPayment = payment.provider === 'PAYSTACK'
      ? await verifyPaystackTransaction(payment.providerReference)
      : await verifyFlutterwaveTransaction(transactionId);
  } catch (error) {
    if (payment.provider === 'FLUTTERWAVE') {
      await recordContractPaymentReconciliationError(payment, error, 'CONTRACT_TRANSACTION_VERIFY');
    }
    throw error;
  }
  let verification;
  try {
    verification = validateProviderPayment(providerPayment, payment, transactionId);
  } catch (error) {
    if (error.verificationMismatch) {
      const reviewedPayment = await recordContractSuccessfulMismatch({
        payment,
        contract,
        transactionId: String(providerPayment?.id ?? transactionId),
        mismatch: error.verificationMismatch,
      });
      return {
        payment: paymentResponse(reviewedPayment),
        manualReviewRequired: true,
        contract: await getContractForPayment(resolvedContractId, employerId),
      };
    }
    if (!webhookClaim) {
      await transitionPaymentStatus(payment, 'PROCESSING', {
        ...(payment.metadata ?? {}),
        contractId: resolvedContractId,
        verificationFailure: error.message,
        providerTransactionId: String(providerPayment?.id ?? transactionId ?? ''),
      });
    }
    await createNotification({
      recipientUserId: employerId,
      type: 'ALERT',
      category: 'PAYMENT',
      eventKey: `contract:payment-verification-review:${payment.id}`,
      title: 'Contract payment could not be verified',
      message: 'The funding payment is still under verification. Please wait before starting another payment.',
      link: `/employer/contracts/${resolvedContractId}`,
    }).catch(() => undefined);
    throw error;
  }

  if (verification.status === 'FAILED' || verification.status === 'CANCELLED') {
    const providerCancelled = verification.status === 'CANCELLED';
    const updatedPayment = await transitionPaymentStatus(payment, 'FAILED', {
      ...(payment.metadata ?? {}),
      contractId: resolvedContractId,
      providerStatus: String(providerPayment.status ?? ''),
      verificationFailure: providerCancelled ? 'provider_payment_cancelled' : 'provider_payment_failed',
      providerTransactionId: verification.transactionId,
      cancellationProviderReconciliationPending: false,
      reconciliationNextRetryAt: null,
      reconciliationLeaseUntil: null,
      ...appendContractReconciliationEvent(payment.metadata, {
        event: providerCancelled ? 'PAYMENT_PROVIDER_CANCELLED' : 'PAYMENT_PROVIDER_FAILED',
        providerStatus: String(providerPayment.status ?? ''),
        reason: providerCancelled ? 'provider_confirmed_cancelled' : 'provider_confirmed_failed',
      }),
    }, webhookClaim);
    if (updatedPayment.status === 'SUCCESSFUL') {
      if (updatedPayment.transactionId !== verification.transactionId) {
        throw new ContractPaymentError(`${payment.provider} transaction does not match the reconciled payment`, 409);
      }
      return { payment: paymentResponse(updatedPayment), contract: await getContractForPayment(resolvedContractId, employerId) };
    }
    await createNotification({
      recipientUserId: employerId,
      type: 'ALERT',
      category: 'PAYMENT',
      eventKey: `contract:payment-${providerCancelled ? 'cancelled' : 'failed'}:${payment.id}`,
      title: providerCancelled ? 'Contract payment cancelled' : 'Contract payment failed',
      message: providerCancelled
        ? `${payment.provider} confirmed that the funding payment was cancelled. You can start a new payment attempt.`
        : `${payment.provider} confirmed that the funding payment failed. You can start a new payment attempt.`,
      link: `/employer/contracts/${resolvedContractId}`,
    }).catch(() => undefined);
    const error = new ContractPaymentError(`${payment.provider} payment verification ${providerCancelled ? 'was cancelled' : 'failed'}`, 422);
    error.reconciliationComplete = true;
    throw error;
  }

  if (verification.status === 'PROCESSING') {
    const updatedPayment = await transitionPaymentStatus(payment, 'PROCESSING', {
      ...(payment.metadata ?? {}),
      contractId: resolvedContractId,
      providerStatus: String(providerPayment.status ?? ''),
      providerTransactionId: verification.transactionId,
    }, webhookClaim);
    if (updatedPayment.status === 'SUCCESSFUL' && updatedPayment.transactionId !== verification.transactionId) {
      throw new ContractPaymentError(`${payment.provider} transaction does not match the reconciled payment`, 409);
    }
    return {
      payment: paymentResponse(updatedPayment),
      pending: ['PENDING', 'PROCESSING'].includes(updatedPayment.status),
      failed: updatedPayment.status === 'FAILED',
      contract: await getContractForPayment(resolvedContractId, employerId),
    };
  }

  const result = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Contract"
      WHERE "id" = ${resolvedContractId}
      FOR UPDATE
    `;
    const lockedContract = await transaction.contract.findFirst({
      where: { id: resolvedContractId, employerId },
      select: {
        id: true,
        type: true,
        applicationId: true,
        status: true,
        employerId: true,
        employerArchivedAt: true,
        freelanceDetails: { select: { currency: true } },
      },
    });
    if (!lockedContract) throw new ContractNotFoundError();

    await transaction.$queryRaw`
      SELECT "id"
      FROM "Escrow"
      WHERE "id" = ${payment.escrowId}
      FOR UPDATE
    `;
    await assertWebhookClaim(transaction, webhookClaim);
    const locked = await transaction.payment.findUnique({ where: { id: payment.id }, select: { ...paymentSelect, escrowId: true } });
    const conflictingPayment = await transaction.payment.findFirst({
      where: {
        escrowId: payment.escrowId,
        paymentType: 'CONTRACT_FUNDING',
        id: { not: payment.id },
        status: { in: ['PENDING', 'PROCESSING', 'SUCCESSFUL'] },
      },
      select: { id: true, status: true },
    });
    const escrow = await transaction.escrow.findUnique({
      where: { id: payment.escrowId },
      select: { id: true, status: true, currency: true, grossAmount: true, platformFeeAmount: true, seekerNetAmount: true },
    });
    if (!locked || !escrow) throw new ContractPaymentError('Payment escrow is unavailable', 422);
    assertContractFundingPayment(locked, lockedContract, escrow);
    if (locked.status === 'SUCCESSFUL') {
      if (locked.transactionId !== verification.transactionId
        || (escrow.status !== 'FUNDED' && locked.metadata?.manualReviewRequired !== true)) {
        throw new ContractPaymentError('The reconciled payment and escrow state do not match', 409);
      }
      return {
        payment: paymentResponse(locked),
        manualReviewRequired: locked.metadata?.manualReviewRequired === true,
        contract: await getContractForPayment(resolvedContractId, employerId, transaction),
      };
    }

    const projectAmount = new Prisma.Decimal(escrow.grossAmount);
    const platformFeeAmount = new Prisma.Decimal(escrow.platformFeeAmount);
    const isAdditiveFunding = isAdditiveFundingSnapshot({
      agreedAmount: escrow.grossAmount,
      seekerNetAmount: escrow.seekerNetAmount,
    });
    const expectedPaymentAmount = isAdditiveFunding ? projectAmount.plus(platformFeeAmount) : projectAmount;

    const contractCanReceiveFunding = !lockedContract.employerArchivedAt
      && (lockedContract.type === 'CONTRACT_PROJECT'
        ? lockedContract.status === 'PENDING'
        : lockedContract.type === 'FREELANCE_PROJECT' && ['PENDING', 'ACTIVE'].includes(lockedContract.status))
      && !conflictingPayment;
    const escrowCanReceiveFunding = ['UNFUNDED', 'FUNDING'].includes(escrow.status);
    const paymentMatchesEscrow = new Prisma.Decimal(locked.amount).eq(expectedPaymentAmount);

    if (!contractCanReceiveFunding || !escrowCanReceiveFunding || !paymentMatchesEscrow) {
      const manualReviewReason = !contractCanReceiveFunding
        ? conflictingPayment
          ? 'CONFLICTING_CONTRACT_PAYMENT_ATTEMPT'
          : 'CONTRACT_NOT_FUNDABLE'
        : !escrowCanReceiveFunding
          ? 'ESCROW_ALREADY_FUNDED_OR_CLOSED'
          : 'PAYMENT_AMOUNT_MISMATCH';
      const updatedPayment = await transaction.payment.update({
        where: { id: payment.id },
        data: {
          status: 'SUCCESSFUL',
          transactionId: verification.transactionId,
          verifiedAt: new Date(),
          metadata: {
            ...(locked.metadata ?? {}),
            providerStatus: providerPayment.status,
            manualReviewRequired: true,
            manualReviewReason,
            localResolution: null,
            cancellationProviderReconciliationPending: false,
            reconciliationNextRetryAt: null,
            reconciliationLeaseUntil: null,
            reconciliationAutoPaused: false,
            [INITIALIZATION_CLAIM_KEY]: null,
            ...appendContractReconciliationEvent(locked.metadata, {
              event: 'PAYMENT_MANUAL_REVIEW',
              providerStatus: String(providerPayment.status ?? ''),
              reason: manualReviewReason,
            }),
          },
        },
        select: paymentSelect,
      });
      return {
        payment: paymentResponse(updatedPayment),
        manualReviewRequired: true,
        contract: await getContractForPayment(resolvedContractId, employerId, transaction),
      };
    }
    const updatedPayment = await transaction.payment.update({
      where: { id: payment.id },
      data: {
        status: 'SUCCESSFUL',
        transactionId: verification.transactionId,
        verifiedAt: new Date(),
        metadata: {
          ...(locked.metadata ?? {}),
          providerStatus: providerPayment.status,
          manualReviewRequired: false,
          manualReviewReason: null,
          localResolution: null,
          cancellationProviderReconciliationPending: false,
          reconciliationNextRetryAt: null,
          reconciliationLeaseUntil: null,
          reconciliationAutoPaused: false,
          [INITIALIZATION_CLAIM_KEY]: null,
          ...appendContractReconciliationEvent(locked.metadata, {
            event: 'PAYMENT_VERIFIED_SUCCESSFUL',
            providerStatus: String(providerPayment.status ?? ''),
          }),
        },
      },
      select: paymentSelect,
    });
    await transaction.escrow.update({
      where: { id: escrow.id },
      data: { status: 'FUNDED', fundedAmount: projectAmount, fundedAt: new Date() },
    });
    await transaction.financialLedgerEntry.createMany({
      data: [
        {
          entryType: 'EMPLOYER_PAYMENT',
          amount: locked.amount,
          currency: locked.currency,
          idempotencyKey: `escrow:${escrow.id}:employer-payment`,
          description: `Employer payment received for contract ${resolvedContractId}`,
          contractId: resolvedContractId,
          escrowId: escrow.id,
          paymentId: locked.id,
        },
        {
          entryType: 'ESCROW_FUNDED',
          amount: projectAmount,
          currency: locked.currency,
          idempotencyKey: `escrow:${escrow.id}:funded`,
          description: `Project amount held in escrow for contract ${resolvedContractId}`,
          contractId: resolvedContractId,
          escrowId: escrow.id,
          paymentId: locked.id,
        },
        {
          entryType: 'PLATFORM_FEE',
          amount: platformFeeAmount,
          currency: locked.currency,
          idempotencyKey: `escrow:${escrow.id}:platform-fee`,
          description: isAdditiveFunding
            ? `Platform funding charge added to the project amount for contract ${resolvedContractId}`
            : `Legacy platform fee deducted from the project amount for contract ${resolvedContractId}`,
          contractId: resolvedContractId,
          escrowId: escrow.id,
          paymentId: locked.id,
        },
      ],
      skipDuplicates: true,
    });
    const finalizedContract = lockedContract;
    if (finalizedContract?.type === 'CONTRACT_PROJECT') {
      if (finalizedContract.status !== 'PENDING') {
        throw new ContractPaymentError('Contract Job is already finalized');
      }
      await transaction.contract.update({ where: { id: resolvedContractId }, data: { status: 'ACTIVE' } });
      const accepted = await transaction.application.updateMany({
        where: { id: finalizedContract.applicationId, status: 'PAYMENT_PENDING' },
        data: { status: 'ACCEPTED' },
      });
      if (accepted.count !== 1) throw new ContractPaymentError('Contract Job application is not awaiting payment');
    } else if (finalizedContract?.type === 'FREELANCE_PROJECT') {
      if (!['PENDING', 'ACTIVE'].includes(finalizedContract.status)) {
        throw new ContractPaymentError('Freelance project is no longer eligible for funding');
      }
      if (finalizedContract.status === 'PENDING') {
        await transaction.contract.update({ where: { id: resolvedContractId }, data: { status: 'ACTIVE' } });
      }
      await transaction.freelanceContract.update({
        where: { contractId: resolvedContractId },
        data: { workStatus: 'IN_PROGRESS' },
      });
    }
    return {
      payment: paymentResponse(updatedPayment),
      manualReviewRequired: false,
      contract: await getContractForPayment(resolvedContractId, employerId, transaction),
    };
  });

  if (result.manualReviewRequired) {
    await createNotification({
      recipientUserId: result.contract.employerId,
      type: 'ALERT',
      category: 'PAYMENT',
      eventKey: `contract:payment-manual-review:${payment.id}`,
      title: 'Contract payment needs review',
      message: 'The provider confirmed your payment, but the contract escrow was not funded. LeamJobs support will review this payment.',
      link: `/employer/contracts/${resolvedContractId}`,
    }).catch(() => undefined);
  }
  return result;
};

const getContractForPayment = async (contractId, employerId, transaction = prisma) => {
  const contract = await transaction.contract.findFirst({
    where: { id: contractId, employerId },
    select: contractSelect,
  });
  if (!contract) throw new ContractNotFoundError();
  return mapContract(contract);
};

const readEmployerContractPaymentSnapshot = async ({ contractId, employerId, providerReference }, transaction = prisma) => {
  const contract = await transaction.contract.findFirst({
    where: { id: contractId, employerId },
    select: {
      id: true,
      jobId: true,
      employerId: true,
      employerArchivedAt: true,
      type: true,
      status: true,
      freelanceDetails: {
        select: {
          currency: true,
          escrow: {
            select: {
              id: true,
              status: true,
              currency: true,
              fundedAt: true,
              releasedAt: true,
              releasedAmount: true,
              refundedAmount: true,
              payments: {
                where: { paymentType: 'CONTRACT_FUNDING' },
                orderBy: { createdAt: 'desc' },
                select: paymentSelect,
              },
            },
          },
        },
      },
    },
  });
  if (!contract) throw new ContractNotFoundError();
  const escrow = contract.freelanceDetails?.escrow;
  if (!escrow) throw new ContractPaymentError('The contract escrow is unavailable', 422);
  const payment = escrow.payments.find((item) => item.providerReference === providerReference);
  if (!payment) throw new ContractPaymentError('Payment attempt not found', 404);
  assertContractFundingPayment(payment, contract, escrow);
  return { contract, escrow, payment };
};

const contractFundingIsAvailable = ({ contract, escrow }) => (
  !contract.employerArchivedAt
  && (contract.type === 'CONTRACT_PROJECT'
    ? contract.status === 'PENDING'
    : contract.type === 'FREELANCE_PROJECT' && ['PENDING', 'ACTIVE'].includes(contract.status))
  && ['UNFUNDED', 'FUNDING'].includes(escrow.status)
  && !escrow.releasedAt
  && new Prisma.Decimal(escrow.releasedAmount ?? 0).isZero()
  && new Prisma.Decimal(escrow.refundedAmount ?? 0).isZero()
);

const employerPaymentStatusResponse = (snapshot, providerMessage) => {
  const { contract, escrow, payment } = snapshot;
  const paymentDetails = paymentResponse(payment);
  delete paymentDetails.checkoutUrl;
  const safelyResolvedAbandonment = isSafelyResolvedAbandonedPayment(payment);
  const otherAttemptRequiresReview = escrow.payments.some((item) => (
    item.id !== payment.id && item.metadata?.manualReviewRequired === true
  ));
  const otherSuccessfulAttempt = escrow.payments.some((item) => (
    item.id !== payment.id && item.status === 'SUCCESSFUL'
  ));
  const otherUnresolvedAttempt = escrow.payments.some((item) => (
    item.id !== payment.id
    && (
      ['PENDING', 'PROCESSING'].includes(item.status)
      || (item.metadata?.cancellationProviderReconciliationPending === true
        && !isSafelyResolvedAbandonedPayment(item))
      || (item.metadata?.localResolution === 'CHECKOUT_ABANDONED'
        && !isSafelyResolvedAbandonedPayment(item))
    )
  ));
  const otherAttemptBlocksRetry = otherAttemptRequiresReview || otherSuccessfulAttempt || otherUnresolvedAttempt;
  const fundingAvailable = contractFundingIsAvailable(snapshot);
  const unresolvedAbandonedPayment = payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
    && !safelyResolvedAbandonment;
  const cancellationProviderReconciliationPending = payment.metadata?.cancellationProviderReconciliationPending === true
    && !safelyResolvedAbandonment;
  const canRetry = fundingAvailable
    && !otherAttemptBlocksRetry
    && ['FAILED', 'CANCELLED'].includes(payment.status)
    && payment.metadata?.manualReviewRequired !== true
    && (payment.metadata?.localResolution !== 'CHECKOUT_ABANDONED'
      || isSafelyResolvedAbandonedPayment(payment))
    && !cancellationProviderReconciliationPending;
  const canCancel = fundingAvailable
    && ['PENDING', 'PROCESSING'].includes(payment.status)
    && Boolean(payment.metadata?.checkoutUrl)
    && !payment.metadata?.[INITIALIZATION_CLAIM_KEY]
    && payment.metadata?.cancellationProviderReconciliationPending !== true
    && payment.metadata?.localResolution !== 'CHECKOUT_ABANDONED'
    && !payment.transactionId
    && !payment.metadata?.providerTransactionId;
  const message = providerMessage
    ?? (payment.metadata?.manualReviewRequired === true
      ? payment.metadata?.manualReviewReason === 'MULTIPLE_PROVIDER_SUCCESSES'
        ? 'Flutterwave confirmed multiple successful transactions for this reference. Escrow funding is protected against duplicates; an administrator must review the charges and escrow status.'
        : payment.metadata?.manualReviewReason === 'PROVIDER_SUCCESS_DETAILS_MISMATCH'
          ? 'Flutterwave confirmed a successful transaction, but its details do not match the saved funding request. Escrow was not funded. Do not pay again; an administrator must review this payment.'
          : 'The provider confirmed your payment, but the contract escrow was not funded. This payment requires manual review; do not make another payment.'
      : otherAttemptRequiresReview
        ? 'A previous payment requires administrator review. Do not start another payment until that review is complete.'
      : otherSuccessfulAttempt || escrow.status === 'FUNDED'
        ? 'A successful payment already exists for this contract. Do not make another payment.'
      : otherUnresolvedAttempt
        ? 'A previous payment attempt is still active or awaiting provider reconciliation. Do not start another payment yet.'
      : cancellationProviderReconciliationPending
      ? 'Cancellation was requested, but the provider has not confirmed the final transaction state. Check again before trying another payment.'
      : payment.status === 'FAILED'
        && isSafelyResolvedAbandonedPayment(payment)
        ? 'Flutterwave returned a valid empty result after the 5-minute safety grace period. This attempt is resolved as failed; you can safely start a new payment.'
      : payment.status === 'CANCELLED'
        && isSafelyResolvedAbandonedPayment(payment)
        ? 'Flutterwave returned a valid empty result after the 5-minute safety grace period. This attempt is resolved; you can safely start a new payment.'
      : payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
        ? 'The checkout expired and no provider transaction was found. The payment outcome is still unconfirmed; do not retry. Reconciliation will continue, or an administrator can investigate.'
      : payment.metadata?.checkoutSessionExpiredAt
        && ['PENDING', 'PROCESSING'].includes(payment.status)
        ? 'The checkout session has expired, but Flutterwave has not confirmed the final transaction state. This payment remains processing; do not start another payment yet.'
      : payment.status === 'PENDING'
        ? 'The provider has not returned a transaction ID yet. Your payment remains pending; check again shortly.'
        : payment.status === 'PROCESSING'
          ? 'The provider has not confirmed the transaction yet. Your payment remains processing.'
          : payment.status === 'SUCCESSFUL'
            ? escrow.status === 'FUNDED'
              ? 'The provider confirmed this payment and the contract escrow is funded.'
              : 'This payment is recorded as successful, but escrow funding is not confirmed. Do not pay again; contact support.'
            : payment.status === 'FAILED'
              && ['cancelled', 'canceled'].includes(String(payment.metadata?.providerStatus ?? '').toLowerCase())
              ? 'The provider confirmed that this payment attempt was cancelled. You can start a new attempt if the contract is still eligible.'
              : payment.status === 'FAILED'
                ? 'The provider confirmed that this payment failed. You can start a new attempt if the contract is still eligible.'
              : payment.status === 'CANCELLED'
                ? 'This payment attempt was cancelled. You can start a new attempt if the contract is still eligible.'
                : payment.status === 'REFUNDED'
                  ? 'This payment was refunded. A new funding attempt is not available from this result.'
                  : 'The payment status is not available.');
  return {
    payment: paymentDetails,
    contract: {
      id: contract.id,
      jobId: contract.jobId,
      type: contract.type,
      status: contract.status,
      escrowStatus: escrow.status,
    },
    retryEligible: canRetry,
    cancelEligible: canCancel,
    providerConfirmationPending: !isSafelyResolvedAbandonedPayment(payment)
      && (cancellationProviderReconciliationPending
        || unresolvedAbandonedPayment
        || ['PENDING', 'PROCESSING'].includes(payment.status)),
    message,
  };
};

const providerTransactionForPayment = (payment, suppliedTransactionId) => {
  if (payment.provider === 'PAYSTACK') {
    return String(suppliedTransactionId ?? payment.transactionId ?? payment.metadata?.providerTransactionId ?? payment.providerReference);
  }
  const candidate = suppliedTransactionId ?? payment.transactionId ?? payment.metadata?.providerTransactionId;
  return /^\d+$/.test(String(candidate ?? '')) ? String(candidate) : null;
};

const checkoutAbandonmentGraceDeadline = (payment) => {
  const expiresAt = Number.isFinite(Date.parse(payment.metadata?.checkoutExpiresAt))
    ? Date.parse(payment.metadata.checkoutExpiresAt)
    : payment.createdAt instanceof Date
      ? payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS
      : Number.POSITIVE_INFINITY;
  const cancellationAt = Date.parse(payment.metadata?.cancellationRequestedAt);
  return Number.isFinite(cancellationAt)
    ? Math.max(expiresAt, cancellationAt + PAYMENT_RECONCILIATION_GRACE_MS)
    : expiresAt + PAYMENT_RECONCILIATION_GRACE_MS;
};

const isFlutterwaveCheckoutExpired = (payment, now) => (
  payment.provider === 'FLUTTERWAVE'
  && ['PENDING', 'PROCESSING'].includes(payment.status)
  && !providerTransactionForPayment(payment)
  && checkoutAbandonmentGraceDeadline(payment) <= now.getTime()
);

export const recordFlutterwaveContractCancellationRequest = async (paymentId) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "id" = ${paymentId}
    FOR UPDATE
  `;
  const current = await transaction.payment.findUnique({ where: { id: paymentId }, select: paymentSelect });
  if (!current
    || current.provider !== 'FLUTTERWAVE'
    || current.paymentType !== 'CONTRACT_FUNDING') return { recorded: false, newlyRecorded: false };
  if (!['PENDING', 'PROCESSING'].includes(current.status)) {
    return { recorded: true, newlyRecorded: false };
  }
  const existingCancellationAt = Date.parse(current.metadata?.cancellationRequestedAt);
  if (current.status === 'PROCESSING'
    && current.metadata?.cancellationProviderReconciliationPending === true
    && Number.isFinite(existingCancellationAt)) return { recorded: true, newlyRecorded: false };
  const now = new Date().toISOString();
  const updated = await transaction.payment.updateMany({
    where: { id: current.id, status: current.status },
    data: {
      status: 'PROCESSING',
      metadata: {
        ...(current.metadata ?? {}),
        cancellationRequestedAt: Number.isFinite(existingCancellationAt)
          ? current.metadata.cancellationRequestedAt
          : now,
        cancellationProviderReconciliationPending: true,
      },
    },
  });
  return { recorded: updated.count === 1, newlyRecorded: updated.count === 1 };
});

const recordAdditionalFlutterwaveSuccesses = async (paymentId, primaryTransactionId, additionalTransactionIds) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "id" = ${paymentId}
    FOR UPDATE
  `;
  const current = await transaction.payment.findUnique({ where: { id: paymentId }, select: paymentSelect });
  if (!current || current.status !== 'SUCCESSFUL' || current.transactionId !== primaryTransactionId) return current;
  const metadata = {
    ...(current.metadata ?? {}),
    manualReviewRequired: true,
    manualReviewReason: 'MULTIPLE_PROVIDER_SUCCESSES',
    manualReviewReasons: [...new Set([
      ...(Array.isArray(current.metadata?.manualReviewReasons)
        ? current.metadata.manualReviewReasons.filter((reason) => typeof reason === 'string')
        : []),
      ...(typeof current.metadata?.manualReviewReason === 'string'
        && current.metadata.manualReviewReason !== 'MULTIPLE_PROVIDER_SUCCESSES'
        ? [current.metadata.manualReviewReason]
        : []),
    ])],
    additionalProviderTransactionIds: [...new Set([
      ...(Array.isArray(current.metadata?.additionalProviderTransactionIds)
        ? current.metadata.additionalProviderTransactionIds.filter((id) => typeof id === 'string' && /^\d+$/.test(id))
        : []),
      ...additionalTransactionIds.filter((id) => typeof id === 'string' && /^\d+$/.test(id)),
    ])],
  };
  return transaction.payment.update({
    where: { id: paymentId },
    data: { metadata },
    select: paymentSelect,
  });
});

const recordContractPaymentReconciliationAttempt = async (payment, { force = false } = {}) => {
  return prisma.$transaction(async (transaction) => {
    if (typeof payment.metadata?.contractId === 'string') {
      await transaction.$queryRaw`
        SELECT "id"
        FROM "Contract"
        WHERE "id" = ${payment.metadata.contractId}
        FOR UPDATE
      `;
    }
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Payment"
      WHERE "id" = ${payment.id}
      FOR UPDATE
    `;
    const current = await transaction.payment.findUnique({
      where: { id: payment.id },
      select: { status: true, metadata: true },
    });
    if (!current
      || current.status !== payment.status
      || (!['PENDING', 'PROCESSING'].includes(current.status)
        && !isAbandonedTerminalPayment(current))) return false;
    const now = new Date();
    const leaseUntil = Date.parse(current.metadata?.reconciliationLeaseUntil);
    const nextRetryAt = contractPaymentNextRetryAt(current.metadata, now.getTime());
    if (current.metadata?.reconciliationAutoPaused === true
      || (Number.isFinite(leaseUntil) && leaseUntil > now.getTime())
      || (!force && Number.isFinite(nextRetryAt) && nextRetryAt > now.getTime())) return false;
    const attemptCount = Number.isSafeInteger(current.metadata?.reconciliationAttemptCount)
      ? current.metadata.reconciliationAttemptCount + 1
      : 1;
    const metadata = {
      ...(current.metadata ?? {}),
      ...(isUnresolvedAbandonedTerminalPayment(current)
        ? {
          providerLookupResult: null,
          reconciliationSearchCompleteAt: null,
          abandonmentGraceElapsedAt: null,
        }
        : {}),
      reconciliationAttemptCount: attemptCount,
      reconciliationLastAttemptAt: now.toISOString(),
      reconciliationLastCheckedAt: now.toISOString(),
      reconciliationLeaseUntil: new Date(now.getTime() + PAYMENT_RECONCILIATION_LEASE_MS).toISOString(),
      reconciliationNextRetryAt: new Date(now.getTime() + reconciliationRetryDelay(attemptCount)).toISOString(),
      reconciliationLastError: null,
      ...appendContractReconciliationEvent(current.metadata, { event: 'PROVIDER_LOOKUP_STARTED' }),
    };
    const updated = await transaction.payment.updateMany({
      where: { id: payment.id, status: current.status },
      data: {
        ...(isUnresolvedAbandonedTerminalPayment(current) ? { status: 'PROCESSING' } : {}),
        metadata,
      },
    });
    return updated.count === 1
      ? { status: isUnresolvedAbandonedTerminalPayment(current) ? 'PROCESSING' : current.status, metadata }
      : null;
  });
};

const recordContractPaymentReconciliationError = async (
  payment,
  error,
  operation = 'CONTRACT_PAYMENT_RECONCILIATION',
) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "id" = ${payment.id}
    FOR UPDATE
  `;
  const current = await transaction.payment.findUnique({
    where: { id: payment.id },
    select: { status: true, metadata: true },
  });
  if (!current
    || (!['PENDING', 'PROCESSING'].includes(current.status)
      && !isAbandonedTerminalPayment({ ...payment, ...current }))) return;
  const now = new Date();
  const attempts = Number.isSafeInteger(current.metadata?.reconciliationAttemptCount)
    ? current.metadata.reconciliationAttemptCount
    : 1;
  const retryClass = classifyContractReconciliationError(error);
  const paused = retryClass === 'DETERMINISTIC';
  const safeError = createSafeReconciliationError(error, now, {
    retryClass,
    operation,
  });
  await transaction.payment.updateMany({
    where: { id: payment.id, status: current.status },
    data: {
      metadata: {
        ...(current.metadata ?? {}),
        reconciliationLastCheckedAt: now.toISOString(),
        reconciliationLeaseUntil: null,
        reconciliationAutoPaused: paused,
        reconciliationNextRetryAt: paused
          ? null
          : new Date(now.getTime() + reconciliationRetryDelay(attempts, error?.retryAfterMs)).toISOString(),
        reconciliationLastError: safeError,
        ...(attempts >= PAYMENT_RECONCILIATION_ESCALATION_ATTEMPTS || paused
          ? { reconciliationEscalatedAt: current.metadata?.reconciliationEscalatedAt ?? now.toISOString() }
          : {}),
        ...appendContractReconciliationEvent(current.metadata, {
          event: 'PROVIDER_ERROR',
          at: now.toISOString(),
          httpStatus: safeError.httpStatus,
          providerMessage: safeError.providerMessage,
          reason: retryClass.toLowerCase(),
        }),
      },
    },
  });
});

const reconcileFlutterwavePaymentByReference = async ({
  contractId,
  employerId,
  providerReference,
  payment,
  now,
  forceReconciliation = false,
}) => {
  const canReconcile = ['PENDING', 'PROCESSING'].includes(payment.status)
    || isAbandonedTerminalPayment(payment);
  const claim = canReconcile
    ? await recordContractPaymentReconciliationAttempt(payment, { force: forceReconciliation })
    : null;
  if (!claim) return { payment: paymentResponse(payment), pending: true };
  const reconciliationClaimed = true;
  payment = { ...payment, status: claim.status, metadata: claim.metadata };

  let transactions = [];
  let searchComplete = true;
  let searchCursor = null;
  try {
    let byReference;
    try {
      byReference = await getFlutterwaveTransactionByReference(providerReference);
    } catch (error) {
      const endpointUnavailable = error?.referenceEndpointUnavailable === true
        || error?.transactionNotFound === true;
      if (!endpointUnavailable) throw error;
    }

    if (byReference) {
      if (!Array.isArray(byReference.transactions)) {
        throw new ContractPaymentError('Flutterwave returned an incomplete reference lookup response', 503);
      }
      transactions = byReference.transactions;
    } else {
      const startedAt = Date.parse(payment.metadata?.checkoutInitializationStartedAt);
      const fromDate = Number.isFinite(startedAt) ? new Date(startedAt) : payment.createdAt;
      const windows = buildFlutterwaveDateWindows(fromDate, now, {
        cursor: typeof payment.metadata?.reconciliationWindowCursor === 'string'
          ? payment.metadata.reconciliationWindowCursor
          : undefined,
        maxWindows: 4,
      });
      searchComplete = windows.complete;
      searchCursor = windows.nextCursor;
      for (const { from, to } of windows.windows) {
        let page = 1;
        let totalPages = 1;
        do {
          const result = await getFlutterwaveTransactionsByReference({
            txRef: providerReference,
            from,
            to,
            page,
          });
          if (!Array.isArray(result.transactions)
            || !Number.isInteger(result.totalPages)
            || result.totalPages < 0
            || (result.transactions.length > 0 && result.totalPages === 0)
            || result.totalPages > MAX_FLUTTERWAVE_TRANSACTION_PAGES) {
            throw new ContractPaymentError('Flutterwave returned an incomplete transaction list', 503);
          }
          transactions.push(...result.transactions);
          totalPages = result.totalPages;
          page += 1;
        } while (page <= totalPages);
      }
    }
  } catch (error) {
    await recordContractPaymentReconciliationError(payment, error, 'CONTRACT_REFERENCE_LOOKUP');
    throw error;
  }

  const matched = transactions.filter((item) => (
    String(item?.tx_ref ?? item?.reference ?? '') === providerReference
  ));
  if (transactions.length && !matched.length) {
    const error = new ContractPaymentError('Provider transaction references do not match this payment', 503);
    await recordContractPaymentReconciliationError(payment, error, 'CONTRACT_REFERENCE_LOOKUP');
    throw error;
  }
  const rawIds = matched.map((item) => String(item?.id ?? item?.transaction_id ?? ''));
  if (rawIds.some((id) => !/^\d{1,32}$/.test(id))) {
    const error = new ContractPaymentError('Flutterwave returned an incomplete transaction record', 503);
    await recordContractPaymentReconciliationError(payment, error, 'CONTRACT_REFERENCE_LOOKUP');
    throw error;
  }
  const transactionIds = [...new Set(rawIds)];
  const lookupAt = new Date();
  const latest = await prisma.payment.findUnique({
    where: { id: payment.id },
    select: { status: true, metadata: true },
  });
  if (!latest
    || (!['PENDING', 'PROCESSING'].includes(latest.status)
      && !isAbandonedTerminalPayment({ ...payment, ...latest }))) {
    return { payment: paymentResponse(payment), pending: ['PENDING', 'PROCESSING'].includes(latest?.status ?? '') };
  }
  const latestPayment = { ...payment, ...latest };
  const graceDeadline = checkoutAbandonmentGraceDeadline(latestPayment);
  const graceDeadlineAt = Number.isFinite(graceDeadline) ? new Date(graceDeadline) : null;
  const graceElapsed = isFlutterwaveCheckoutExpired(latestPayment, now);
  const retryAt = !transactionIds.length && searchComplete && !graceElapsed && graceDeadlineAt
    ? graceDeadlineAt
    : new Date(lookupAt.getTime() + reconciliationRetryDelay(
      Number(latest.metadata?.reconciliationAttemptCount) || 1,
      0,
      true,
    ));
  const lookupMetadata = {
    ...(latest.metadata ?? {}),
    reconciliationLastCheckedAt: lookupAt.toISOString(),
    reconciliationLastSuccessfulLookupAt: lookupAt.toISOString(),
    reconciliationLeaseUntil: null,
    reconciliationNextRetryAt: searchComplete
      ? retryAt.toISOString()
      : new Date(lookupAt.getTime() + PAYMENT_RECONCILIATION_BASE_DELAY_MS).toISOString(),
    ...(searchCursor ? { reconciliationWindowCursor: searchCursor } : {}),
    ...(searchComplete ? { reconciliationSearchCompleteAt: lookupAt.toISOString() } : { reconciliationSearchCompleteAt: null }),
    ...(transactionIds.length
      ? { providerLookupResult: 'MATCHED' }
      : searchComplete
        ? { providerLookupResult: 'EMPTY' }
        : {}),
    ...appendContractReconciliationEvent(latest.metadata, {
      event: transactionIds.length
        ? 'PROVIDER_TRANSACTION_FOUND'
        : searchComplete ? 'PROVIDER_LOOKUP_EMPTY' : 'PROVIDER_LOOKUP_INCOMPLETE',
      at: lookupAt.toISOString(),
      reason: transactionIds.length ? undefined : searchComplete ? 'valid_empty_provider_result' : 'historical_search_incomplete',
    }),
  };
  await prisma.payment.updateMany({
    where: { id: payment.id, status: latest.status },
    data: { metadata: lookupMetadata },
  });

  if (!transactionIds.length) {
    if (!searchComplete) {
      return { payment: paymentResponse({ ...payment, status: latest.status, metadata: lookupMetadata }), pending: true };
    }
    if (!isFlutterwaveCheckoutExpired({ ...payment, status: latest.status, metadata: lookupMetadata }, now)) {
      return {
        payment: paymentResponse({ ...payment, status: latest.status, metadata: lookupMetadata }),
        pending: ['PENDING', 'PROCESSING'].includes(latest.status),
      };
    }
    const resolutionAt = new Date();
    const graceElapsedAt = checkoutAbandonmentGraceDeadline({ ...payment, metadata: lookupMetadata });
    const checkoutExpiresAt = Number.isFinite(Date.parse(lookupMetadata.checkoutExpiresAt))
      ? Date.parse(lookupMetadata.checkoutExpiresAt)
      : payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS;
    const checkoutSessionExpiredAt = checkoutExpiresAt <= resolutionAt.getTime()
      ? payment.metadata?.checkoutSessionExpiredAt ?? new Date(checkoutExpiresAt).toISOString()
      : payment.metadata?.checkoutSessionExpiredAt;
    const abandonedPayment = await transitionPaymentStatus(payment, 'FAILED', {
      ...lookupMetadata,
      localResolution: 'CHECKOUT_ABANDONED',
      localResolutionAt: resolutionAt.toISOString(),
      localResolutionReason: 'checkout_expired_no_provider_transaction',
      providerLookupResult: 'EMPTY',
      abandonmentGraceElapsedAt: new Date(graceElapsedAt).toISOString(),
      cancellationProviderReconciliationPending: false,
      ...(checkoutSessionExpiredAt ? { checkoutSessionExpiredAt } : {}),
      reconciliationNextRetryAt: null,
      reconciliationAutoPaused: false,
      [INITIALIZATION_CLAIM_KEY]: null,
      ...appendContractReconciliationEvent(lookupMetadata, {
        event: 'PAYMENT_RESOLVED_FAILED',
        at: resolutionAt.toISOString(),
        reason: 'checkout_expired_no_provider_transaction',
      }),
    });
    await createNotification({
      recipientUserId: employerId,
      type: 'ALERT',
      category: 'PAYMENT',
      eventKey: `contract:payment-abandoned:${payment.id}`,
      title: 'Contract payment attempt expired',
      message: 'Flutterwave returned no transaction for this checkout after the confirmation grace period. You can safely start a new funding attempt.',
      link: `/employer/contracts/${contractId}`,
    }).catch(() => undefined);
    return { payment: paymentResponse(abandonedPayment), failed: true, locallyAbandoned: false };
  }

  const verifiedTransactions = [];
  for (const transactionId of transactionIds) {
    let providerPayment;
    try {
      providerPayment = await verifyFlutterwaveTransaction(transactionId);
    } catch (error) {
      await recordContractPaymentReconciliationError(payment, error, 'CONTRACT_TRANSACTION_VERIFY');
      throw error;
    }
    let verification;
    try {
      verification = validateProviderPayment(providerPayment, payment, transactionId);
    } catch (error) {
      if (!error.verificationMismatch) throw error;
      verification = {
        status: 'SUCCESSFUL',
        transactionId: String(providerPayment?.id ?? transactionId),
        verificationMismatch: error.verificationMismatch,
      };
    }
    verifiedTransactions.push({ transactionId, providerPayment, verification });
  }
  const successfulTransactions = verifiedTransactions.filter(({ verification }) => verification.status === 'SUCCESSFUL');
  const selected = successfulTransactions[0]
    ?? verifiedTransactions.find(({ verification }) => verification.status === 'PROCESSING')
    ?? verifiedTransactions[verifiedTransactions.length - 1];
  const result = await verifyContractPayment({
    contractId,
    employerId,
    providerReference,
    transactionId: selected.transactionId,
    reconciliationClaimed,
  });

  if (successfulTransactions.length > 1 && result.payment.status === 'SUCCESSFUL') {
    const additionalTransactionIds = successfulTransactions
      .map(({ transactionId }) => transactionId)
      .filter((transactionId) => transactionId !== result.payment.transactionId);
    const paymentWithReview = await recordAdditionalFlutterwaveSuccesses(
      payment.id,
      result.payment.transactionId,
      additionalTransactionIds,
    );
    if (!paymentWithReview) throw new ContractPaymentError('Payment changed while recording additional provider transactions', 409);
    return {
      ...result,
      manualReviewRequired: true,
      payment: paymentResponse(paymentWithReview),
    };
  }

  return result;
};

export const reconcileFlutterwaveContractReturn = async ({ providerReference, transactionId, forceReconciliation = false }) => {
  const { contract, payment } = await findPaymentForVerification({ providerReference });
  if (payment.provider !== 'FLUTTERWAVE' || payment.paymentType !== 'CONTRACT_FUNDING') {
    throw new ContractNotFoundError();
  }
  if (typeof transactionId === 'string' && /^\d+$/.test(transactionId)) {
    return verifyContractPayment({
      contractId: contract.id,
      employerId: payment.userId,
      providerReference,
      transactionId,
      expectedProvider: 'FLUTTERWAVE',
      forceReconciliation,
    });
  }
  return reconcileFlutterwavePaymentByReference({
    contractId: contract.id,
    employerId: payment.userId,
    providerReference,
    payment,
    now: new Date(),
    forceReconciliation,
  });
};

export const getEmployerContractPaymentStatus = async ({
  contractId,
  employerId,
  providerReference,
  transactionId,
  forceReconciliation = false,
}) => {
  if (typeof providerReference !== 'string' || !providerReference.trim()) {
    throw new ContractPaymentError('Payment reference is required', 400);
  }
  let snapshot = await readEmployerContractPaymentSnapshot({ contractId, employerId, providerReference });
  const providerTransactionId = providerTransactionForPayment(snapshot.payment, transactionId);
  const shouldVerify = ['PENDING', 'PROCESSING'].includes(snapshot.payment.status)
    && Boolean(providerTransactionId);
  const shouldLookupByReference = isFlutterwaveCheckoutExpired(snapshot.payment, new Date())
    || (snapshot.payment.provider === 'FLUTTERWAVE'
      && snapshot.payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
      && !isSafelyResolvedAbandonedPayment(snapshot.payment)
      && !providerTransactionId)
    || (snapshot.payment.status === 'PROCESSING'
      && snapshot.payment.metadata?.cancellationProviderReconciliationPending === true
      && !providerTransactionId);
  let providerMessage;

  if (shouldVerify || shouldLookupByReference) {
    try {
      const verified = shouldVerify
        ? await verifyContractPayment({
          contractId,
          employerId,
          providerReference,
          transactionId: providerTransactionId,
          forceReconciliation,
        })
        : await reconcileFlutterwavePaymentByReference({
          contractId,
          employerId,
          providerReference,
          payment: snapshot.payment,
          now: new Date(),
          forceReconciliation,
        });
      if (snapshot.payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
        || verified.locallyAbandoned
        || verified.payment?.locallyAbandoned) {
        providerMessage = 'The checkout expired and no provider transaction was found. The payment outcome is still unconfirmed; do not retry. Reconciliation will continue, or an administrator can investigate.';
      } else if (verified.pending) {
        providerMessage = 'The provider has not confirmed the transaction yet. Your payment remains processing.';
      }
    } catch (error) {
      if (error.reconciliationComplete) {
        providerMessage = undefined;
      } else if (error.status === 422) {
        providerMessage = 'The provider could not confirm these transaction details. Your payment remains under review; do not start another attempt yet.';
      } else if (error.outcomeUnknown || error.status >= 500) {
        providerMessage = 'We could not reach the provider to confirm this payment. Its status has not been changed; try checking again shortly.';
      } else {
        throw error;
      }
    }
    snapshot = await readEmployerContractPaymentSnapshot({ contractId, employerId, providerReference });
  }

  return employerPaymentStatusResponse(snapshot, providerMessage);
};

export const cancelEmployerContractPayment = async ({
  contractId,
  employerId,
  providerReference,
  transactionId,
}) => {
  if (typeof providerReference !== 'string' || !providerReference.trim()) {
    throw new ContractPaymentError('Payment reference is required', 400);
  }
  const initialSnapshot = await readEmployerContractPaymentSnapshot({ contractId, employerId, providerReference });
  const providerTransactionId = providerTransactionForPayment(initialSnapshot.payment, transactionId);

  if (initialSnapshot.payment.provider === 'FLUTTERWAVE'
    && ['PENDING', 'PROCESSING'].includes(initialSnapshot.payment.status)) {
    const cancellation = await recordFlutterwaveContractCancellationRequest(initialSnapshot.payment.id);
    if (!cancellation.recorded) {
      const currentSnapshot = await readEmployerContractPaymentSnapshot({ contractId, employerId, providerReference });
      return employerPaymentStatusResponse(currentSnapshot);
    }
    return getEmployerContractPaymentStatus({
      contractId,
      employerId,
      providerReference,
      ...(providerTransactionId ? { transactionId: providerTransactionId } : {}),
      forceReconciliation: cancellation.newlyRecorded,
    });
  }
  if (initialSnapshot.payment.status !== 'PENDING') {
    return employerPaymentStatusResponse(initialSnapshot);
  }

  if (initialSnapshot.payment.provider === 'PAYSTACK' || providerTransactionId) {
    try {
      await verifyContractPayment({
        contractId,
        employerId,
        providerReference,
        transactionId: providerTransactionId,
      });
    } catch (error) {
      if (!error.reconciliationComplete && error.status !== 422) throw error;
    }
    const reconciledSnapshot = await readEmployerContractPaymentSnapshot({ contractId, employerId, providerReference });
    return employerPaymentStatusResponse(
      reconciledSnapshot,
      reconciledSnapshot.payment.status === 'PROCESSING'
        ? 'The provider is still processing this transaction, so the attempt cannot be cancelled yet.'
        : undefined,
    );
  }

  const cancelledSnapshot = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Contract"
      WHERE "id" = ${contractId}
      FOR UPDATE
    `;
    const lockedSnapshot = await readEmployerContractPaymentSnapshot(
      { contractId, employerId, providerReference },
      transaction,
    );
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Escrow"
      WHERE "id" = ${lockedSnapshot.escrow.id}
      FOR UPDATE
    `;
    const currentSnapshot = await readEmployerContractPaymentSnapshot(
      { contractId, employerId, providerReference },
      transaction,
    );
    if (!contractFundingIsAvailable(currentSnapshot)) {
      return currentSnapshot;
    }
    if (currentSnapshot.payment.status !== 'PENDING'
      || !currentSnapshot.payment.metadata?.checkoutUrl
      || currentSnapshot.payment.metadata?.[INITIALIZATION_CLAIM_KEY]
      || currentSnapshot.payment.transactionId
      || currentSnapshot.payment.metadata?.providerTransactionId) {
      return currentSnapshot;
    }

    const updated = await transaction.payment.updateMany({
      where: {
        id: currentSnapshot.payment.id,
        userId: employerId,
        escrowId: currentSnapshot.escrow.id,
        providerReference,
        paymentType: 'CONTRACT_FUNDING',
        status: 'PENDING',
      },
      data: {
        status: 'PROCESSING',
        metadata: {
          ...(currentSnapshot.payment.metadata ?? {}),
          cancellationRequestedAt: new Date().toISOString(),
          cancellationProviderReconciliationPending: true,
        },
      },
    });
    if (updated.count !== 1) {
      return readEmployerContractPaymentSnapshot({ contractId, employerId, providerReference }, transaction);
    }
    return readEmployerContractPaymentSnapshot({ contractId, employerId, providerReference }, transaction);
  });

  if (cancelledSnapshot.payment.status === 'PROCESSING'
    && cancelledSnapshot.payment.metadata?.cancellationProviderReconciliationPending === true) {
    return getEmployerContractPaymentStatus({
      contractId,
      employerId,
      providerReference,
    });
  }
  return employerPaymentStatusResponse(cancelledSnapshot);
};

const webhookEventWhere = (eventId, provider = 'FLUTTERWAVE') => ({
  provider_providerEventId: { provider, providerEventId: String(eventId) },
});

const webhookLeaseCutoff = (now) => new Date(now.getTime() - WEBHOOK_LEASE_MS);

const retryableWebhookError = (error) => (
  !error?.status
  || error.status >= 500
  || error.status === 408
  || error.status === 429
  || error.status === 404
);

const claimContractWebhookEvent = async (eventId, provider = 'FLUTTERWAVE', now = new Date()) => {
  const token = crypto.randomUUID();
  return prisma.$transaction(async (transaction) => {
    const where = webhookEventWhere(eventId, provider);
    const event = await transaction.providerWebhookEvent.findUnique({ where });
    if (!event || event.processedAt) return { state: 'processed' };
    if (!event.paymentReference || !event.transactionId) return { state: 'unrecoverable' };
    if (event.attempts >= MAX_WEBHOOK_ATTEMPTS) return { state: 'exhausted' };
    if (event.processingStartedAt && event.processingStartedAt > webhookLeaseCutoff(now)) return { state: 'busy' };
    const leaseExpired = event.processingStartedAt && event.processingStartedAt <= webhookLeaseCutoff(now);
    if (!leaseExpired && !event.processingStartedAt && !event.nextAttemptAt) return { state: 'rejected' };
    if (!leaseExpired && (!event.nextAttemptAt || event.nextAttemptAt > now)) return { state: 'not-due' };

    const claimed = await transaction.providerWebhookEvent.updateMany({
      where: {
        ...where,
        processedAt: null,
        attempts: { lt: MAX_WEBHOOK_ATTEMPTS },
        OR: [
          { processingStartedAt: null, nextAttemptAt: { lte: now } },
          { processingStartedAt: { lt: webhookLeaseCutoff(now) } },
        ],
      },
      data: {
        attempts: { increment: 1 },
        processingStartedAt: now,
        claimToken: token,
        nextAttemptAt: null,
      },
    });
    if (claimed.count !== 1) return { state: 'busy' };
    const claimedEvent = await transaction.providerWebhookEvent.findUnique({ where });
    return { state: 'claimed', event: claimedEvent, token };
  });
};

const releaseContractWebhookClaim = async ({ eventId, provider = 'FLUTTERWAVE', token, attempts, error, now = new Date() }) => {
  const shouldRetry = retryableWebhookError(error) && attempts < MAX_WEBHOOK_ATTEMPTS;
  const retryDelay = WEBHOOK_RETRY_DELAYS_MS[Math.min(attempts - 1, WEBHOOK_RETRY_DELAYS_MS.length - 1)];
  await prisma.providerWebhookEvent.updateMany({
    where: { ...webhookEventWhere(eventId, provider), claimToken: token, processedAt: null },
    data: {
      processingStartedAt: null,
      claimToken: null,
      nextAttemptAt: shouldRetry ? new Date(now.getTime() + retryDelay) : null,
      lastError: error?.status ? `HTTP_${error.status}` : 'RECONCILIATION_ERROR',
    },
  });
  return shouldRetry;
};

const markContractWebhookProcessed = async ({ eventId, provider = 'FLUTTERWAVE', token }) => {
  const updated = await prisma.providerWebhookEvent.updateMany({
    where: { ...webhookEventWhere(eventId, provider), claimToken: token, processedAt: null },
    data: {
      processedAt: new Date(),
      processingStartedAt: null,
      claimToken: null,
      nextAttemptAt: null,
      lastError: null,
    },
  });
  if (updated.count !== 1) throw new ContractPaymentError('Webhook recovery claim expired; retry reconciliation', 503);
};

const processContractWebhookEvent = async (eventId, provider = 'FLUTTERWAVE', now = new Date()) => {
  const claim = await claimContractWebhookEvent(eventId, provider, now);
  if (claim.state === 'processed') return { duplicate: true };
  if (claim.state === 'busy') return { duplicate: true, processing: true };
  if (claim.state === 'not-due') throw new ContractPaymentError('Webhook reconciliation is scheduled for retry', 503);
  if (claim.state === 'exhausted' || claim.state === 'unrecoverable' || claim.state === 'rejected') {
    throw new ContractPaymentError('Webhook reconciliation requires manual review', 409);
  }

  try {
    const result = await verifyContractPayment({
      contractId: claim.event.contractId ?? undefined,
      providerReference: claim.event.paymentReference,
      transactionId: claim.event.transactionId,
      webhookClaim: { id: claim.event.id, token: claim.token },
      expectedProvider: provider,
    });
    if (result.pending) throw new ContractPaymentError(`${provider} payment reconciliation is still pending`, 503);
    await markContractWebhookProcessed({ eventId, provider, token: claim.token });
    return { duplicate: false, result };
  } catch (error) {
    if (error.reconciliationComplete) {
      await markContractWebhookProcessed({ eventId, provider, token: claim.token });
      throw error;
    }
    const retryScheduled = await releaseContractWebhookClaim({
      eventId,
      provider,
      token: claim.token,
      attempts: claim.event.attempts,
      error,
      now,
    });
    if (retryScheduled) {
      const retryError = new ContractPaymentError(`${provider} payment reconciliation is incomplete; retry scheduled`, 503);
      throw retryError;
    }
    throw error;
  }
};

export const handleFlutterwaveWebhook = async ({ payload }) => {
  const eventId = payload?.id ?? payload?.data?.id;
  const paymentReference = payload?.data?.tx_ref || payload?.data?.reference;
  const transactionId = payload?.data?.id ?? payload?.data?.transaction_id;
  const contractId = payload?.data?.meta?.contractId;
  if (!eventId || !paymentReference || !transactionId || !/^\d+$/.test(String(transactionId))) {
    throw new ContractPaymentError('Incomplete Flutterwave webhook payload', 400);
  }
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const eventWhere = webhookEventWhere(eventId);
  try {
    await prisma.providerWebhookEvent.create({
      data: {
        provider: 'FLUTTERWAVE',
        providerEventId: String(eventId),
        eventType: payload.event || null,
        payloadHash,
        contractId: contractId ? String(contractId) : null,
        paymentReference: String(paymentReference),
        transactionId: String(transactionId),
        attempts: 0,
        nextAttemptAt: new Date(),
      },
    });
  } catch (error) {
    if (error?.code !== 'P2002') throw error;
    const existingEvent = await prisma.providerWebhookEvent.findUnique({ where: eventWhere });
    if (!existingEvent) throw error;
    if (existingEvent.payloadHash !== payloadHash) {
      throw new ContractPaymentError('Flutterwave reused a webhook event identifier with different content', 409);
    }
    if (existingEvent.processedAt) return { duplicate: true };
    if (existingEvent.paymentReference && existingEvent.paymentReference !== String(paymentReference)) {
      throw new ContractPaymentError('Flutterwave event payment reference does not match its stored event', 409);
    }
    if (existingEvent.transactionId && existingEvent.transactionId !== String(transactionId)) {
      throw new ContractPaymentError('Flutterwave event transaction ID does not match its stored event', 409);
    }
    if (existingEvent.contractId && contractId && existingEvent.contractId !== String(contractId)) {
      throw new ContractPaymentError('Flutterwave event contract does not match its stored event', 409);
    }
    if (!existingEvent.paymentReference || !existingEvent.transactionId || (!existingEvent.contractId && contractId)) {
      await prisma.providerWebhookEvent.update({
        where: eventWhere,
        data: {
          ...(contractId ? { contractId: String(contractId) } : {}),
          paymentReference: String(paymentReference),
          transactionId: String(transactionId),
          nextAttemptAt: new Date(),
        },
      });
    }
  }
  return processContractWebhookEvent(eventId, 'FLUTTERWAVE');
};

export const handlePaystackContractWebhook = async ({ payload }) => {
  if (payload?.event !== 'charge.success') return { ignored: true };
  const paymentReference = payload?.data?.reference;
  const transactionId = payload?.data?.id;
  if (!paymentReference || transactionId === undefined || !/^\d+$/.test(String(transactionId))) {
    throw new ContractPaymentError('Incomplete Paystack contract-funding webhook payload', 400);
  }
  const eventId = `charge.success:${String(transactionId)}`;
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const eventWhere = webhookEventWhere(eventId, 'PAYSTACK');
  try {
    await prisma.providerWebhookEvent.create({
      data: {
        provider: 'PAYSTACK',
        providerEventId: eventId,
        eventType: payload.event,
        payloadHash,
        paymentReference: String(paymentReference),
        transactionId: String(transactionId),
        attempts: 0,
        nextAttemptAt: new Date(),
      },
    });
  } catch (error) {
    if (error?.code !== 'P2002') throw error;
    const existingEvent = await prisma.providerWebhookEvent.findUnique({ where: eventWhere });
    if (!existingEvent) throw error;
    if (existingEvent.payloadHash !== payloadHash) {
      throw new ContractPaymentError('Paystack reused a webhook event identifier with different content', 409);
    }
    if (existingEvent.processedAt) return { duplicate: true };
    if (existingEvent.paymentReference && existingEvent.paymentReference !== String(paymentReference)) {
      throw new ContractPaymentError('Paystack event payment reference does not match its stored event', 409);
    }
    if (existingEvent.transactionId && existingEvent.transactionId !== String(transactionId)) {
      throw new ContractPaymentError('Paystack event transaction ID does not match its stored event', 409);
    }
  }
  return processContractWebhookEvent(eventId, 'PAYSTACK');
};

export const getPaystackContractReturnUrl = async (reference) => {
  if (typeof reference !== 'string' || !reference.trim()) {
    throw new ContractPaymentError('Paystack payment reference is required', 400);
  }
  const payment = await prisma.payment.findUnique({
    where: { providerReference: reference },
    select: {
      provider: true,
      paymentType: true,
      metadata: true,
      escrow: {
        select: {
          freelanceContract: { select: { contract: { select: { id: true } } } },
        },
      },
    },
  });
  const contract = payment?.escrow?.freelanceContract?.contract;
  if (!payment || payment.provider !== 'PAYSTACK' || payment.paymentType !== 'CONTRACT_FUNDING' || !contract) {
    throw new ContractNotFoundError();
  }
  const contractId = contract.id;
  const configuredPath = payment.metadata?.returnPath;
  const employerPath = `/employer/contracts/${encodeURIComponent(contractId)}`;
  const adminPath = `/admin/contracts/${encodeURIComponent(contractId)}`;
  const employerResultPath = `/employer/contracts/payment-result?contractId=${encodeURIComponent(contractId)}&providerReference=${encodeURIComponent(reference)}`;
  const adminResultPath = `/admin/contracts/payment-result?contractId=${encodeURIComponent(contractId)}&providerReference=${encodeURIComponent(reference)}`;
  const returnPath = typeof configuredPath === 'string' && [employerPath, adminPath, employerResultPath, adminResultPath].includes(configuredPath)
    ? configuredPath
    : employerPath;
  const frontendBaseUrl = env.FRONTEND_URL || env.FRONTEND_URL_PROD;
  if (!frontendBaseUrl) throw new ContractPaymentError('Frontend return URL is not configured', 503);
  const frontendUrl = new URL(returnPath, `${frontendBaseUrl.replace(/\/$/, '')}/`);
  frontendUrl.searchParams.set('transaction_id', reference);
  frontendUrl.searchParams.set('tx_ref', reference);
  return frontendUrl.toString();
};

export const processPendingContractPaymentReconciliation = async ({ batchSize = 50, now = new Date() } = {}) => {
  const limit = Number.isInteger(batchSize) ? Math.min(Math.max(batchSize, 1), 100) : 50;
  const staleBefore = new Date(now.getTime() - 30 * 1000);
  const expiredCheckoutBefore = new Date(now.getTime() - FLUTTERWAVE_CHECKOUT_SESSION_MS - PAYMENT_RECONCILIATION_GRACE_MS);
  const queriedPayments = await prisma.$queryRaw`
    SELECT "id", "provider", "providerReference", "transactionId", "metadata",
      "amount", "currency", "status", "paymentType", "escrowId", "createdAt", "verifiedAt",
      "userId" AS "employerId", "metadata"->>'contractId' AS "contractId"
    FROM "Payment"
    WHERE "paymentType" = 'CONTRACT_FUNDING'
      AND "provider" IN ('FLUTTERWAVE', 'PAYSTACK')
      AND "updatedAt" <= ${staleBefore}
      AND (
        (
          "status" IN ('PENDING', 'PROCESSING')
          AND (
            COALESCE("transactionId", '') ~ '^[0-9]+$'
            OR COALESCE("metadata"->>'providerTransactionId', '') ~ '^[0-9]+$'
            OR ("provider" = 'FLUTTERWAVE' AND (
              "createdAt" <= ${expiredCheckoutBefore}
              OR "metadata"->>'cancellationProviderReconciliationPending' = 'true'
              OR "metadata"->>'localResolution' = 'CHECKOUT_ABANDONED'
            ))
          )
        )
        OR (
          "provider" = 'FLUTTERWAVE'
          AND "status" IN ('FAILED', 'CANCELLED')
          AND "metadata"->>'localResolution' = 'CHECKOUT_ABANDONED'
          AND (
            "metadata"->>'providerLookupResult' IS DISTINCT FROM 'EMPTY'
            OR "metadata"->>'reconciliationSearchCompleteAt' IS NULL
            OR "metadata"->>'abandonmentGraceElapsedAt' IS NULL
            OR COALESCE("metadata"->>'reconciliationSearchCompleteAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
            OR COALESCE("metadata"->>'abandonmentGraceElapsedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
            OR "metadata"->>'abandonmentGraceElapsedAt' > ${now.toISOString()}
          )
        )
      )
    ORDER BY "updatedAt" ASC, "id" ASC
    LIMIT ${limit * 10}
  `;
  const payments = queriedPayments.filter((payment) => {
    const leaseUntil = Date.parse(payment.metadata?.reconciliationLeaseUntil);
    const nextRetryAt = contractPaymentNextRetryAt(payment.metadata, now.getTime());
    return payment.metadata?.reconciliationAutoPaused !== true
      && (!Number.isFinite(leaseUntil) || leaseUntil <= now.getTime())
      && (!Number.isFinite(nextRetryAt) || nextRetryAt <= now.getTime());
  }).slice(0, limit);
  let reconciled = 0;
  let pending = 0;
  let failed = 0;

  for (const payment of payments) {
    const transactionId = providerTransactionForPayment(payment, payment.transactionId);
    try {
      if (!transactionId && payment.provider === 'FLUTTERWAVE') {
        const result = isAbandonedTerminalPayment(payment)
          ? await reconcileFlutterwaveContractReturn({ providerReference: payment.providerReference })
          : await getEmployerContractPaymentStatus({
            ...(payment.contractId ? { contractId: payment.contractId } : {}),
            employerId: payment.employerId,
            providerReference: payment.providerReference,
          });
        if (result.providerConfirmationPending || result.pending) pending += 1;
        else reconciled += 1;
        continue;
      }
      if (!transactionId) continue;
      const result = await verifyContractPayment({
        ...(payment.contractId ? { contractId: payment.contractId, employerId: payment.employerId } : {}),
        providerReference: payment.providerReference,
        transactionId,
        expectedProvider: payment.provider,
      });
      if (result.pending) pending += 1;
      else reconciled += 1;
    } catch (error) {
      if (error.reconciliationComplete) {
        reconciled += 1;
      } else {
        failed += 1;
        console.error('Scheduled contract payment reconciliation failed:', {
          paymentId: payment.id,
          provider: payment.provider,
          ...createSafeReconciliationError(error, now, {
            operation: transactionId ? 'CONTRACT_TRANSACTION_VERIFY' : 'CONTRACT_REFERENCE_LOOKUP',
            retryClass: classifyContractReconciliationError(error),
          }),
        });
      }
    }
  }

  return { examined: payments.length, reconciled, pending, failed };
};

export const processPendingContractWebhookEvents = async ({ batchSize = 25, now = new Date() } = {}) => {
  const leaseCutoff = webhookLeaseCutoff(now);
  const events = await prisma.providerWebhookEvent.findMany({
    where: {
      provider: { in: ['FLUTTERWAVE', 'PAYSTACK'] },
      processedAt: null,
      paymentReference: { not: null },
      transactionId: { not: null },
      attempts: { lt: MAX_WEBHOOK_ATTEMPTS },
      OR: [
        { nextAttemptAt: { lte: now }, processingStartedAt: null },
        { processingStartedAt: { lt: leaseCutoff } },
      ],
    },
    select: { provider: true, providerEventId: true },
    orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }],
    take: batchSize,
  });
  let processed = 0;
  let deferred = 0;
  for (const event of events) {
    try {
      const result = await processContractWebhookEvent(event.providerEventId, event.provider, now);
      if (!result.processing) processed += 1;
      else deferred += 1;
    } catch {
      deferred += 1;
    }
  }
  return { examined: events.length, processed, deferred };
};