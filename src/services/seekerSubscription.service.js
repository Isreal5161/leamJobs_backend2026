import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { env } from '../config/env.js';
import {
  FLUTTERWAVE_CHECKOUT_SESSION_MS,
  getFlutterwaveTransactionByReference,
  getFlutterwaveTransactionsByReference,
  initializeFlutterwavePayment,
  verifyFlutterwaveTransaction,
} from './flutterwave.service.js';
import { initializePaystackPayment, verifyPaystackTransaction } from './paystack.service.js';
import { recordSubscriptionEvent } from './subscriptionFoundation.service.js';
import { addBillingInterval, getEffectiveSubscriptionStatus, reconcileExpiredSubscriptionsForUser } from './subscriptionLifecycle.service.js';
import { createNotification } from './notification.service.js';
import { assertCollectionCurrencyEnabled } from '../config/walletCurrencies.js';
import { getActiveTrialForUser, getAiUsageState, resolveEffectiveEntitlements, startFreeTrial } from './subscriptionEntitlement.service.js';
import { buildFlutterwaveReturnUrl } from '../utils/flutterwaveReturnUrl.js';
import {
  createPaymentVerificationMismatch,
  createSafeReconciliationError,
  sanitizePaymentVerificationMismatches,
} from '../utils/paymentReconciliationDiagnostics.js';
import { buildFlutterwaveDateWindows } from '../utils/flutterwaveTransactionWindows.js';

export class SeekerSubscriptionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'SeekerSubscriptionError';
    this.status = status;
  }
}

const toDecimal = (value) => new Prisma.Decimal(String(value ?? 0));
const normalizeCurrency = (value) => String(value ?? '').trim().toUpperCase();
const SUBSCRIPTION_RECONCILIATION_LEASE_MS = 2 * 60 * 1000;
const SUBSCRIPTION_RECONCILIATION_BASE_DELAY_MS = 60 * 1000;
// Retries are 1, 2, 4, 8, then 15 minutes; after eight attempts unresolved payments may wait up to one hour.
const SUBSCRIPTION_RECONCILIATION_MAX_DELAY_MS = 15 * 60 * 1000;
const SUBSCRIPTION_RECONCILIATION_LONG_TERM_MAX_DELAY_MS = 60 * 60 * 1000;
const SUBSCRIPTION_RECONCILIATION_MAX_RETRY_AFTER_MS = 60 * 60 * 1000;
const SUBSCRIPTION_ABANDONED_CHECKOUT_GRACE_MS = 5 * 60 * 1000;
const SUBSCRIPTION_RECONCILIATION_MAX_WINDOWS_PER_PASS = 4;
const SUBSCRIPTION_RECONCILIATION_MAX_PAGES_PER_WINDOW = 5;
const SUBSCRIPTION_RECONCILIATION_ESCALATION_ATTEMPTS = 8;

const getSubscriptionReconciliationRetryDelay = (
  attempt,
  retryAfterMs = 0,
  retryClass = 'TRANSIENT',
  longTerm = false,
) => {
  if (retryClass === 'DETERMINISTIC') return 24 * 60 * 60 * 1000;
  const maximumDelay = longTerm && attempt >= SUBSCRIPTION_RECONCILIATION_ESCALATION_ATTEMPTS
    ? SUBSCRIPTION_RECONCILIATION_LONG_TERM_MAX_DELAY_MS
    : SUBSCRIPTION_RECONCILIATION_MAX_DELAY_MS;
  const exponentialDelay = Math.min(
    SUBSCRIPTION_RECONCILIATION_BASE_DELAY_MS * (2 ** Math.min(Math.max(attempt - 1, 0), 16)),
    maximumDelay,
  );
  return Math.min(
    Math.max(exponentialDelay, Math.min(Math.max(retryAfterMs, 0), SUBSCRIPTION_RECONCILIATION_MAX_RETRY_AFTER_MS)),
    SUBSCRIPTION_RECONCILIATION_MAX_RETRY_AFTER_MS,
  );
};

const subscriptionPaymentNextRetryAt = (metadata, now = Date.now()) => {
  const scheduledAt = Date.parse(metadata?.reconciliationNextRetryAt);
  if (!Number.isFinite(scheduledAt)) return Number.NaN;
  const lastAttemptAt = Date.parse(
    metadata?.reconciliationLastAttemptAt ?? metadata?.reconciliationLastCheckedAt,
  );
  const retryCeiling = (Number.isFinite(lastAttemptAt) ? lastAttemptAt : now)
    + SUBSCRIPTION_RECONCILIATION_MAX_RETRY_AFTER_MS;
  return Math.min(scheduledAt, retryCeiling);
};

const classifySubscriptionReconciliationError = (error) => {
  const status = Number.isInteger(error?.originalHttpStatus) ? error.originalHttpStatus : error?.status;
  if (status === 401 || status === 403 || (status >= 400 && status < 500 && status !== 408 && status !== 429)) {
    return 'DETERMINISTIC';
  }
  if (status === 408 || status === 429 || status >= 500 || error?.outcomeUnknown) return 'TRANSIENT';
  return 'INCONCLUSIVE';
};

const createSubscriptionReconciliationUnavailableError = (error, operation) => {
  const retryClass = classifySubscriptionReconciliationError(error);
  const wrapped = new SeekerSubscriptionError(
    'Payment confirmation is temporarily unavailable. Please check again shortly.',
    503,
  );
  wrapped.reconciliationDiagnostic = createSafeReconciliationError(error, new Date(), {
    operation,
    retryClass,
  });
  return wrapped;
};

const notifySubscriptionPaymentFailure = async ({ userId, subscriptionId, paymentId, planName, client = prisma }) => createNotification({
  recipientUserId: userId,
  type: 'ALERT',
  category: 'PAYMENT',
  eventKey: `subscription:payment-failed:${paymentId}`,
  title: 'Subscription payment failed',
  message: `We could not complete payment for your ${planName ?? 'subscription'}.`,
  link: '/seeker/payments',
  metadata: { subscriptionId, paymentId },
}, client).catch(() => undefined);

const paymentSelect = {
  id: true,
  userId: true,
  subscriptionId: true,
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

const subscriptionSelect = {
  id: true,
  userId: true,
  planId: true,
  status: true,
  priceSnapshot: true,
  currencySnapshot: true,
  billingIntervalSnapshot: true,
  startDate: true,
  endDate: true,
  cancelledAt: true,
  cancellationReason: true,
  nextRenewalAt: true,
  createdAt: true,
  updatedAt: true,
  plan: { select: { id: true, key: true, displayName: true, description: true, price: true, currency: true, billingInterval: true, isActive: true, isPublic: true, benefits: true, aiAllowance: true, aiUnlimited: true, featureConfig: true, entitlements: { select: { entitlement: { select: { key: true } } } } } },
  payments: { where: { paymentType: 'SUBSCRIPTION' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 5, select: paymentSelect },
};

const serializePayment = (payment) => ({
  id: payment.id,
  subscriptionId: payment.subscriptionId,
  providerReference: payment.providerReference,
  transactionId: payment.transactionId,
  amount: payment.amount ? payment.amount.toString() : null,
  currency: payment.currency,
  status: payment.status,
  paymentType: payment.paymentType,
  provider: payment.provider,
  verifiedAt: payment.verifiedAt,
  createdAt: payment.createdAt,
  checkoutUrl: payment.metadata?.checkoutUrl ?? null,
  checkoutExpiresAt: payment.metadata?.checkoutExpiresAt
    ?? (payment.provider === 'FLUTTERWAVE' && payment.createdAt instanceof Date
      ? new Date(payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS).toISOString()
      : null),
  cancellationRequested: payment.metadata?.cancellationProviderReconciliationPending === true
    && !isSafelyResolvedAbandonedPayment(payment),
  checkoutSessionExpiredAt: payment.metadata?.checkoutSessionExpiredAt ?? null,
  locallyAbandoned: isLocallyAbandonedWithoutProviderPending(payment),
  manualReviewRequired: payment.metadata?.manualReviewRequired === true,
});

const serializeSubscription = (subscription) => ({
  id: subscription.id,
  userId: subscription.userId,
  planId: subscription.planId,
  status: subscription.status,
  priceSnapshot: subscription.priceSnapshot ? subscription.priceSnapshot.toString() : null,
  currencySnapshot: subscription.currencySnapshot,
  billingIntervalSnapshot: subscription.billingIntervalSnapshot,
  startDate: subscription.startDate,
  endDate: subscription.endDate,
  cancelledAt: subscription.cancelledAt,
  cancellationReason: subscription.cancellationReason,
  nextRenewalAt: subscription.nextRenewalAt,
  createdAt: subscription.createdAt,
  updatedAt: subscription.updatedAt,
  plan: subscription.plan ? {
    id: subscription.plan.id,
    key: subscription.plan.key,
    displayName: subscription.plan.displayName,
    description: subscription.plan.description,
    price: subscription.plan.price ? subscription.plan.price.toString() : null,
    currency: subscription.plan.currency,
    billingInterval: subscription.plan.billingInterval,
    active: subscription.plan.isActive,
    public: subscription.plan.isPublic,
    benefits: Array.isArray(subscription.plan.benefits) ? subscription.plan.benefits : [],
    aiAllowance: subscription.plan.aiAllowance ?? null,
    aiUnlimited: Boolean(subscription.plan.aiUnlimited),
    featureConfig: subscription.plan.featureConfig ?? {},
    entitlements: (subscription.plan.entitlements ?? []).map(({ entitlement }) => entitlement.key),
  } : null,
  payments: (subscription.payments ?? []).map(serializePayment),
});

const checkoutAbandonmentGraceDeadline = (payment) => {
  if (payment.provider !== 'FLUTTERWAVE') return Number.POSITIVE_INFINITY;
  const parsedExpiry = Date.parse(payment.metadata?.checkoutExpiresAt);
  const checkoutExpiresAt = Number.isFinite(parsedExpiry)
    ? parsedExpiry
    : payment.createdAt instanceof Date
      ? payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS
      : Number.POSITIVE_INFINITY;
  const cancellationRequestedAt = Date.parse(payment.metadata?.cancellationRequestedAt);
  return Number.isFinite(cancellationRequestedAt)
    ? Math.max(checkoutExpiresAt, cancellationRequestedAt + SUBSCRIPTION_ABANDONED_CHECKOUT_GRACE_MS)
    : checkoutExpiresAt + SUBSCRIPTION_ABANDONED_CHECKOUT_GRACE_MS;
};

const isFlutterwaveCheckoutExpired = (payment, now = new Date()) => (
  payment.provider === 'FLUTTERWAVE'
  && checkoutAbandonmentGraceDeadline(payment) <= now.getTime()
);

const isAbandonedTerminalPayment = (payment) => (
  ['FAILED', 'CANCELLED'].includes(payment.status)
  && payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
);

const isSafelyResolvedAbandonedPayment = (payment, now = Date.now()) => {
  const searchCompleteAt = Date.parse(payment.metadata?.reconciliationSearchCompleteAt);
  const graceElapsedAt = Date.parse(payment.metadata?.abandonmentGraceElapsedAt);
  const graceDeadline = checkoutAbandonmentGraceDeadline(payment);
  const lookupStartedAt = Date.parse(payment.metadata?.reconciliationLastLookupStartedAt);
  const reconciliationLeaseUntil = Date.parse(payment.metadata?.reconciliationLeaseUntil);
  return isAbandonedTerminalPayment(payment)
    && payment.metadata?.providerLookupResult === 'EMPTY'
    && Number.isFinite(searchCompleteAt)
    && Number.isFinite(lookupStartedAt)
    && Number.isFinite(graceElapsedAt)
    && Number.isFinite(graceDeadline)
    && lookupStartedAt >= graceDeadline
    && searchCompleteAt >= lookupStartedAt
    && searchCompleteAt >= graceDeadline
    && searchCompleteAt <= now
    && graceElapsedAt >= graceDeadline
    && graceElapsedAt <= now
    && (payment.metadata?.reconciliationLastError === null
      || payment.metadata?.reconciliationLastError === undefined)
    && payment.metadata?.reconciliationAutoPaused !== true
    && payment.metadata?.manualReviewRequired !== true
    && (!Number.isFinite(reconciliationLeaseUntil) || reconciliationLeaseUntil <= now)
    && !payment.transactionId
    && !payment.metadata?.providerTransactionId;
};

const isUnresolvedAbandonedTerminalPayment = (payment) => (
  isAbandonedTerminalPayment(payment) && !isSafelyResolvedAbandonedPayment(payment)
);

const appendSubscriptionReconciliationEvent = (metadata, event) => ({
  reconciliationHistory: [
    ...(Array.isArray(metadata?.reconciliationHistory) ? metadata.reconciliationHistory : []),
    { ...event, at: event.at ?? new Date().toISOString() },
  ].slice(-50),
});

const isLocallyAbandonedWithoutProviderPending = (payment) => (
  payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
  && ['PENDING', 'PROCESSING'].includes(payment.status)
  && !['pending', 'processing', 'queued', 'incomplete'].includes(String(payment.metadata?.providerStatus ?? '').toLowerCase())
);

const isReconciliationEligiblePayment = (payment) => (
  ['PENDING', 'PROCESSING'].includes(payment.status)
  || ['FAILED', 'CANCELLED'].includes(payment.status)
);

const recordSubscriptionPaymentReconciliationAttempt = async (
  payment,
  { force = false, forcePaused = false, normalizeLegacyTerminal = true } = {},
) => prisma.$transaction(async (transaction) => {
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
  if (!current || !isReconciliationEligiblePayment(current)) return false;
  if (!forcePaused && current.metadata?.reconciliationAutoPaused === true) return false;
  const now = new Date();
  const leaseUntil = Date.parse(current.metadata?.reconciliationLeaseUntil);
  if (Number.isFinite(leaseUntil) && leaseUntil > now.getTime()) return false;
  const nextRetryAt = subscriptionPaymentNextRetryAt(current.metadata, now.getTime());
  if (!force && Number.isFinite(nextRetryAt) && nextRetryAt > now.getTime()) return false;
  const attempt = Number.isSafeInteger(current.metadata?.reconciliationAttemptCount)
    ? current.metadata.reconciliationAttemptCount + 1
    : 1;
  const shouldNormalizeLegacyTerminal = normalizeLegacyTerminal
    && isUnresolvedAbandonedTerminalPayment(current);
  const metadata = {
    ...(current.metadata ?? {}),
    ...(shouldNormalizeLegacyTerminal
      ? {
        providerLookupResult: null,
        reconciliationSearchCompleteAt: null,
        abandonmentGraceElapsedAt: null,
      }
      : {}),
    reconciliationAttemptCount: attempt,
    reconciliationLastAttemptAt: now.toISOString(),
    reconciliationLastCheckedAt: now.toISOString(),
    reconciliationLeaseUntil: new Date(now.getTime() + SUBSCRIPTION_RECONCILIATION_LEASE_MS).toISOString(),
    reconciliationNextRetryAt: new Date(now.getTime() + getSubscriptionReconciliationRetryDelay(attempt)).toISOString(),
    ...appendSubscriptionReconciliationEvent(current.metadata, {
      event: 'PROVIDER_LOOKUP_STARTED',
      operation: 'SUBSCRIPTION_RECONCILIATION',
    }),
  };
  const updated = await transaction.payment.updateMany({
    where: { id: payment.id, status: current.status },
    data: {
      ...(shouldNormalizeLegacyTerminal ? { status: 'PROCESSING' } : {}),
      metadata,
    },
  });
  return updated.count === 1
    ? { status: shouldNormalizeLegacyTerminal ? 'PROCESSING' : current.status, metadata }
    : null;
});

const recordSubscriptionPaymentReconciliationOutcome = async (payment, {
  operation,
  providerStatus,
  searchCursor,
  searchComplete,
  emptyResult = false,
  lookupStartedAt,
  nextRetryAt,
  status,
} = {}) => prisma.$transaction(async (transaction) => {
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
  if (!current || !isReconciliationEligiblePayment(current)) return current;
  if (lookupStartedAt instanceof Date
    && current.metadata?.reconciliationAttemptCount !== payment.metadata?.reconciliationAttemptCount) return current;
  const now = new Date();
  const lookupStartedAtIso = lookupStartedAt instanceof Date
    && Number.isFinite(lookupStartedAt.getTime())
    ? lookupStartedAt.toISOString()
    : null;
  const attempts = Number.isSafeInteger(current.metadata?.reconciliationAttemptCount)
    ? current.metadata.reconciliationAttemptCount
    : 1;
  const metadata = {
    ...(current.metadata ?? {}),
    ...(lookupStartedAtIso ? { reconciliationLastLookupStartedAt: lookupStartedAtIso } : {}),
    ...(providerStatus !== undefined ? { providerStatus } : {}),
    ...(searchCursor !== undefined ? { reconciliationWindowCursor: searchCursor } : {}),
    reconciliationLastCheckedAt: now.toISOString(),
    reconciliationLeaseUntil: null,
    reconciliationLastError: emptyResult
      ? {
        category: 'NO_PROVIDER_TRANSACTION_FOUND',
        httpStatus: null,
        providerStatus: null,
        providerCode: null,
        outcomeUnknown: false,
        operation,
        retryClass: 'INCONCLUSIVE',
        recordedAt: now.toISOString(),
      }
      : null,
    reconciliationLastSuccessfulLookupAt: now.toISOString(),
    ...(searchComplete !== undefined
      ? { reconciliationSearchCompleteAt: searchComplete ? now.toISOString() : null }
      : {}),
    ...(emptyResult && searchComplete === true ? { providerLookupResult: 'EMPTY' } : {}),
    reconciliationNextRetryAt: nextRetryAt
      ?? (searchComplete === true && emptyResult
        ? null
        : new Date(now.getTime() + getSubscriptionReconciliationRetryDelay(
          attempts,
          0,
          'INCONCLUSIVE',
          true,
        )).toISOString()),
    reconciliationAutoPaused: false,
    ...appendSubscriptionReconciliationEvent(current.metadata, {
      event: emptyResult ? 'PROVIDER_LOOKUP_EMPTY' : providerStatus ? 'PROVIDER_PENDING' : 'PROVIDER_TRANSACTION_FOUND',
      providerStatus,
      reason: emptyResult ? 'valid_empty_provider_result' : undefined,
    }),
    ...(attempts >= SUBSCRIPTION_RECONCILIATION_ESCALATION_ATTEMPTS
      ? {
        reconciliationEscalatedAt: current.metadata?.reconciliationEscalatedAt ?? now.toISOString(),
      }
      : {}),
  };
  await transaction.payment.updateMany({
    where: { id: current.id, status: current.status },
    data: { ...(status ? { status } : {}), metadata },
  });
  return { ...current, ...(status ? { status } : {}), metadata };
});

const recordSubscriptionPaymentReconciliationError = async (payment, error, operation) => prisma.$transaction(async (transaction) => {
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
  if (!current || !isReconciliationEligiblePayment(current)) return;
  const now = new Date();
  const attempts = Number.isSafeInteger(current.metadata?.reconciliationAttemptCount)
    ? current.metadata.reconciliationAttemptCount
    : 1;
  const retryClass = classifySubscriptionReconciliationError(error);
  const retryDelay = getSubscriptionReconciliationRetryDelay(attempts, error?.retryAfterMs, retryClass);
  const deterministic = retryClass === 'DETERMINISTIC';
  await transaction.payment.updateMany({
    where: { id: current.id, status: current.status },
    data: {
      metadata: {
        ...(current.metadata ?? {}),
        reconciliationLastCheckedAt: now.toISOString(),
        reconciliationLeaseUntil: null,
        reconciliationNextRetryAt: deterministic ? null : new Date(now.getTime() + retryDelay).toISOString(),
        reconciliationAutoPaused: deterministic,
        reconciliationLastError: createSafeReconciliationError(error, now, { operation, retryClass }),
        ...appendSubscriptionReconciliationEvent(current.metadata, {
          event: 'PROVIDER_ERROR',
          at: now.toISOString(),
          httpStatus: error?.originalHttpStatus ?? error?.status,
          providerMessage: error?.providerMessage,
          reason: retryClass.toLowerCase(),
        }),
        ...(attempts >= SUBSCRIPTION_RECONCILIATION_ESCALATION_ATTEMPTS
          ? {
            reconciliationEscalatedAt: current.metadata?.reconciliationEscalatedAt ?? now.toISOString(),
          }
          : {}),
      },
    },
  });
});

const resolveAbandonedSubscriptionCheckout = async (payment, userId, now, lookupStartedAt) => {
  const lookupStartedAtMs = lookupStartedAt instanceof Date ? lookupStartedAt.getTime() : Number.NaN;
  if (!Number.isFinite(lookupStartedAtMs)) return false;
  const resolvedAt = now.toISOString();
  return prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`
      SELECT "id"
      FROM "Payment"
      WHERE "id" = ${payment.id}
      FOR UPDATE
    `;
    const current = await transaction.payment.findUnique({
      where: { id: payment.id },
      select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
    });
    if (!current
      || current.userId !== userId
      || current.subscriptionId !== payment.subscriptionId
      || !['PENDING', 'PROCESSING'].includes(current.status)) return false;
    const searchCompleteAt = Date.parse(current.metadata?.reconciliationSearchCompleteAt);
    const recordedLookupStartedAt = Date.parse(current.metadata?.reconciliationLastLookupStartedAt);
    if (current.metadata?.providerLookupResult !== 'EMPTY'
      || !Number.isFinite(searchCompleteAt)
      || !Number.isFinite(recordedLookupStartedAt)
      || recordedLookupStartedAt !== lookupStartedAtMs
      || searchCompleteAt < lookupStartedAtMs) return false;
    const checkoutExpiresAt = Date.parse(current.metadata?.checkoutExpiresAt)
      || (current.createdAt instanceof Date
        ? current.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS
        : now.getTime());
    const graceElapsedAt = new Date(checkoutAbandonmentGraceDeadline(current));
    if (!Number.isFinite(graceElapsedAt.getTime())
      || lookupStartedAtMs < graceElapsedAt.getTime()
      || graceElapsedAt > now) return false;
    const checkoutSessionExpiredAt = checkoutExpiresAt <= now.getTime()
      ? current.metadata?.checkoutSessionExpiredAt ?? new Date(checkoutExpiresAt).toISOString()
      : current.metadata?.checkoutSessionExpiredAt;
    const updatedPayment = await transaction.payment.updateMany({
      where: { id: current.id, userId, subscriptionId: current.subscriptionId, status: current.status },
      data: {
        status: 'FAILED',
        metadata: {
          ...(current.metadata ?? {}),
          localResolution: 'CHECKOUT_ABANDONED',
          localResolutionAt: resolvedAt,
          localResolutionReason: 'checkout_expired_no_provider_transaction',
          providerLookupResult: 'EMPTY',
          abandonmentGraceElapsedAt: graceElapsedAt.toISOString(),
          ...(checkoutSessionExpiredAt ? { checkoutSessionExpiredAt } : {}),
          reconciliationSearchCompleteAt: resolvedAt,
          reconciliationLeaseUntil: null,
          reconciliationNextRetryAt: null,
          reconciliationLastError: null,
          reconciliationAutoPaused: false,
          cancellationProviderReconciliationPending: false,
          ...appendSubscriptionReconciliationEvent(current.metadata, {
            event: 'PAYMENT_RESOLVED_FAILED',
            at: resolvedAt,
            reason: 'checkout_expired_no_provider_transaction',
          }),
        },
      },
    });
    if (updatedPayment.count !== 1) return false;
    if (current.subscription?.status === 'PENDING') {
      const updatedSubscription = await transaction.subscription.updateMany({
        where: { id: current.subscriptionId, userId, status: 'PENDING' },
        data: { status: 'FAILED' },
      });
      if (updatedSubscription.count !== 1) {
        throw new SeekerSubscriptionError('Subscription state changed while resolving its abandoned checkout', 409);
      }
      await recordSubscriptionEvent({
        subscriptionId: current.subscriptionId,
        eventType: 'PAYMENT_FAILED',
        providerReference: current.providerReference,
        metadata: { paymentId: current.id, reason: 'CHECKOUT_ABANDONED', providerFailureConfirmed: false },
      }, transaction);
    }
    return true;
  });
};

export const recordFlutterwaveSubscriptionCancellationRequest = async (paymentId) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "id" = ${paymentId}
    FOR UPDATE
  `;
  const current = await transaction.payment.findUnique({ where: { id: paymentId }, select: paymentSelect });
  if (!current
    || current.provider !== 'FLUTTERWAVE'
    || current.paymentType !== 'SUBSCRIPTION') return { recorded: false, newlyRecorded: false };
  if (!['PENDING', 'PROCESSING'].includes(current.status)) {
    return { recorded: true, newlyRecorded: false };
  }
  const existingCancellationAt = Date.parse(current.metadata?.cancellationRequestedAt);
  if (current.status === 'PROCESSING'
    && current.metadata?.cancellationProviderReconciliationPending === true
    && Number.isFinite(existingCancellationAt)) return { recorded: true, newlyRecorded: false };
  const now = new Date().toISOString();
  const updated = await transaction.payment.updateMany({
    where: { id: current.id, userId: current.userId, subscriptionId: current.subscriptionId, status: current.status },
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

const getFlutterwaveTransactionsForSubscriptionPayment = async (payment, now = new Date()) => {
  const initializationStartedAt = Date.parse(payment.metadata?.checkoutInitializationStartedAt);
  const createdAt = Number.isFinite(initializationStartedAt)
    ? new Date(initializationStartedAt)
    : payment.createdAt instanceof Date
      ? payment.createdAt
      : now;
  let byReference = null;
  try {
    byReference = await getFlutterwaveTransactionByReference(payment.providerReference);
  } catch (error) {
    const endpointUnavailable = error?.referenceEndpointUnavailable === true
      || error?.transactionNotFound === true;
    if (!endpointUnavailable) throw error;
  }
  if (byReference && !Array.isArray(byReference.transactions)) {
    throw new SeekerSubscriptionError('Flutterwave returned an invalid reference lookup response', 503);
  }
  const matched = [];
  if (byReference?.transactions.length) {
    for (const candidate of byReference.transactions) {
      const reference = String(candidate?.tx_ref ?? candidate?.reference ?? '');
      const id = String(candidate?.id ?? candidate?.transaction_id ?? '');
      if (reference !== payment.providerReference || !/^\d{1,32}$/.test(id)) {
        throw new SeekerSubscriptionError('Flutterwave returned an unrelated or incomplete transaction record', 503);
      }
      matched.push(candidate);
    }
  }

  if (byReference) {
    return {
      transactionIds: [...new Set(matched.map((item) => String(item?.id ?? item?.transaction_id ?? '')))],
      searchComplete: true,
      searchCursor: null,
      operation: 'SUBSCRIPTION_REFERENCE_LOOKUP',
    };
  }

  const storedCursor = payment.metadata?.reconciliationWindowCursor;
  const dateWindows = buildFlutterwaveDateWindows(createdAt, now, {
    cursor: typeof storedCursor === 'string' ? storedCursor : undefined,
    maxWindows: SUBSCRIPTION_RECONCILIATION_MAX_WINDOWS_PER_PASS,
  });
  for (const { from, to } of dateWindows.windows) {
    let page = 1;
    let totalPages = 1;
    do {
      const result = await getFlutterwaveTransactionsByReference({
        txRef: payment.providerReference,
        from,
        to,
        page,
      });
      if (!Array.isArray(result.transactions)
        || !Number.isInteger(result.totalPages)
        || result.totalPages < 0
        || (result.transactions.length > 0 && result.totalPages === 0)
        || result.totalPages > SUBSCRIPTION_RECONCILIATION_MAX_PAGES_PER_WINDOW) {
        throw new SeekerSubscriptionError('Flutterwave returned an inconsistent transaction list', 503);
      }
      const pageMatches = result.transactions.filter((item) => (
        String(item?.tx_ref ?? item?.reference ?? '') === payment.providerReference
      ));
      if (result.transactions.length && !pageMatches.length) {
        throw new SeekerSubscriptionError('Flutterwave returned transactions for an unrelated payment reference', 503);
      }
      matched.push(...pageMatches);
      totalPages = result.totalPages;
      page += 1;
    } while (page <= totalPages);
  }

  const allTransactionIds = matched.map((item) => String(item?.id ?? item?.transaction_id ?? ''));
  if (allTransactionIds.some((id) => !/^\d{1,32}$/.test(id))) {
    throw new SeekerSubscriptionError('Flutterwave returned an incomplete transaction record', 503);
  }
  const transactionIds = [...new Set(allTransactionIds)];
  return {
    transactionIds,
    searchComplete: dateWindows.complete,
    searchCursor: dateWindows.nextCursor,
    operation: 'SUBSCRIPTION_REFERENCE_LOOKUP',
  };
};

const recordAdditionalFlutterwaveSubscriptionSuccesses = async ({
  paymentId,
  primaryTransactionId,
  additionalTransactionIds,
}) => prisma.$transaction(async (transaction) => {
  await transaction.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "id" = ${paymentId}
    FOR UPDATE
  `;
  const current = await transaction.payment.findUnique({ where: { id: paymentId }, select: paymentSelect });
  if (!current
    || current.status !== 'SUCCESSFUL'
    || current.transactionId !== primaryTransactionId) return current;
  const existingReasons = [
    ...(Array.isArray(current.metadata?.manualReviewReasons)
      ? current.metadata.manualReviewReasons.filter((reason) => typeof reason === 'string')
      : []),
    ...(typeof current.metadata?.manualReviewReason === 'string'
      ? [current.metadata.manualReviewReason]
      : []),
  ];
  const metadata = {
    ...(current.metadata ?? {}),
    manualReviewRequired: true,
    manualReviewReason: 'MULTIPLE_PROVIDER_SUCCESSES',
    manualReviewReasons: [...new Set([...existingReasons, 'MULTIPLE_PROVIDER_SUCCESSES'])],
    additionalProviderTransactionIds: [...new Set([
      ...(Array.isArray(current.metadata?.additionalProviderTransactionIds)
        ? current.metadata.additionalProviderTransactionIds.filter((id) => typeof id === 'string' && /^\d+$/.test(id))
        : []),
      ...additionalTransactionIds.filter((id) => /^\d+$/.test(id)),
    ])],
  };
  return transaction.payment.update({
    where: { id: paymentId },
    data: { metadata },
    select: paymentSelect,
  });
});

const ensureSeekerPlan = async (planId) => {
  const plan = await prisma.subscriptionPlan.findUnique({
    where: { id: planId },
    select: {
      id: true,
      key: true,
      displayName: true,
      description: true,
      price: true,
      currency: true,
      billingInterval: true,
      isActive: true,
      isPublic: true,
      benefits: true,
      aiAllowance: true,
      aiUnlimited: true,
      featureConfig: true,
      entitlements: { select: { entitlement: { select: { key: true } } } },
      createdAt: true,
      updatedAt: true,
    },
  });

  if (!plan) {
    throw new SeekerSubscriptionError('Subscription plan not found', 404);
  }
  if (!plan.isActive) {
    throw new SeekerSubscriptionError('This subscription plan is not available', 409);
  }
  if (!plan.isPublic) {
    throw new SeekerSubscriptionError('This subscription plan is not publicly available for purchase', 403);
  }
  if (!plan.price || !plan.currency || !/^[A-Z]{3}$/.test(plan.currency.toUpperCase())) {
    throw new SeekerSubscriptionError('This subscription plan does not have a valid price and currency', 422);
  }
  const amount = toDecimal(plan.price);
  if (!amount.gt(0)) {
    throw new SeekerSubscriptionError('The subscription plan must have a positive price', 422);
  }
  if (plan.billingInterval !== 'MONTHLY') {
    throw new SeekerSubscriptionError('Unsupported billing interval for this subscription plan', 422);
  }

  return {
    ...plan,
    price: amount,
    currency: plan.currency.toUpperCase(),
  };
};

const getCurrentActiveSubscription = async (userId, client = prisma) => {
  const now = new Date();
  return client.subscription.findFirst({
    where: {
      userId,
      status: 'ACTIVE',
      startDate: { not: null, lte: now },
      endDate: { not: null, gt: now },
    },
  orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: subscriptionSelect,
  });
};

const isCurrentSubscription = (subscription, now = new Date()) => (
  subscription?.status === 'ACTIVE'
  && subscription.startDate
  && subscription.startDate <= now
  && subscription.endDate
  && subscription.endDate > now
);

export const getSeekerSubscriptionState = async (userId) => {
  await reconcileExpiredSubscriptionsForUser(userId);
  const activeSubscription = await getCurrentActiveSubscription(userId);
  if (!activeSubscription) {
    return { currentSubscription: null, plan: null, hasActiveSubscription: false };
  }

  return { currentSubscription: serializeSubscription(activeSubscription), plan: activeSubscription.plan ? { ...activeSubscription.plan, price: activeSubscription.plan.price ? activeSubscription.plan.price.toString() : null } : null, hasActiveSubscription: true };
};

export const initializeSeekerSubscriptionCheckout = async ({ userId, planId, idempotencyKey }) => {
  const plan = await ensureSeekerPlan(planId);
  assertCollectionCurrencyEnabled(plan.currency);
  const frontendBaseUrl = env.FRONTEND_URL_PROD || env.FRONTEND_URL;
  if (!frontendBaseUrl) {
    throw new SeekerSubscriptionError('Subscription payment return URL is not configured', 503);
  }
  let callbackUrl;
  try {
    callbackUrl = new URL('/seeker/subscription/payment-result', frontendBaseUrl);
    callbackUrl.searchParams.set('plan', plan.key);
  } catch {
    throw new SeekerSubscriptionError('Subscription payment return URL is invalid', 503);
  }
  await reconcileExpiredSubscriptionsForUser(userId);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, firstName: true, lastName: true } });
  if (!user) {
    throw new SeekerSubscriptionError('Seeker not found', 404);
  }

  const activeSubscription = await getCurrentActiveSubscription(userId);
  if (activeSubscription) {
    throw new SeekerSubscriptionError('You already have an active subscription', 409);
  }

  const requestedKey = idempotencyKey?.trim();
  if (requestedKey && requestedKey.length > 100) {
    throw new SeekerSubscriptionError('Idempotency key is too long', 400);
  }

  const pendingKey = requestedKey || `subscription:${userId}:${planId}:${crypto.randomUUID()}`;
  const priorPaymentSelect = {
    ...paymentSelect,
    subscription: { select: { ...subscriptionSelect } },
  };
  const abandonedPayments = await prisma.payment.findMany({
    where: {
      userId,
      paymentType: 'SUBSCRIPTION',
      provider: 'FLUTTERWAVE',
      status: { in: ['PENDING', 'PROCESSING', 'FAILED', 'CANCELLED'] },
      metadata: { path: ['localResolution'], equals: 'CHECKOUT_ABANDONED' },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 100,
    select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
  });
  for (const abandonedPayment of abandonedPayments) {
    if (!isFlutterwaveCheckoutExpired(abandonedPayment)) continue;
    if (isSafelyResolvedAbandonedPayment(abandonedPayment)) continue;
    const nextRetryAt = subscriptionPaymentNextRetryAt(abandonedPayment.metadata);
    if (Number.isFinite(nextRetryAt) && nextRetryAt > Date.now()) {
      throw new SeekerSubscriptionError(
        'The previous checkout is still being reconciled. Please wait for confirmation before starting another payment.',
        409,
      );
    }
    try {
      await verifySeekerSubscriptionPayment({
        userId,
        providerReference: abandonedPayment.providerReference,
        transactionId: abandonedPayment.transactionId ?? undefined,
        recordCancelledPaymentForReview: true,
        forceReferenceLookup: !abandonedPayment.transactionId,
      });
    } catch (error) {
      if (!(error instanceof SeekerSubscriptionError) || error.status !== 503) throw error;
      throw new SeekerSubscriptionError(
        'The previous checkout is still being reconciled. Please wait for confirmation before starting another payment.',
        409,
      );
    }
  }
  let intent;

  try {
    intent = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id"
        FROM "User"
        WHERE "id" = ${userId}
        FOR UPDATE
      `;
      const priorPayment = await transaction.payment.findFirst({
        where: { idempotencyKey: pendingKey },
        select: priorPaymentSelect,
      });

      if (priorPayment) {
        if (priorPayment.userId !== userId) {
          throw new SeekerSubscriptionError('This idempotency key is already in use', 409);
        }
        if (priorPayment.paymentType !== 'SUBSCRIPTION' || priorPayment.subscription?.planId !== plan.id) {
          throw new SeekerSubscriptionError('This idempotency key belongs to a different plan', 409);
        }
        return { payment: priorPayment, subscription: priorPayment.subscription, alreadyInitialized: true };
      }

      const activeNow = await getCurrentActiveSubscription(userId, transaction);
      if (activeNow) {
        throw new SeekerSubscriptionError('You already have an active subscription', 409);
      }
      const unresolvedPayments = await transaction.payment.findMany({
        where: {
          userId,
          paymentType: 'SUBSCRIPTION',
          OR: [
            { status: { in: ['PENDING', 'PROCESSING'] } },
            {
              status: 'SUCCESSFUL',
              metadata: { path: ['manualReviewRequired'], equals: true },
            },
          ],
        },
        select: { id: true, status: true, metadata: true },
      });
      if (unresolvedPayments.length) {
        throw new SeekerSubscriptionError(
          'A previous subscription payment is still being confirmed or reviewed. Check its status before starting another checkout.',
          409,
        );
      }
      const localAbandonments = await transaction.payment.findMany({
        where: {
          userId,
          paymentType: 'SUBSCRIPTION',
          provider: 'FLUTTERWAVE',
          status: { in: ['FAILED', 'CANCELLED'] },
          metadata: { path: ['localResolution'], equals: 'CHECKOUT_ABANDONED' },
        },
        select: {
          status: true,
          metadata: true,
          provider: true,
          transactionId: true,
          createdAt: true,
        },
      });
      if (localAbandonments.some((payment) => !isSafelyResolvedAbandonedPayment(payment))) {
        throw new SeekerSubscriptionError(
          'A previous checkout is still being reconciled. Please wait for confirmation before starting another payment.',
          409,
        );
      }

      const subscription = await transaction.subscription.create({
        data: {
          userId,
          planId: plan.id,
          status: 'PENDING',
          priceSnapshot: plan.price,
          currencySnapshot: plan.currency,
          billingIntervalSnapshot: plan.billingInterval,
          startDate: new Date(),
          nextRenewalAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
        select: subscriptionSelect,
      });

      const providerReference = `leamjobs_sub_${crypto.randomUUID()}`;
      const payment = await transaction.payment.create({
        data: {
          userId,
          subscriptionId: subscription.id,
          providerReference,
          idempotencyKey: pendingKey,
          amount: plan.price,
          currency: plan.currency,
          status: 'PENDING',
          paymentType: 'SUBSCRIPTION',
          provider: 'FLUTTERWAVE',
          metadata: {
            userId,
            planId: plan.id,
            planKey: plan.key,
            subscriptionId: subscription.id,
            customerEmail: user.email,
            checkoutUrl: null,
            reconciliationHistory: [{ event: 'CHECKOUT_CREATED', at: new Date().toISOString() }],
          },
        },
        select: paymentSelect,
      });

      await recordSubscriptionEvent({ subscriptionId: subscription.id, eventType: 'PAYMENT_PENDING', providerReference, metadata: { userId, paymentId: payment.id, planKey: plan.key } }, transaction);
      return { payment, subscription, alreadyInitialized: false };
    });
  } catch (error) {
    if (error?.code !== 'P2002') throw error;
    const existingPayment = await prisma.payment.findFirst({ where: { idempotencyKey: pendingKey }, select: priorPaymentSelect });
    if (!existingPayment) throw error;
    if (existingPayment.userId !== userId) throw new SeekerSubscriptionError('This idempotency key is already in use', 409);
    if (existingPayment.paymentType !== 'SUBSCRIPTION' || existingPayment.subscription?.planId !== plan.id) {
      throw new SeekerSubscriptionError('This idempotency key belongs to a different plan', 409);
    }
    intent = { payment: existingPayment, subscription: existingPayment.subscription, alreadyInitialized: true };
  }

  const { payment, subscription, alreadyInitialized } = intent;
  const responseForExisting = async (existingPayment = payment, existingSubscription = subscription) => ({
    alreadyInitialized: true,
    checkoutUrl: existingPayment.metadata?.checkoutUrl ?? null,
    payment: serializePayment(existingPayment),
    subscription: existingSubscription ? serializeSubscription(existingSubscription) : null,
    initializing: existingPayment.status === 'PROCESSING',
  });

  if (alreadyInitialized) {
    if (payment.status !== 'PENDING') return responseForExisting();
    if (payment.metadata?.checkoutUrl) return responseForExisting();
  }

  const checkoutInitializationStartedAt = new Date();
  const checkoutExpiresAt = new Date(checkoutInitializationStartedAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS);
  const checkoutInitializationMetadata = payment.provider === 'FLUTTERWAVE'
    ? {
      ...(payment.metadata ?? {}),
      checkoutInitializationStartedAt: checkoutInitializationStartedAt.toISOString(),
      checkoutExpiresAt: checkoutExpiresAt.toISOString(),
    }
    : payment.metadata;
  const claimed = await prisma.payment.updateMany({
    where: { id: payment.id, status: 'PENDING' },
    data: {
      status: 'PROCESSING',
      ...(payment.provider === 'FLUTTERWAVE'
        ? { metadata: checkoutInitializationMetadata }
        : {}),
    },
  });
  if (claimed.count !== 1) {
    const current = await prisma.payment.findUnique({ where: { id: payment.id }, select: priorPaymentSelect });
    if (!current || current.userId !== userId || current.subscription?.planId !== plan.id) {
      throw new SeekerSubscriptionError('Checkout state changed; please check your subscription status', 409);
    }
    return responseForExisting(current, current.subscription);
  }

  try {
    let checkout;
    if (payment.provider === 'PAYSTACK') {
      checkout = await initializePaystackPayment({
        amount: plan.price.toFixed(2),
        currency: plan.currency,
        email: user.email,
        reference: payment.providerReference,
        callbackUrl: callbackUrl.toString(),
        metadata: { userId, planId: plan.id, planKey: plan.key, subscriptionId: subscription.id },
      });
    } else {
      checkout = await initializeFlutterwavePayment({
        amount: plan.price.toFixed(2),
        currency: plan.currency,
        email: user.email,
        customerName: `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || undefined,
        txRef: payment.providerReference,
        meta: { userId, planId: plan.id, planKey: plan.key, subscriptionId: subscription.id },
        redirectUrl: buildFlutterwaveReturnUrl(payment.providerReference, frontendBaseUrl),
        title: `LeamJobs ${plan.displayName} subscription`,
      });
    }

    const updatedPayment = await prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id"
        FROM "Payment"
        WHERE "id" = ${payment.id}
        FOR UPDATE
      `;
      const current = await transaction.payment.findUnique({ where: { id: payment.id }, select: paymentSelect });
      if (!current) throw new SeekerSubscriptionError('Subscription payment record not found', 404);
      if (current.status !== 'PROCESSING'
        || current.metadata?.cancellationProviderReconciliationPending === true) return current;
      return transaction.payment.update({
        where: { id: payment.id },
        data: {
          status: 'PENDING',
          metadata: {
            ...(current.metadata ?? {}),
            checkoutUrl: checkout.checkoutUrl,
            providerReference: current.providerReference,
            providerStatus: 'initialized',
            ...(current.provider === 'FLUTTERWAVE'
              ? {
                checkoutInitializedAt: checkoutInitializationStartedAt.toISOString(),
                checkoutExpiresAt: checkoutExpiresAt.toISOString(),
              }
              : {}),
          },
        },
        select: paymentSelect,
      });
    });
    const updatedSubscription = await prisma.subscription.findUnique({ where: { id: subscription.id }, select: subscriptionSelect });
    const checkoutUrl = updatedPayment.status === 'PENDING'
      && updatedPayment.metadata?.cancellationProviderReconciliationPending !== true
      ? updatedPayment.metadata?.checkoutUrl ?? null
      : null;

    return {
      alreadyInitialized: false,
      checkoutUrl,
      payment: serializePayment(updatedPayment),
      subscription: updatedSubscription ? serializeSubscription({ ...updatedSubscription, payments: [updatedPayment] }) : null,
    };
  } catch (error) {
    if (error?.outcomeUnknown) {
      return responseForExisting({
        ...payment,
        status: 'PROCESSING',
        ...(payment.provider === 'FLUTTERWAVE' ? { metadata: checkoutInitializationMetadata } : {}),
      }, subscription);
    }
    await prisma.$transaction(async (transaction) => {
      const failed = await transaction.payment.updateMany({
        where: { id: payment.id, status: 'PROCESSING' },
        data: { status: 'FAILED', metadata: { ...(payment.metadata ?? {}), checkoutUrl: null, failure: error.message }, verifiedAt: new Date() },
      });
      if (failed.count !== 1) return;
      await transaction.subscription.updateMany({ where: { id: subscription.id, status: 'PENDING' }, data: { status: 'FAILED' } });
      await recordSubscriptionEvent({ subscriptionId: subscription.id, eventType: 'PAYMENT_FAILED', providerReference: payment.providerReference, metadata: { error: error.message, step: 'checkout_init' } }, transaction);
    }).catch(() => undefined);
    await notifySubscriptionPaymentFailure({ userId, subscriptionId: subscription.id, paymentId: payment.id, planName: plan.displayName });
    throw error;
  }
};

export const cancelSeekerSubscriptionPayment = async ({ userId, providerReference, transactionId }) => {
  const payment = await prisma.payment.findFirst({
    where: { userId, providerReference, paymentType: 'SUBSCRIPTION', provider: { in: ['FLUTTERWAVE', 'PAYSTACK'] } },
    select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
  });
  if (!payment) throw new SeekerSubscriptionError('Subscription payment record not found', 404);
  if (!payment.subscription
    || payment.subscriptionId !== payment.subscription.id
    || payment.userId !== userId
    || payment.subscription.userId !== userId) {
    console.warn('Subscription payment cancellation binding mismatch', { paymentId: payment.id, reason: 'user_subscription_binding' });
    throw new SeekerSubscriptionError('This payment is not linked to your subscription', 409);
  }
  if (payment.status === 'SUCCESSFUL' || payment.subscription.status === 'ACTIVE') {
    throw new SeekerSubscriptionError('This payment can no longer be cancelled', 409);
  }
  if (['FAILED', 'CANCELLED'].includes(payment.status)) {
    return { status: payment.status };
  }
  if (!['PENDING', 'PROCESSING'].includes(payment.status) || payment.subscription.status !== 'PENDING') {
    throw new SeekerSubscriptionError('This payment is no longer awaiting cancellation', 409);
  }

  const resolvedTransactionId = transactionId ?? payment.transactionId;
  let cancellationRequested = payment.metadata?.cancellationProviderReconciliationPending === true
    && Number.isFinite(Date.parse(payment.metadata?.cancellationRequestedAt));
  let forceRetry = false;
  if (payment.provider === 'FLUTTERWAVE') {
    const recorded = await recordFlutterwaveSubscriptionCancellationRequest(payment.id);
    if (!recorded.recorded) {
      const current = await prisma.payment.findUnique({ where: { id: payment.id }, select: paymentSelect });
      if (!current || !['PENDING', 'PROCESSING'].includes(current.status)) {
        return { status: current?.status ?? payment.status, cancellationRequested: false };
      }
      throw new SeekerSubscriptionError('This payment state changed while cancellation was being checked', 409);
    }
    cancellationRequested = true;
    forceRetry = recorded.newlyRecorded;
  }

  const verification = await verifySeekerSubscriptionPayment({
    userId,
    providerReference,
    transactionId: resolvedTransactionId ?? undefined,
    returnFailureState: true,
    forceReferenceLookup: payment.provider === 'FLUTTERWAVE' && !resolvedTransactionId,
    forceRetry,
  });
  if (verification.payment.status !== 'PENDING' && verification.payment.status !== 'PROCESSING') {
    return { status: verification.payment.status, cancellationRequested: false };
  }

  const currentPayment = await prisma.payment.findUnique({ where: { id: payment.id }, select: paymentSelect });
  if (!currentPayment) throw new SeekerSubscriptionError('Subscription payment record not found', 404);
  if (!['PENDING', 'PROCESSING'].includes(currentPayment.status)) {
    return { status: currentPayment.status, cancellationRequested: false };
  }
  if (cancellationRequested) {
    return { status: 'PROCESSING', cancellationRequested: true };
  }
  const updated = await prisma.payment.updateMany({
    where: { id: payment.id, userId, subscriptionId: payment.subscriptionId, status: currentPayment.status },
    data: {
      status: 'PROCESSING',
      metadata: {
        ...(currentPayment.metadata ?? {}),
        cancellationRequestedAt: new Date().toISOString(),
        cancellationProviderReconciliationPending: true,
      },
    },
  });
  if (updated.count !== 1) {
    const current = await prisma.payment.findUnique({ where: { id: payment.id }, select: paymentSelect });
    if (current && ['SUCCESSFUL', 'FAILED', 'CANCELLED'].includes(current.status)) return { status: current.status };
    throw new SeekerSubscriptionError('This payment state changed while cancellation was being checked', 409);
  }
  return { status: 'PROCESSING', cancellationRequested: true };
};

export const verifySeekerSubscriptionPayment = async ({
  userId,
  providerReference,
  transactionId,
  returnProviderFailure = false,
  returnFailureState = false,
  recordCancelledPaymentForReview = false,
  forceReferenceLookup = false,
  forceRetry = false,
  forceReconciliation = false,
}) => {
  if (!providerReference && !transactionId) {
    throw new SeekerSubscriptionError('A payment provider reference or transaction ID is required', 400);
  }

  await reconcileExpiredSubscriptionsForUser(userId);

  let providerPayment = null;
  let payment = await prisma.payment.findFirst({
    where: {
      userId,
      paymentType: 'SUBSCRIPTION',
      ...(providerReference ? { providerReference } : {}),
      ...(!providerReference && transactionId ? { transactionId: String(transactionId) } : {}),
    },
    select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
  });

  if (!payment && !providerReference && transactionId) {
    try {
      providerPayment = await verifyFlutterwaveTransaction(String(transactionId));
    } catch {
      throw new SeekerSubscriptionError('Payment confirmation is temporarily unavailable. Please check again shortly.', 503);
    }
    const resolvedReference = String(providerPayment.tx_ref || providerPayment.reference || '');
    if (!resolvedReference) throw new SeekerSubscriptionError('Flutterwave could not identify this payment', 422);
    payment = await prisma.payment.findFirst({
      where: { userId, paymentType: 'SUBSCRIPTION', providerReference: resolvedReference },
      select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
    });
  }

  if (!payment) {
    throw new SeekerSubscriptionError('Subscription payment record not found', 404);
  }
  if (!['FLUTTERWAVE', 'PAYSTACK'].includes(payment.provider)) {
    throw new SeekerSubscriptionError('Unsupported subscription payment provider', 422);
  }

  const subscription = payment.subscription ?? (payment.subscriptionId
    ? await prisma.subscription.findUnique({ where: { id: payment.subscriptionId }, select: subscriptionSelect })
    : null);
  if (!subscription || subscription.id !== payment.subscriptionId || subscription.userId !== userId || payment.userId !== userId) {
    console.warn('Subscription payment binding mismatch', { paymentId: payment.id, reason: 'user_subscription_binding' });
    throw new SeekerSubscriptionError('This payment is not linked to your subscription', 409);
  }
  const additionalSuccessfulTransaction = payment.status === 'SUCCESSFUL'
    && payment.provider === 'FLUTTERWAVE'
    && Boolean(payment.transactionId && transactionId)
    && String(payment.transactionId) !== String(transactionId);
  if (payment.transactionId && transactionId
    && String(payment.transactionId) !== String(transactionId)
    && !additionalSuccessfulTransaction) {
    throw new SeekerSubscriptionError('The transaction ID does not match this payment', 409);
  }
  const storedMetadata = payment.metadata ?? {};
  if ((storedMetadata.userId && String(storedMetadata.userId) !== userId)
    || (storedMetadata.planId && String(storedMetadata.planId) !== subscription.planId)
    || (storedMetadata.subscriptionId && String(storedMetadata.subscriptionId) !== subscription.id)
    || (storedMetadata.planKey && subscription.plan?.key && String(storedMetadata.planKey) !== subscription.plan.key)) {
    console.warn('Subscription payment binding mismatch', { paymentId: payment.id, reason: 'stored_metadata_binding' });
    throw new SeekerSubscriptionError('This payment is not linked to your subscription', 409);
  }

  if (payment.status === 'SUCCESSFUL' && !additionalSuccessfulTransaction) {
    return {
      payment: serializePayment(payment),
      subscription: subscription ? serializeSubscription(subscription) : null,
      alreadyVerified: true,
      ...(payment.metadata?.manualReviewRequired ? { manualReviewRequired: true } : {}),
    };
  }
  if (!recordCancelledPaymentForReview
    && !isAbandonedTerminalPayment(payment)
    && returnProviderFailure && payment.status === 'FAILED' && subscription.status === 'FAILED') {
    return { payment: serializePayment(payment), subscription: serializeSubscription(subscription), failed: true };
  }
  if (!recordCancelledPaymentForReview
    && !isAbandonedTerminalPayment(payment)
    && payment.status === 'FAILED'
    && subscription.status === 'CANCELLED'
    && ['cancelled', 'canceled'].includes(String(payment.metadata?.providerStatus ?? '').toLowerCase())) {
    return {
      payment: serializePayment(payment),
      subscription: serializeSubscription(subscription),
      failed: true,
      cancelled: true,
      failureType: 'cancelled',
    };
  }
  if (!recordCancelledPaymentForReview
    && !isAbandonedTerminalPayment(payment)
    && payment.status === 'CANCELLED' && subscription.status === 'CANCELLED') {
    return { payment: serializePayment(payment), subscription: serializeSubscription(subscription), cancelled: true, failureType: 'cancelled' };
  }
  if (!recordCancelledPaymentForReview
    && !isAbandonedTerminalPayment(payment)
    && returnFailureState && payment.status === 'FAILED' && subscription.status === 'FAILED') {
    return {
      payment: serializePayment(payment),
      subscription: serializeSubscription(subscription),
      failed: true,
      failureType: payment.metadata?.providerStatus === 'cancelled' ? 'cancelled' : 'failed',
    };
  }
  const paymentCanBeVerified = payment.status === 'PENDING'
    || payment.status === 'PROCESSING';
  const terminalPaymentForReview = (recordCancelledPaymentForReview
    && ((['CANCELLED', 'FAILED'].includes(payment.status) && subscription.status === payment.status)
      || (subscription.status === 'CANCELLED'
        && ['cancelled', 'canceled'].includes(String(payment.metadata?.providerStatus ?? '').toLowerCase()))))
    || (['FAILED', 'CANCELLED', 'PROCESSING'].includes(payment.status)
      && ['FAILED', 'CANCELLED'].includes(subscription.status)
      && payment.metadata?.localResolution === 'CHECKOUT_ABANDONED')
    || additionalSuccessfulTransaction;
  if ((!paymentCanBeVerified && !terminalPaymentForReview)
    || (!terminalPaymentForReview && subscription.status !== 'PENDING')) {
    throw new SeekerSubscriptionError('This payment is no longer awaiting verification', 409);
  }

  const markVerificationFailure = async ({ reason, providerStatus, resolvedTransactionId, metadata = {} }) => {
    const transitioned = await prisma.$transaction(async (transaction) => {
      const currentPayment = await transaction.payment.findUnique({ where: { id: payment.id }, select: { status: true, subscriptionId: true, metadata: true } });
      const locallyAbandonedTerminal = currentPayment?.metadata?.localResolution === 'CHECKOUT_ABANDONED';
      const canTransitionPayment = ['PENDING', 'PROCESSING'].includes(currentPayment?.status)
        || (locallyAbandonedTerminal && ['FAILED', 'CANCELLED'].includes(currentPayment?.status));
      if (!canTransitionPayment) return false;
      let currentSubscriptionStatus = null;
      if (currentPayment.subscriptionId) {
        const currentSubscription = await transaction.subscription.findUnique({
          where: { id: currentPayment.subscriptionId },
          select: { status: true },
        });
        currentSubscriptionStatus = currentSubscription?.status ?? null;
        if (currentSubscriptionStatus !== 'PENDING'
            && !(locallyAbandonedTerminal && ['FAILED', 'CANCELLED'].includes(currentSubscriptionStatus))) return false;
      }

      const cancelled = ['cancelled', 'canceled'].includes(String(providerStatus ?? '').toLowerCase());
      const terminalPaymentStatus = cancelled && payment.provider !== 'FLUTTERWAVE'
        ? 'CANCELLED'
        : 'FAILED';
      const terminalSubscriptionStatus = cancelled ? 'CANCELLED' : 'FAILED';
      const updatedPayment = await transaction.payment.updateMany({
        where: { id: payment.id, status: currentPayment.status },
        data: {
          status: terminalPaymentStatus,
          ...(resolvedTransactionId ? { transactionId: resolvedTransactionId } : {}),
          verifiedAt: new Date(),
          metadata: {
            ...(currentPayment.metadata ?? {}),
            ...metadata,
            verificationFailure: reason,
            ...(providerStatus ? { providerStatus } : {}),
            localResolution: null,
            cancellationProviderReconciliationPending: false,
            reconciliationLeaseUntil: null,
            reconciliationNextRetryAt: null,
            reconciliationAutoPaused: false,
            ...appendSubscriptionReconciliationEvent(currentPayment.metadata, {
              event: cancelled ? 'PAYMENT_PROVIDER_CANCELLED' : 'PAYMENT_PROVIDER_FAILED',
              providerStatus,
              reason,
            }),
          },
        },
      });
      if (updatedPayment.count !== 1) return false;

      if (currentPayment.subscriptionId && currentSubscriptionStatus === 'PENDING') {
        const updatedSubscription = await transaction.subscription.updateMany({
          where: { id: currentPayment.subscriptionId, status: 'PENDING' },
          data: {
            status: terminalSubscriptionStatus,
            ...(cancelled ? { cancelledAt: new Date(), cancellationReason: 'PROVIDER_CANCELLED_CHECKOUT' } : {}),
          },
        });
        if (updatedSubscription.count !== 1) throw new SeekerSubscriptionError('Subscription verification state changed during processing', 409);
        await recordSubscriptionEvent({
          subscriptionId: currentPayment.subscriptionId,
          eventType: cancelled ? 'CANCELLED' : 'PAYMENT_FAILED',
          providerReference: payment.providerReference,
          metadata: { reason, ...(resolvedTransactionId ? { transactionId: resolvedTransactionId } : {}), ...(providerStatus ? { providerStatus } : {}) },
        }, transaction);
      }
      return true;
    });

    if (transitioned
      && payment.subscriptionId
      && !['cancelled', 'canceled'].includes(String(providerStatus ?? '').toLowerCase())) {
      await notifySubscriptionPaymentFailure({ userId, subscriptionId: payment.subscriptionId, paymentId: payment.id, planName: payment.subscription?.plan?.displayName });
    }
    return transitioned;
  };

  const recordSuccessfulSubscriptionMismatch = async ({ providerStatus, resolvedTransactionId, mismatch }) => prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`
      SELECT "id"
      FROM "User"
      WHERE "id" = ${userId}
      FOR UPDATE
    `;
    const currentPayment = await transaction.payment.findUnique({
      where: { id: payment.id },
      select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
    });
    if (!currentPayment
      || currentPayment.userId !== userId
      || currentPayment.subscriptionId !== subscription.id
      || currentPayment.providerReference !== payment.providerReference
      || !['PENDING', 'PROCESSING', 'FAILED', 'CANCELLED', 'SUCCESSFUL'].includes(currentPayment.status)) {
      throw new SeekerSubscriptionError('Subscription payment state changed during reconciliation', 409);
    }

    const existingMismatches = sanitizePaymentVerificationMismatches(currentPayment.metadata);
    const verificationMismatches = sanitizePaymentVerificationMismatches({
      verificationMismatches: [...existingMismatches, mismatch],
    });
    const additionalProviderTransactionIds = [...new Set([
      ...(Array.isArray(currentPayment.metadata?.additionalProviderTransactionIds)
        ? currentPayment.metadata.additionalProviderTransactionIds.filter((id) => typeof id === 'string' && /^\d+$/.test(id))
        : []),
      ...(currentPayment.transactionId && currentPayment.transactionId !== resolvedTransactionId
        ? [String(resolvedTransactionId)]
        : []),
    ])];
    const manualReviewReasons = [...new Set([
      ...(Array.isArray(currentPayment.metadata?.manualReviewReasons)
        ? currentPayment.metadata.manualReviewReasons.filter((reason) => typeof reason === 'string')
        : []),
      'PROVIDER_SUCCESS_DETAILS_MISMATCH',
      ...(currentPayment.transactionId && currentPayment.transactionId !== resolvedTransactionId
        ? ['MULTIPLE_PROVIDER_SUCCESSES']
        : []),
    ])];
    const updated = await transaction.payment.updateMany({
      where: { id: currentPayment.id, status: currentPayment.status },
      data: {
        status: 'SUCCESSFUL',
        transactionId: currentPayment.transactionId ?? String(resolvedTransactionId),
        verifiedAt: currentPayment.verifiedAt ?? new Date(),
        metadata: {
          ...(currentPayment.metadata ?? {}),
          providerStatus,
          providerTransactionId: currentPayment.transactionId ?? String(resolvedTransactionId),
          verificationFailure: mismatch.reason,
          verificationMismatch: mismatch,
          verificationMismatches,
          additionalProviderTransactionIds,
          cancellationProviderReconciliationPending: false,
          manualReviewRequired: true,
          manualReviewReason: 'PROVIDER_SUCCESS_DETAILS_MISMATCH',
          manualReviewReasons,
          localResolution: null,
        },
      },
    });
    if (updated.count !== 1) throw new SeekerSubscriptionError('Subscription payment state changed during reconciliation', 409);
    const reviewedPayment = await transaction.payment.findUnique({
      where: { id: currentPayment.id },
      select: paymentSelect,
    });
    await recordSubscriptionEvent({
      subscriptionId: currentPayment.subscriptionId,
      eventType: 'PAYMENT_SUCCESSFUL',
      providerReference: payment.providerReference,
      metadata: {
        paymentId: currentPayment.id,
        transactionId: String(resolvedTransactionId),
        manualReviewRequired: true,
        reason: 'PROVIDER_SUCCESS_DETAILS_MISMATCH',
        verificationMismatch: mismatch,
      },
    }, transaction);
    return {
      payment: serializePayment(reviewedPayment),
      subscription: serializeSubscription(currentPayment.subscription),
      manualReviewRequired: true,
      alreadyVerified: currentPayment.status === 'SUCCESSFUL',
    };
  });

  const resolvedTransactionId = transactionId ?? payment.transactionId;
  if (payment.provider === 'FLUTTERWAVE' && !resolvedTransactionId) {
    const shouldLookupByReference = forceReferenceLookup
      || (payment.status === 'PENDING' || payment.status === 'PROCESSING'
        ? payment.metadata?.cancellationProviderReconciliationPending === true || isFlutterwaveCheckoutExpired(payment)
        : terminalPaymentForReview);
    if (!shouldLookupByReference) {
      return { payment: serializePayment(payment), subscription: serializeSubscription(subscription), alreadyVerified: false, pending: true };
    }
    let transactionIds;
    let referenceSearch;
    let lookupStartedAt;
    try {
      const claimed = await recordSubscriptionPaymentReconciliationAttempt(payment, {
        force: forceReconciliation || forceRetry,
        forcePaused: forceReconciliation,
      });
      if (!claimed) {
        return {
          payment: serializePayment(payment),
          subscription: serializeSubscription(subscription),
          pending: true,
        };
      }
      payment = { ...payment, status: claimed.status, metadata: claimed.metadata };
      lookupStartedAt = new Date();
      referenceSearch = await getFlutterwaveTransactionsForSubscriptionPayment(payment);
      transactionIds = referenceSearch.transactionIds;
      if (!transactionIds.length) {
        const graceDeadline = checkoutAbandonmentGraceDeadline(payment);
        const lookupStartedBeforeDeadline = lookupStartedAt.getTime() < graceDeadline;
        const retryDelayMs = getSubscriptionReconciliationRetryDelay(
          Number(payment.metadata?.reconciliationAttemptCount) || 1,
          0,
          'INCONCLUSIVE',
          true,
        );
        const minimumRetryAt = Date.now() + retryDelayMs;
        const nextRetryAt = referenceSearch.searchComplete && lookupStartedBeforeDeadline
          ? new Date(Number.isFinite(graceDeadline)
            ? Math.max(graceDeadline, minimumRetryAt)
            : minimumRetryAt).toISOString()
          : referenceSearch.searchComplete && graceDeadline > Date.now()
            ? new Date(graceDeadline).toISOString()
            : undefined;
        await recordSubscriptionPaymentReconciliationOutcome(payment, {
          operation: referenceSearch.operation,
          searchCursor: referenceSearch.searchCursor,
          searchComplete: referenceSearch.searchComplete,
          emptyResult: true,
          lookupStartedAt,
          nextRetryAt,
        });
      } else {
        await recordSubscriptionPaymentReconciliationOutcome(payment, {
          operation: referenceSearch.operation,
          searchCursor: referenceSearch.searchCursor,
          searchComplete: referenceSearch.searchComplete,
          lookupStartedAt,
        });
      }
    } catch (error) {
      await recordSubscriptionPaymentReconciliationError(
        payment,
        error,
        'SUBSCRIPTION_REFERENCE_LOOKUP',
      );
      throw createSubscriptionReconciliationUnavailableError(error, 'SUBSCRIPTION_REFERENCE_LOOKUP');
    }
    if (transactionIds.length && !referenceSearch.searchComplete) {
      return {
        payment: serializePayment(payment),
        subscription: serializeSubscription(subscription),
        pending: true,
        locallyAbandoned: isLocallyAbandonedWithoutProviderPending(payment),
      };
    }
    if (transactionIds.length) {
      let selectedTransactionId = transactionIds[0];
      let successfulTransactionIds = [];
      if (transactionIds.length > 1) {
        const verifiedTransactions = [];
        try {
          for (const candidateId of transactionIds) {
            const candidate = await verifyFlutterwaveTransaction(candidateId);
            const candidateReference = String(candidate?.tx_ref || candidate?.reference || '');
            const candidateIdFromProvider = String(candidate?.id ?? candidate?.transaction_id ?? '');
            if (candidateReference !== payment.providerReference || candidateIdFromProvider !== candidateId) {
              throw new SeekerSubscriptionError('Flutterwave returned a transaction that does not match this payment', 422);
            }
            verifiedTransactions.push({
              id: candidateId,
              status: String(candidate?.status ?? '').toLowerCase(),
            });
          }
        } catch (error) {
          await recordSubscriptionPaymentReconciliationError(
            payment,
            error,
            'SUBSCRIPTION_TRANSACTION_VERIFY',
          );
          if (error instanceof SeekerSubscriptionError) throw error;
          throw createSubscriptionReconciliationUnavailableError(error, 'SUBSCRIPTION_TRANSACTION_VERIFY');
        }
        successfulTransactionIds = verifiedTransactions
          .filter((candidate) => candidate.status === 'successful')
          .map((candidate) => candidate.id);
        const definitiveUnsuccessfulStatuses = ['failed', 'cancelled', 'canceled', 'expired'];
        const selected = verifiedTransactions.find((candidate) => candidate.status === 'successful')
          ?? verifiedTransactions.find((candidate) => ['pending', 'processing', 'queued', 'incomplete'].includes(candidate.status))
          ?? verifiedTransactions.find((candidate) => !definitiveUnsuccessfulStatuses.includes(candidate.status))
          ?? verifiedTransactions[verifiedTransactions.length - 1];
        selectedTransactionId = selected.id;
      }

      const result = await verifySeekerSubscriptionPayment({
        userId,
        providerReference,
        transactionId: selectedTransactionId,
        returnProviderFailure,
        returnFailureState,
        recordCancelledPaymentForReview,
      });
      if (successfulTransactionIds.length > 1 && result.payment.status === 'SUCCESSFUL') {
        const paymentWithReview = await recordAdditionalFlutterwaveSubscriptionSuccesses({
          paymentId: payment.id,
          primaryTransactionId: result.payment.transactionId,
          additionalTransactionIds: successfulTransactionIds.filter((id) => id !== result.payment.transactionId),
        });
        if (!paymentWithReview) {
          throw new SeekerSubscriptionError('Payment changed while recording additional provider transactions', 409);
        }
        await createNotification({
          recipientUserId: userId,
          type: 'ALERT',
          category: 'PAYMENT',
          eventKey: `subscription:payment-manual-review:${payment.id}`,
          title: 'Additional subscription payment needs review',
          message: 'Flutterwave confirmed more than one successful transaction for this subscription reference. Your subscription access is protected against duplicate activation; the additional charge requires review.',
          link: '/seeker/payments',
        }).catch(() => undefined);
        return {
          ...result,
          payment: serializePayment(paymentWithReview),
          manualReviewRequired: true,
        };
      }
      return result;
    }
    const now = new Date();
    if (!referenceSearch.searchComplete) {
      return {
        payment: serializePayment(payment),
        subscription: serializeSubscription(subscription),
        pending: true,
        locallyAbandoned: isLocallyAbandonedWithoutProviderPending(payment),
        failureType: isLocallyAbandonedWithoutProviderPending(payment) ? 'abandoned' : undefined,
      };
    }
    if (isFlutterwaveCheckoutExpired(payment, now)) {
      const transitioned = await resolveAbandonedSubscriptionCheckout(payment, userId, now, lookupStartedAt);
      if (transitioned) {
        const checkoutExpiresAt = Date.parse(payment.metadata?.checkoutExpiresAt)
          || payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS;
        const abandonmentGraceElapsedAt = new Date(checkoutAbandonmentGraceDeadline(payment)).toISOString();
        const checkoutSessionExpiredAt = checkoutExpiresAt <= now.getTime()
          ? payment.metadata?.checkoutSessionExpiredAt ?? new Date(checkoutExpiresAt).toISOString()
          : payment.metadata?.checkoutSessionExpiredAt;
        return {
          payment: serializePayment({
            ...payment,
            status: 'FAILED',
            metadata: {
              ...(payment.metadata ?? {}),
              localResolution: 'CHECKOUT_ABANDONED',
              localResolutionAt: now.toISOString(),
              localResolutionReason: 'checkout_expired_no_provider_transaction',
              providerLookupResult: 'EMPTY',
              reconciliationLastLookupStartedAt: lookupStartedAt.toISOString(),
              abandonmentGraceElapsedAt,
              ...(checkoutSessionExpiredAt ? { checkoutSessionExpiredAt } : {}),
              reconciliationSearchCompleteAt: now.toISOString(),
              cancellationProviderReconciliationPending: false,
            },
          }),
          subscription: serializeSubscription({ ...subscription, status: 'FAILED' }),
          pending: false,
          failed: true,
          locallyAbandoned: false,
          failureType: 'failed',
        };
      }
      const currentPayment = await prisma.payment.findUnique({
        where: { id: payment.id },
        select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
      });
      if (currentPayment?.status === 'SUCCESSFUL') {
        return {
          payment: serializePayment(currentPayment),
          subscription: serializeSubscription(currentPayment.subscription),
          alreadyVerified: true,
        };
      }
    }
    const checkoutExpiresAt = Date.parse(payment.metadata?.checkoutExpiresAt)
      || payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS;
    const checkoutExpired = checkoutExpiresAt <= now.getTime();
    const currentPaymentBeforeUpdate = await prisma.payment.findUnique({
      where: { id: payment.id },
      select: { metadata: true },
    });
    await prisma.payment.updateMany({
      where: { id: payment.id, status: payment.status },
      data: {
        status: ['PENDING', 'PROCESSING'].includes(payment.status) ? 'PROCESSING' : payment.status,
        metadata: {
          ...(currentPaymentBeforeUpdate?.metadata ?? payment.metadata ?? {}),
          ...(checkoutExpired ? { checkoutSessionExpiredAt: payment.metadata?.checkoutSessionExpiredAt ?? now.toISOString() } : {}),
          reconciliationLastCheckedAt: now.toISOString(),
        },
      },
    });
    const currentPayment = await prisma.payment.findUnique({
      where: { id: payment.id },
      select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
    });
    return {
      payment: serializePayment(currentPayment ?? { ...payment, status: 'PROCESSING' }),
      subscription: serializeSubscription(currentPayment?.subscription ?? subscription),
      alreadyVerified: false,
      pending: ['PENDING', 'PROCESSING'].includes(currentPayment?.status ?? payment.status),
      ...(currentPayment?.status === 'FAILED' ? { failed: true } : {}),
      ...(isLocallyAbandonedWithoutProviderPending(currentPayment ?? payment)
        ? { locallyAbandoned: true, failureType: 'abandoned' }
        : {}),
    };
  }
  if (resolvedTransactionId && !/^[0-9]+$/.test(String(resolvedTransactionId))) {
    throw new SeekerSubscriptionError('A valid provider transaction ID is required', 400);
  }

  if (!providerPayment) {
    try {
      if (payment.provider === 'FLUTTERWAVE') {
        const claimed = await recordSubscriptionPaymentReconciliationAttempt(payment, {
          force: forceReconciliation || forceRetry || Boolean(resolvedTransactionId),
          forcePaused: forceReconciliation,
          normalizeLegacyTerminal: !resolvedTransactionId,
        });
        if (!claimed) {
          return {
            payment: serializePayment(payment),
            subscription: serializeSubscription(subscription),
            pending: true,
          };
        }
        payment = { ...payment, status: claimed.status, metadata: claimed.metadata };
      }
      providerPayment = payment.provider === 'PAYSTACK'
        ? await verifyPaystackTransaction(payment.providerReference)
        : await verifyFlutterwaveTransaction(String(resolvedTransactionId));
    } catch (error) {
      if (payment.provider === 'FLUTTERWAVE') {
        await recordSubscriptionPaymentReconciliationError(
          payment,
          error,
          'SUBSCRIPTION_TRANSACTION_VERIFY',
        );
      }
      if (payment.provider === 'FLUTTERWAVE') {
        throw createSubscriptionReconciliationUnavailableError(error, 'SUBSCRIPTION_TRANSACTION_VERIFY');
      }
      throw new SeekerSubscriptionError('Payment confirmation is temporarily unavailable. Please check again shortly.', 503);
    }
  }

  if (payment.provider === 'FLUTTERWAVE') {
    await recordSubscriptionPaymentReconciliationOutcome(payment, {
      operation: 'SUBSCRIPTION_TRANSACTION_VERIFY',
      providerStatus: typeof providerPayment.status === 'string'
        ? providerPayment.status.toLowerCase()
        : undefined,
    });
  }

  const txRef = String(payment.provider === 'PAYSTACK'
    ? providerPayment.reference ?? ''
    : providerPayment.tx_ref || providerPayment.reference || '');
  const returnedTransactionId = payment.provider === 'PAYSTACK'
    ? providerPayment.id
    : providerPayment.id ?? providerPayment.transaction_id ?? providerPayment.flw_ref;
  if (txRef !== payment.providerReference) {
    console.warn('Subscription payment verification mismatch', { paymentId: payment.id, reason: 'provider_reference_mismatch' });
    if (payment.provider === 'FLUTTERWAVE') {
      await recordSubscriptionPaymentReconciliationError(
        payment,
        new SeekerSubscriptionError('Provider reference mismatch', 422),
        'SUBSCRIPTION_TRANSACTION_VERIFY',
      );
    }
    throw new SeekerSubscriptionError('The payment provider could not match this transaction to the payment', 422);
  }
  if (resolvedTransactionId && returnedTransactionId !== undefined && String(returnedTransactionId) !== String(resolvedTransactionId)) {
    console.warn('Subscription payment verification mismatch', { paymentId: payment.id, reason: 'transaction_id_mismatch' });
    if (payment.provider === 'FLUTTERWAVE') {
      await recordSubscriptionPaymentReconciliationError(
        payment,
        new SeekerSubscriptionError('Provider transaction ID mismatch', 422),
        'SUBSCRIPTION_TRANSACTION_VERIFY',
      );
    }
    throw new SeekerSubscriptionError('The payment provider could not match this transaction to the payment', 422);
  }
  if (payment.provider === 'FLUTTERWAVE'
    && (!/^\d+$/.test(String(returnedTransactionId ?? ''))
      || String(returnedTransactionId) !== String(resolvedTransactionId))) {
    console.warn('Subscription payment verification mismatch', { paymentId: payment.id, reason: 'transaction_id_mismatch' });
    await recordSubscriptionPaymentReconciliationError(
      payment,
      new SeekerSubscriptionError('Provider transaction ID mismatch', 422),
      'SUBSCRIPTION_TRANSACTION_VERIFY',
    );
    throw new SeekerSubscriptionError('The payment provider could not match this transaction to the payment', 422);
  }
  if (payment.provider === 'PAYSTACK'
    && (returnedTransactionId === undefined || !/^\d+$/.test(String(returnedTransactionId)))) {
    throw new SeekerSubscriptionError('Paystack returned an invalid transaction identifier', 422);
  }

  const providerStatus = String(providerPayment.status ?? '').toLowerCase();
  const normalizedProviderStatus = payment.provider === 'PAYSTACK' && providerStatus === 'success'
    ? 'successful'
    : providerStatus;
  if (additionalSuccessfulTransaction && normalizedProviderStatus !== 'successful') {
    return {
      payment: serializePayment(payment),
      subscription: serializeSubscription(subscription),
      alreadyVerified: true,
    };
  }
  const preserveUnresolvedProviderObservation = async () => {
    const observedPayment = await recordSubscriptionPaymentReconciliationOutcome(payment, {
      operation: 'SUBSCRIPTION_TRANSACTION_VERIFY',
      providerStatus,
      ...(payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
        ? { searchComplete: false, status: 'PROCESSING' }
        : {}),
    });
    if (!observedPayment) throw new SeekerSubscriptionError('Subscription payment record not found', 404);
    return observedPayment;
  };
  if (['pending', 'processing', 'queued', 'incomplete'].includes(normalizedProviderStatus)) {
    const observedPayment = await preserveUnresolvedProviderObservation();
    return { payment: serializePayment(observedPayment), subscription: serializeSubscription(subscription), alreadyVerified: false, pending: true };
  }
  if (normalizedProviderStatus !== 'successful'
    && !['failed', 'cancelled', 'canceled', 'expired', ...(payment.provider === 'PAYSTACK' ? ['abandoned'] : [])].includes(normalizedProviderStatus)) {
    const observedPayment = await preserveUnresolvedProviderObservation();
    return { payment: serializePayment(observedPayment), subscription: serializeSubscription(subscription), alreadyVerified: false, pending: true };
  }
  if (normalizedProviderStatus !== 'successful') {
    const verificationFailure = ['cancelled', 'canceled'].includes(providerStatus)
      ? 'provider_payment_cancelled'
      : normalizedProviderStatus === 'expired'
        ? 'provider_payment_expired'
        : 'provider_payment_not_successful';
    const transitioned = await markVerificationFailure({
      reason: verificationFailure,
      providerStatus,
      resolvedTransactionId: String(returnedTransactionId ?? resolvedTransactionId),
    });
    if (returnProviderFailure || returnFailureState) {
      if (transitioned) {
        const cancelled = ['cancelled', 'canceled'].includes(providerStatus);
        const terminalStatus = cancelled && payment.provider !== 'FLUTTERWAVE' ? 'CANCELLED' : 'FAILED';
        return {
          payment: serializePayment({ ...payment, status: terminalStatus, transactionId: String(returnedTransactionId ?? resolvedTransactionId) }),
          subscription: serializeSubscription({
            ...subscription,
            status: cancelled ? 'CANCELLED' : terminalStatus,
            ...(cancelled ? { cancelledAt: new Date(), cancellationReason: 'PROVIDER_CANCELLED_CHECKOUT' } : {}),
          }),
          ...(cancelled ? { cancelled: true } : { failed: true }),
          ...(returnFailureState ? { failureType: cancelled ? 'cancelled' : 'failed' } : {}),
        };
      }
      const currentPayment = await prisma.payment.findUnique({
        where: { id: payment.id },
        select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
      });
      const currentSubscription = currentPayment?.subscription;
      if (currentPayment?.status === 'SUCCESSFUL' && currentSubscription?.status === 'ACTIVE') {
        return { payment: serializePayment(currentPayment), subscription: serializeSubscription(currentSubscription), alreadyVerified: true };
      }
      const currentWasCancelled = currentPayment?.status === 'FAILED'
        && currentSubscription?.status === 'CANCELLED'
        && ['cancelled', 'canceled'].includes(String(currentPayment.metadata?.providerStatus ?? '').toLowerCase());
      if (currentWasCancelled
        || ['FAILED', 'CANCELLED'].includes(currentPayment?.status)
        && currentSubscription?.status === currentPayment.status) {
        return {
          payment: serializePayment(currentPayment),
          subscription: serializeSubscription(currentSubscription),
          ...(currentWasCancelled || currentPayment.status === 'CANCELLED' ? { cancelled: true } : { failed: true }),
          ...(returnFailureState ? { failureType: currentWasCancelled || currentPayment.status === 'CANCELLED' ? 'cancelled' : 'failed' } : {}),
        };
      }
      return {
        payment: serializePayment(currentPayment ?? payment),
        subscription: currentSubscription ? serializeSubscription(currentSubscription) : serializeSubscription(subscription),
        pending: true,
      };
    }
    throw new SeekerSubscriptionError('The payment provider could not confirm a successful payment', 422);
  }

  const providerAmount = String(providerPayment.amount ?? providerPayment.amount_paid ?? '0');
  const currency = normalizeCurrency(providerPayment.currency);
  const providerTransactionId = String(returnedTransactionId ?? resolvedTransactionId ?? '');
  const providerMetadata = providerPayment.meta ?? providerPayment.metadata;
  const expectedPlanKey = subscription.plan?.key;
  const providerCustomerEmail = providerPayment.customer?.email;
  const expectedCustomerEmail = String(storedMetadata.customerEmail ?? (await prisma.user.findUnique({ where: { id: userId }, select: { email: true } }))?.email ?? '').trim().toLowerCase();
  const providerCustomerEmailNormalized = String(providerCustomerEmail ?? '').trim().toLowerCase();
  let amountMatches = false;
  try {
    const amount = payment.provider === 'PAYSTACK'
      ? /^\d+$/.test(providerAmount) ? new Prisma.Decimal(providerAmount).dividedBy(100) : new Prisma.Decimal(-1)
      : new Prisma.Decimal(providerAmount);
    amountMatches = amount.eq(new Prisma.Decimal(String(payment.amount)));
  } catch {
    amountMatches = false;
  }

  const metadataMatches = !providerMetadata || typeof providerMetadata !== 'object'
    || ((providerMetadata.userId === undefined || String(providerMetadata.userId) === userId)
      && (providerMetadata.planId === undefined || String(providerMetadata.planId) === subscription.planId)
      && (providerMetadata.subscriptionId === undefined || String(providerMetadata.subscriptionId) === subscription.id)
      && (providerMetadata.planKey === undefined || !expectedPlanKey || String(providerMetadata.planKey) === expectedPlanKey));
  const customerMatches = !providerCustomerEmailNormalized || !expectedCustomerEmail || providerCustomerEmailNormalized === expectedCustomerEmail;
  const subscriptionSnapshotMatches = (!subscription.priceSnapshot || new Prisma.Decimal(String(subscription.priceSnapshot)).eq(new Prisma.Decimal(String(payment.amount))))
    && (!subscription.currencySnapshot || normalizeCurrency(subscription.currencySnapshot) === normalizeCurrency(payment.currency));

  if (!amountMatches || currency !== normalizeCurrency(payment.currency) || !metadataMatches || !customerMatches || !subscriptionSnapshotMatches) {
    const reason = !amountMatches ? 'amount_mismatch'
      : currency !== normalizeCurrency(payment.currency) ? 'currency_mismatch'
        : !customerMatches ? 'customer_mismatch'
          : !metadataMatches ? 'provider_metadata_mismatch'
            : 'subscription_snapshot_mismatch';
    console.warn('Subscription payment verification mismatch', { paymentId: payment.id, reason });
    if (payment.provider === 'FLUTTERWAVE') {
      const mismatch = createPaymentVerificationMismatch({
        reason,
        providerReference: payment.providerReference,
        transactionId: providerTransactionId,
        providerStatus,
        expectedAmount: String(payment.amount),
        actualAmount: String(providerAmount ?? ''),
        expectedCurrency: normalizeCurrency(payment.currency),
        actualCurrency: currency,
      });
      const reviewedPayment = await recordSuccessfulSubscriptionMismatch({
        providerStatus,
        resolvedTransactionId: providerTransactionId,
        mismatch,
      });
      await createNotification({
        recipientUserId: userId,
        type: 'ALERT',
        category: 'PAYMENT',
        eventKey: `subscription:payment-verification-mismatch:${payment.id}`,
        title: 'Subscription payment requires review',
        message: 'Flutterwave confirmed a successful transaction, but its details do not match the saved subscription payment. Access was not activated; do not make another payment until this is reviewed.',
        link: '/seeker/subscription',
      }).catch(() => undefined);
      return reviewedPayment;
    }
    await markVerificationFailure({
      reason,
      providerStatus,
      resolvedTransactionId: providerTransactionId,
      metadata: {
        ...(currency !== normalizeCurrency(payment.currency) ? { providerCurrency: currency, expectedCurrency: payment.currency } : {}),
        ...(providerCustomerEmailNormalized && !customerMatches ? { customerEmailMismatch: true } : {}),
      },
    });
    throw new SeekerSubscriptionError('Payment details did not match this subscription', 422);
  }

  if (additionalSuccessfulTransaction) {
    const paymentWithReview = await recordAdditionalFlutterwaveSubscriptionSuccesses({
      paymentId: payment.id,
      primaryTransactionId: payment.transactionId,
      additionalTransactionIds: [providerTransactionId],
    });
    if (!paymentWithReview) {
      throw new SeekerSubscriptionError('Payment changed while recording the additional provider transaction', 409);
    }
    await createNotification({
      recipientUserId: userId,
      type: 'ALERT',
      category: 'PAYMENT',
      eventKey: `subscription:payment-manual-review:${payment.id}`,
      title: 'Additional subscription payment needs review',
      message: 'Flutterwave confirmed more than one successful transaction for this subscription reference. Your subscription access is protected against duplicate activation; the additional charge requires review.',
      link: '/seeker/payments',
    }).catch(() => undefined);
    return {
      payment: serializePayment(paymentWithReview),
      subscription: serializeSubscription(subscription),
      alreadyVerified: true,
      manualReviewRequired: true,
    };
  }

  const reconciliationResult = await prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`
      SELECT "id"
      FROM "User"
      WHERE "id" = ${userId}
      FOR UPDATE
    `;
    const currentPayment = await transaction.payment.findUnique({ where: { id: payment.id }, select: { ...paymentSelect, subscription: { select: subscriptionSelect } } });

    if (!currentPayment) throw new SeekerSubscriptionError('Subscription payment record not found', 404);
    if (currentPayment.status === 'SUCCESSFUL') {
      const subscription = currentPayment.subscription ?? await transaction.subscription.findUnique({ where: { id: currentPayment.subscriptionId }, select: subscriptionSelect });
      return {
        payment: serializePayment(currentPayment),
        subscription: subscription ? serializeSubscription(subscription) : null,
        alreadyVerified: true,
        ...(currentPayment.metadata?.manualReviewRequired ? { manualReviewRequired: true } : {}),
      };
    }
    if (terminalPaymentForReview
      && currentPayment.status === payment.status
      && currentPayment.subscription?.status === subscription.status
      && currentPayment.userId === userId
      && currentPayment.subscriptionId === subscription.id
      && currentPayment.subscription?.userId === userId
      && currentPayment.subscription?.planId === subscription.planId
      && currentPayment.providerReference === payment.providerReference
      && new Prisma.Decimal(String(currentPayment.amount)).eq(new Prisma.Decimal(String(payment.amount)))
      && normalizeCurrency(currentPayment.currency) === normalizeCurrency(payment.currency)) {
      const reviewedPayment = await transaction.payment.updateMany({
        where: { id: currentPayment.id, status: currentPayment.status },
        data: {
          status: 'SUCCESSFUL',
          transactionId: providerTransactionId,
          verifiedAt: new Date(),
          metadata: {
            ...(currentPayment.metadata ?? {}),
            providerStatus,
            verifiedAt: new Date().toISOString(),
            localResolution: null,
            manualReviewRequired: true,
            cancellationProviderReconciliationPending: false,
            manualReviewReason: currentPayment.subscription?.status === 'CANCELLED'
              ? 'PAYMENT_CONFIRMED_AFTER_SUBSCRIPTION_CANCELLATION'
              : 'PAYMENT_CONFIRMED_AFTER_SUBSCRIPTION_FAILURE',
          },
        },
      });
      if (reviewedPayment.count !== 1) {
        throw new SeekerSubscriptionError('Subscription payment state changed during reconciliation', 409);
      }
      const updatedPayment = await transaction.payment.findUnique({
        where: { id: currentPayment.id },
        select: paymentSelect,
      });
      await recordSubscriptionEvent({
        subscriptionId: currentPayment.subscriptionId,
        eventType: 'PAYMENT_SUCCESSFUL',
        providerReference: payment.providerReference,
        metadata: {
          paymentId: currentPayment.id,
          transactionId: providerTransactionId,
          amount: currentPayment.amount.toString(),
          currency: currentPayment.currency,
          manualReviewRequired: true,
          reason: currentPayment.subscription?.status === 'CANCELLED'
            ? 'PAYMENT_CONFIRMED_AFTER_SUBSCRIPTION_CANCELLATION'
            : 'PAYMENT_CONFIRMED_AFTER_SUBSCRIPTION_FAILURE',
        },
      }, transaction);
      return {
        payment: serializePayment(updatedPayment),
        subscription: serializeSubscription(currentPayment.subscription),
        alreadyVerified: false,
        manualReviewRequired: true,
      };
    }
    const currentPaymentCanBeVerified = ['PENDING', 'PROCESSING'].includes(currentPayment.status);
    if (!currentPaymentCanBeVerified
      || currentPayment.userId !== userId
      || currentPayment.subscriptionId !== subscription.id
      || currentPayment.subscription?.userId !== userId
      || currentPayment.subscription?.planId !== subscription.planId
      || currentPayment.providerReference !== payment.providerReference
      || !new Prisma.Decimal(String(currentPayment.amount)).eq(new Prisma.Decimal(String(payment.amount)))
      || normalizeCurrency(currentPayment.currency) !== normalizeCurrency(payment.currency)) {
      throw new SeekerSubscriptionError('Subscription payment state changed during verification', 409);
    }

    const activeSubscription = await getCurrentActiveSubscription(userId, transaction);
    if (activeSubscription && currentPayment.subscriptionId && activeSubscription.id !== currentPayment.subscriptionId) {
      const updatedPayment = await transaction.payment.update({
        where: { id: currentPayment.id },
        data: {
          status: 'SUCCESSFUL',
          transactionId: providerTransactionId,
          verifiedAt: new Date(),
          metadata: {
            ...(currentPayment.metadata ?? {}),
            providerStatus,
            verifiedAt: new Date().toISOString(),
            localResolution: null,
            cancellationProviderReconciliationPending: false,
            manualReviewRequired: true,
            manualReviewReason: 'PAYMENT_CONFIRMED_WHILE_ANOTHER_SUBSCRIPTION_IS_ACTIVE',
          },
        },
        select: paymentSelect,
      });
      await recordSubscriptionEvent({
        subscriptionId: currentPayment.subscriptionId,
        eventType: 'PAYMENT_SUCCESSFUL',
        providerReference: payment.providerReference,
        metadata: { paymentId: updatedPayment.id, transactionId: providerTransactionId, manualReviewRequired: true },
      }, transaction);
      return {
        payment: serializePayment(updatedPayment),
        subscription: serializeSubscription(currentPayment.subscription),
        alreadyVerified: false,
        manualReviewRequired: true,
      };
    }

    const activationTime = new Date();
    const endDate = addBillingInterval(activationTime, currentPayment.subscription?.billingIntervalSnapshot);
    const activated = await transaction.subscription.updateMany({
      where: { id: currentPayment.subscriptionId, status: 'PENDING' },
      data: {
        status: 'ACTIVE',
        startDate: activationTime,
        endDate,
      },
    });
    if (activated.count !== 1) {
      const racedPayment = await transaction.payment.findUnique({
        where: { id: currentPayment.id },
        select: { ...paymentSelect, subscription: { select: subscriptionSelect } },
      });
      if (racedPayment?.status === 'SUCCESSFUL'
        && racedPayment.subscription?.status === 'ACTIVE'
        && racedPayment.userId === userId
        && racedPayment.subscription.userId === userId) {
        return { payment: serializePayment(racedPayment), subscription: serializeSubscription(racedPayment.subscription), alreadyVerified: true };
      }
      throw new SeekerSubscriptionError('This subscription is no longer pending', 409);
    }

    const updatedPayment = await transaction.payment.update({
      where: { id: payment.id },
      data: {
        status: 'SUCCESSFUL',
        transactionId: providerTransactionId,
        verifiedAt: new Date(),
        metadata: {
          ...(currentPayment.metadata ?? {}),
          providerStatus,
          verifiedAt: new Date().toISOString(),
          localResolution: null,
          cancellationProviderReconciliationPending: false,
        },
      },
      select: paymentSelect,
    });

    const updatedSubscription = await transaction.subscription.findUnique({
      where: { id: currentPayment.subscriptionId },
      select: subscriptionSelect,
    });

    await recordSubscriptionEvent({ subscriptionId: updatedSubscription.id, eventType: 'PAYMENT_SUCCESSFUL', providerReference: payment.providerReference, metadata: { paymentId: updatedPayment.id, transactionId: providerTransactionId, amount: updatedPayment.amount.toString(), currency: updatedPayment.currency } }, transaction);
    await recordSubscriptionEvent({ subscriptionId: updatedSubscription.id, eventType: 'ACTIVATED', providerReference: payment.providerReference, metadata: { activatedAt: new Date().toISOString(), planId: updatedSubscription.planId } }, transaction);
    await createNotification({
      recipientUserId: userId,
      actorUserId: null,
      type: 'SUCCESS',
      category: 'SUBSCRIPTION',
      eventKey: `subscription:activated:${updatedSubscription.id}`,
      title: 'Subscription activated',
      message: `Your ${updatedSubscription.plan?.displayName ?? 'subscription'} is now active.`,
      link: '/seeker/payments',
    }, transaction).catch(() => undefined);

    return { payment: serializePayment(updatedPayment), subscription: serializeSubscription(updatedSubscription), alreadyVerified: false };
  });
  if (reconciliationResult.manualReviewRequired
    && reconciliationResult.payment?.status === 'SUCCESSFUL') {
    await createNotification({
      recipientUserId: userId,
      type: 'ALERT',
      category: 'PAYMENT',
      eventKey: `subscription:payment-late-success-review:${payment.id}`,
      title: 'Subscription payment requires review',
      message: 'The payment provider confirmed this payment after the subscription was no longer pending. Subscription access was not activated; an administrator must review the payment.',
      link: '/seeker/payments',
    }).catch(() => undefined);
  }
  return reconciliationResult;
};

export const processPendingSeekerSubscriptionReconciliation = async ({ batchSize = 25, now = new Date() } = {}) => {
  const limit = Number.isInteger(batchSize) ? Math.min(Math.max(batchSize, 1), 100) : 25;
  const activeCutoff = new Date(now.getTime() - 30 * 1000);
  const lookupCutoff = new Date(now.getTime() - FLUTTERWAVE_CHECKOUT_SESSION_MS - SUBSCRIPTION_ABANDONED_CHECKOUT_GRACE_MS);
  const candidateLimit = Math.min(limit * 10, 1000);
  const paymentWithSubscriptionSelect = {
    ...paymentSelect,
    subscription: { select: subscriptionSelect },
  };
  const pendingPayments = await prisma.payment.findMany({
    where: {
      paymentType: 'SUBSCRIPTION',
      provider: 'FLUTTERWAVE',
      status: { in: ['PENDING', 'PROCESSING'] },
      updatedAt: { lte: activeCutoff },
      OR: [
        { transactionId: { not: null } },
        { createdAt: { lte: lookupCutoff } },
        { metadata: { path: ['cancellationProviderReconciliationPending'], equals: true } },
        { metadata: { path: ['localResolution'], equals: 'CHECKOUT_ABANDONED' } },
      ],
    },
    orderBy: [{ updatedAt: 'asc' }, { createdAt: 'asc' }],
    take: candidateLimit,
    select: paymentWithSubscriptionSelect,
  });
  const legacyTerminalPaymentIds = await prisma.$queryRaw`
    SELECT "id"
    FROM "Payment"
    WHERE "paymentType" = 'SUBSCRIPTION'
      AND "provider" = 'FLUTTERWAVE'
      AND "status" IN ('FAILED', 'CANCELLED')
      AND "updatedAt" <= ${activeCutoff}
      AND "metadata"->>'localResolution' = 'CHECKOUT_ABANDONED'
      AND (
        "metadata"->>'providerLookupResult' IS DISTINCT FROM 'EMPTY'
        OR "metadata"->>'reconciliationSearchCompleteAt' IS NULL
        OR "metadata"->>'reconciliationLastLookupStartedAt' IS NULL
        OR "metadata"->>'abandonmentGraceElapsedAt' IS NULL
        OR COALESCE("metadata"->>'reconciliationSearchCompleteAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
        OR COALESCE("metadata"->>'reconciliationLastLookupStartedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
        OR COALESCE("metadata"->>'abandonmentGraceElapsedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
        OR "metadata"->>'reconciliationLastLookupStartedAt' < "metadata"->>'abandonmentGraceElapsedAt'
        OR "metadata"->>'abandonmentGraceElapsedAt' > ${now.toISOString()}
      )
    ORDER BY "updatedAt" ASC, "createdAt" ASC, "id" ASC
    LIMIT ${candidateLimit}
  `;
  const legacyTerminalPayments = legacyTerminalPaymentIds.length
    ? await prisma.payment.findMany({
      where: { id: { in: legacyTerminalPaymentIds.map(({ id }) => id) } },
      orderBy: [{ updatedAt: 'asc' }, { createdAt: 'asc' }],
      select: paymentWithSubscriptionSelect,
    })
    : [];
  const reconciliationPayments = [
    ...new Map([...pendingPayments, ...legacyTerminalPayments].map((payment) => [payment.id, payment])).values(),
  ];
  let processed = 0;
  const candidates = reconciliationPayments
    .filter((payment) => {
      const nextAttempt = subscriptionPaymentNextRetryAt(payment.metadata, now.getTime());
      if (payment.metadata?.reconciliationAutoPaused === true) return false;
      if (Number.isFinite(nextAttempt) && nextAttempt > now.getTime()) return false;
      return Boolean(payment.transactionId)
        || isFlutterwaveCheckoutExpired(payment, now)
        || isUnresolvedAbandonedTerminalPayment(payment);
    })
    .sort((left, right) => new Date(left.updatedAt ?? 0) - new Date(right.updatedAt ?? 0))
    .slice(0, limit);
  for (const payment of candidates) {
    try {
      await verifySeekerSubscriptionPayment({
        userId: payment.userId,
        providerReference: payment.providerReference,
        transactionId: payment.transactionId ?? payment.metadata?.providerTransactionId ?? undefined,
        forceReferenceLookup: !payment.transactionId,
      });
      processed += 1;
    } catch (error) {
      const safeError = error?.reconciliationDiagnostic
        ?? createSafeReconciliationError(error, now, {
          operation: payment.transactionId
            ? 'SUBSCRIPTION_TRANSACTION_VERIFY'
            : 'SUBSCRIPTION_REFERENCE_LOOKUP',
          retryClass: classifySubscriptionReconciliationError(error),
        });
      console.error('Scheduled subscription payment reconciliation failed', {
        paymentId: payment.id,
        provider: 'FLUTTERWAVE',
        ...safeError,
      });
    }
  }
  return {
    processed,
    pending: reconciliationPayments.length,
    terminal: 0,
    deferred: Math.max(reconciliationPayments.length - candidates.length, 0),
  };
};

export const listSeekerPlanOptions = async () => {
  const plans = await prisma.subscriptionPlan.findMany({
    where: { isActive: true, isPublic: true },
    orderBy: [{ displayOrder: 'asc' }, { key: 'asc' }],
    select: {
      id: true,
      key: true,
      displayName: true,
      description: true,
      price: true,
      currency: true,
      billingInterval: true,
      isActive: true,
      isPublic: true,
      benefits: true,
    },
  });

  const catalog = plans.map((plan) => ({
    id: plan.id,
    key: plan.key,
    displayName: plan.displayName,
    description: plan.description,
    price: plan.price ? plan.price.toString() : null,
    currency: plan.currency,
    billingInterval: plan.billingInterval,
    active: plan.isActive,
    public: plan.isPublic,
    aiAllowance: plan.aiAllowance ?? null,
    aiUnlimited: Boolean(plan.aiUnlimited),
    featureConfig: plan.featureConfig ?? {},
    benefits: Array.isArray(plan.benefits) ? plan.benefits : [],
    entitlements: (plan.entitlements ?? []).map(({ entitlement }) => entitlement.key),
  }));

  const hasBasic = catalog.some((plan) => plan.key === 'BASIC');
  if (!hasBasic) {
    catalog.unshift({
      id: 'basic-free-plan',
      key: 'BASIC',
      displayName: 'Basic',
      description: 'Free access with limited AI usage and core job features.',
      price: null,
      currency: null,
      billingInterval: 'MONTHLY',
      active: true,
      public: true,
      aiAllowance: 5,
      aiUnlimited: false,
      featureConfig: { free: true },
      benefits: ['Browse jobs', 'Search jobs', 'Basic filters', 'Limited AI credits'],
      entitlements: [],
    });
  }

  return catalog;
};

export const listSeekerSubscriptions = async (userId) => {
  await reconcileExpiredSubscriptionsForUser(userId);
  const subscriptions = await prisma.subscription.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: subscriptionSelect,
  });
  const effectiveState = await resolveEffectiveEntitlements(userId);
  const aiUsage = await getAiUsageState(userId);
  const effectivePlan = effectiveState.effectivePlan;

  return {
    subscriptions: subscriptions.map((subscription) => serializeSubscription({ ...subscription, status: getEffectiveSubscriptionStatus(subscription) })),
    currentSubscription: subscriptions.find((subscription) => isCurrentSubscription(subscription)) ? serializeSubscription(subscriptions.find((subscription) => isCurrentSubscription(subscription))) : null,
    activeSubscription: subscriptions.find((subscription) => isCurrentSubscription(subscription)) ? serializeSubscription(subscriptions.find((subscription) => isCurrentSubscription(subscription))) : null,
    activeTrial: effectiveState.trial,
    aiUsage,
    currentPlan: effectivePlan ? {
      id: effectivePlan.id,
      key: effectiveState.planKey,
      displayName: effectivePlan.displayName,
      description: effectivePlan.description,
      price: effectivePlan.price ? effectivePlan.price.toString() : null,
      currency: effectivePlan.currency,
      billingInterval: effectivePlan.billingInterval,
      active: effectivePlan.isActive,
      public: effectivePlan.isPublic,
      aiAllowance: effectiveState.aiAllowance,
      aiUnlimited: effectiveState.aiUnlimited,
      featureConfig: effectivePlan.featureConfig ?? {},
      benefits: Array.isArray(effectivePlan.benefits) ? effectivePlan.benefits : [],
      entitlements: effectiveState.entitlements,
    } : {
      id: 'basic-free-plan',
      key: effectiveState.planKey,
      displayName: 'Basic',
      description: 'Free access with limited AI usage and core job features.',
      price: null,
      currency: null,
      billingInterval: 'MONTHLY',
      active: true,
      public: true,
      aiAllowance: effectiveState.aiAllowance,
      aiUnlimited: effectiveState.aiUnlimited,
      featureConfig: {},
      benefits: ['Browse jobs', 'Search jobs', 'Basic filters', 'Limited AI credits'],
      entitlements: effectiveState.entitlements,
    },
  };
};

export const getSeekerTrialOffer = async (userId) => {
  const settings = prisma.subscriptionSettings
    ? await prisma.subscriptionSettings.upsert({
      where: { id: 'default' },
      update: {},
      create: { id: 'default', trialEnabled: true, trialDurationDays: 7, trialPlanKey: 'PREMIUM' },
    })
    : { trialEnabled: true, trialDurationDays: 7, trialPlanKey: 'PREMIUM' };
  const activeTrial = await getActiveTrialForUser(userId);

  return {
    available: Boolean(settings.trialEnabled && !activeTrial),
    durationDays: settings.trialDurationDays,
    trialPlanKey: settings.trialPlanKey,
  };
};

export const startSeekerFreeTrial = async (userId) => startFreeTrial({ userId, source: 'SELF_SERVICE', description: 'Seeker self-service free trial' });
