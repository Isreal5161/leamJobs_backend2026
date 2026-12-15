import { prisma } from '../config/database.js';
import {
  FLUTTERWAVE_CHECKOUT_SESSION_MS,
  sanitizeFlutterwaveProviderMessage,
} from './flutterwave.service.js';
import { reconcileFlutterwaveContractReturn } from './contractPayment.service.js';
import { verifySeekerSubscriptionPayment } from './seekerSubscription.service.js';
import {
  sanitizePaymentVerificationMismatches,
  sanitizeSafeReconciliationError,
} from '../utils/paymentReconciliationDiagnostics.js';

export class AdminPaymentReconciliationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AdminPaymentReconciliationError';
    this.status = status;
  }
}

const paymentSelect = {
  id: true,
  providerReference: true,
  transactionId: true,
  amount: true,
  currency: true,
  status: true,
  paymentType: true,
  provider: true,
  metadata: true,
  verifiedAt: true,
  createdAt: true,
  updatedAt: true,
  user: { select: { id: true, firstName: true, lastName: true, email: true } },
  subscription: { select: { id: true, plan: { select: { key: true, displayName: true } }, status: true } },
  escrow: {
    select: {
      id: true,
      freelanceContract: {
        select: {
          contract: {
            select: {
              id: true,
              job: { select: { id: true, title: true } },
            },
          },
        },
      },
    },
  },
};

const decimalToString = (value) => value?.toString() ?? '0.00';

const safeReconciliationHistory = (history) => (
  Array.isArray(history)
    ? history.filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({
        event: [
          'CHECKOUT_CREATED',
          'CHECKOUT_ABANDONED',
          'GRACE_ELAPSED',
          'PROVIDER_LOOKUP_STARTED',
          'PROVIDER_LOOKUP_EMPTY',
          'PROVIDER_LOOKUP_INCOMPLETE',
          'PROVIDER_TRANSACTION_FOUND',
          'PROVIDER_ERROR',
          'PROVIDER_PENDING',
          'PAYMENT_PROVIDER_FAILED',
          'PAYMENT_PROVIDER_CANCELLED',
          'PAYMENT_RESOLVED_FAILED',
          'PAYMENT_VERIFIED_SUCCESSFUL',
          'PAYMENT_MANUAL_REVIEW',
          'ADMIN_RETRY_REQUESTED',
        ].includes(entry.event) ? entry.event : 'RECONCILIATION_EVENT',
        at: typeof entry.at === 'string' && Number.isFinite(Date.parse(entry.at)) ? entry.at : null,
        providerStatus: ['error', 'success', 'pending', 'processing', 'successful', 'failed', 'cancelled', 'canceled', 'expired'].includes(entry.providerStatus)
          ? entry.providerStatus
          : null,
        httpStatus: Number.isInteger(entry.httpStatus) && entry.httpStatus >= 100 && entry.httpStatus <= 599
          ? entry.httpStatus
          : null,
        providerMessage: sanitizeFlutterwaveProviderMessage(entry.providerMessage),
        reason: typeof entry.reason === 'string' && /^[a-z0-9_.-]{1,100}$/i.test(entry.reason)
          ? entry.reason
          : null,
      }))
      .slice(-50)
    : []
);

const mapPayment = (payment, webhookHistory = []) => {
  const contract = payment.escrow?.freelanceContract?.contract;
  const providerStatus = payment.metadata?.providerStatus;
  const failureReason = payment.metadata?.verificationFailure;
  const reconciliationError = sanitizeSafeReconciliationError(payment.metadata?.reconciliationLastError);
  const checkoutExpiry = Number.isFinite(Date.parse(payment.metadata?.checkoutExpiresAt))
    ? Date.parse(payment.metadata.checkoutExpiresAt)
    : payment.createdAt instanceof Date && payment.provider === 'FLUTTERWAVE'
      ? payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS
      : Number.NaN;
  const cancellationRequestedAt = Date.parse(payment.metadata?.cancellationRequestedAt);
  const graceDeadline = Number.isFinite(cancellationRequestedAt)
    ? Math.max(checkoutExpiry, cancellationRequestedAt + 5 * 60 * 1000)
    : Number.isFinite(checkoutExpiry)
      ? checkoutExpiry + 5 * 60 * 1000
      : null;
  const unresolvedStatus = ['PENDING', 'PROCESSING'].includes(payment.status);
  const locallyResolvedEmpty = payment.status === 'FAILED'
    && payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
    && payment.metadata?.providerLookupResult === 'EMPTY';
  const reconciliationStatus = payment.metadata?.manualReviewRequired === true
    ? 'MANUAL_REVIEW'
    : locallyResolvedEmpty
      ? 'LOCALLY_FAILED_EMPTY_RESULT'
      : payment.status === 'SUCCESSFUL'
        ? 'PROVIDER_CONFIRMED_SUCCESS'
        : payment.status === 'FAILED' && ['failed', 'cancelled', 'canceled', 'expired'].includes(String(providerStatus ?? '').toLowerCase())
          ? 'PROVIDER_CONFIRMED_FAILURE'
          : payment.metadata?.reconciliationAutoPaused === true
            ? 'PERMANENT_ERROR_PAUSED'
            : reconciliationError?.retryClass === 'TRANSIENT'
              ? 'TEMPORARY_PROVIDER_ERROR'
              : unresolvedStatus && graceDeadline !== null && Date.now() < graceDeadline
                && ((Number.isFinite(cancellationRequestedAt) && cancellationRequestedAt <= Date.now()
                  && cancellationRequestedAt + 5 * 60 * 1000 <= Date.now())
                  || checkoutExpiry <= Date.now())
                ? 'ABANDONMENT_GRACE_PERIOD'
                : unresolvedStatus && payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
                  ? 'AWAITING_PROVIDER_VERIFICATION'
                  : unresolvedStatus
                    ? 'PROCESSING'
                    : 'RESOLVED';
  return {
    id: payment.id,
    providerReference: payment.providerReference,
    transactionId: payment.transactionId,
    payer: {
      id: payment.user.id,
      name: `${payment.user.firstName} ${payment.user.lastName}`.trim(),
      email: payment.user.email,
    },
    paymentType: payment.paymentType,
    provider: payment.provider,
    amount: decimalToString(payment.amount),
    currency: payment.currency,
    status: payment.status,
    manualReviewRequired: payment.metadata?.manualReviewRequired === true,
    manualReviewReason: typeof payment.metadata?.manualReviewReason === 'string'
      ? payment.metadata.manualReviewReason
      : null,
    manualReviewReasons: [...new Set([
      ...(typeof payment.metadata?.manualReviewReason === 'string' ? [payment.metadata.manualReviewReason] : []),
      ...(Array.isArray(payment.metadata?.manualReviewReasons)
        ? payment.metadata.manualReviewReasons.filter((reason) => typeof reason === 'string')
        : []),
    ])],
    additionalProviderTransactionIds: Array.isArray(payment.metadata?.additionalProviderTransactionIds)
      ? payment.metadata.additionalProviderTransactionIds.filter((id) => typeof id === 'string' && /^\d+$/.test(id))
      : [],
    verificationMismatches: sanitizePaymentVerificationMismatches(payment.metadata),
    reconciliationLastError: reconciliationError,
    reconciliationStatus,
    reconciliationHistory: safeReconciliationHistory(payment.metadata?.reconciliationHistory),
    checkoutStatus: payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
      ? 'ABANDONED'
      : payment.metadata?.checkoutSessionExpiredAt
        || (typeof payment.metadata?.checkoutExpiresAt === 'string' && Date.parse(payment.metadata.checkoutExpiresAt) <= Date.now())
        ? 'EXPIRED'
        : payment.status === 'PENDING' || payment.status === 'PROCESSING'
          ? 'ACTIVE'
          : 'CLOSED',
    localResolutionReason: typeof payment.metadata?.localResolutionReason === 'string'
      && /^[a-z0-9_.-]{1,100}$/i.test(payment.metadata.localResolutionReason)
      ? payment.metadata.localResolutionReason
      : null,
    localResolutionAt: typeof payment.metadata?.localResolutionAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.localResolutionAt))
      ? payment.metadata.localResolutionAt
      : null,
    abandonmentGraceElapsedAt: typeof payment.metadata?.abandonmentGraceElapsedAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.abandonmentGraceElapsedAt))
      ? payment.metadata.abandonmentGraceElapsedAt
      : null,
    providerStatus: typeof providerStatus === 'string' && /^[a-z_]{1,30}$/i.test(providerStatus)
      ? providerStatus
      : null,
    lastVerificationAt: typeof payment.metadata?.reconciliationLastCheckedAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.reconciliationLastCheckedAt))
      ? payment.metadata.reconciliationLastCheckedAt
      : null,
    lastReconciliationAttemptAt: typeof payment.metadata?.reconciliationLastAttemptAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.reconciliationLastAttemptAt))
      ? payment.metadata.reconciliationLastAttemptAt
      : null,
    lastSuccessfulProviderLookupAt: typeof payment.metadata?.reconciliationLastSuccessfulLookupAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.reconciliationLastSuccessfulLookupAt))
      ? payment.metadata.reconciliationLastSuccessfulLookupAt
      : null,
    reconciliationNextRetryAt: typeof payment.metadata?.reconciliationNextRetryAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.reconciliationNextRetryAt))
      ? payment.metadata.reconciliationNextRetryAt
      : null,
    reconciliationSearchComplete: typeof payment.metadata?.reconciliationSearchCompleteAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.reconciliationSearchCompleteAt)),
    reconciliationAttemptCount: Number.isSafeInteger(payment.metadata?.reconciliationAttemptCount)
      && payment.metadata.reconciliationAttemptCount >= 0
      ? payment.metadata.reconciliationAttemptCount
      : 0,
    reconciliationEscalated: typeof payment.metadata?.reconciliationEscalatedAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.reconciliationEscalatedAt)),
    reconciliationAutoPaused: payment.metadata?.reconciliationAutoPaused === true,
    failureReason: typeof failureReason === 'string' && /^[a-z0-9_.-]{1,100}$/i.test(failureReason)
      ? failureReason
      : null,
    locallyAbandoned: payment.metadata?.localResolution === 'CHECKOUT_ABANDONED'
      && ['PENDING', 'PROCESSING'].includes(payment.status),
    checkoutExpiresAt: typeof payment.metadata?.checkoutExpiresAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.checkoutExpiresAt))
      ? payment.metadata.checkoutExpiresAt
      : null,
    checkoutSessionExpiredAt: typeof payment.metadata?.checkoutSessionExpiredAt === 'string'
      && Number.isFinite(Date.parse(payment.metadata.checkoutSessionExpiredAt))
      ? payment.metadata.checkoutSessionExpiredAt
      : null,
    webhookHistory,
    verifiedAt: payment.verifiedAt,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
    context: {
      subscriptionId: payment.subscription?.id ?? null,
      subscriptionPlan: payment.subscription?.plan?.key ?? null,
      subscriptionStatus: payment.subscription?.status ?? null,
      escrowId: payment.escrow?.id ?? null,
      contractId: contract?.id ?? null,
      jobId: contract?.job?.id ?? null,
      jobTitle: contract?.job?.title ?? null,
    },
  };
};

export const listAdminPayments = async ({ limit, cursor, status, paymentType, provider, currency, from, to, search }) => {
  const where = {
    ...(status ? { status } : {}),
    ...(paymentType ? { paymentType } : {}),
    ...(provider ? { provider } : {}),
    ...(currency ? { currency } : {}),
    ...((from || to) ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) } } : {}),
    ...(search ? {
      OR: [
        { providerReference: { contains: search, mode: 'insensitive' } },
        { transactionId: { contains: search, mode: 'insensitive' } },
        { user: { OR: [
          { firstName: { contains: search, mode: 'insensitive' } },
          { lastName: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
        ] } },
      ],
    } : {}),
  };

  const payments = await prisma.payment.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    select: paymentSelect,
  });

  const items = payments.slice(0, limit);
  const paymentKeys = items.map(({ provider, providerReference }) => ({ provider, paymentReference: providerReference }));
  const webhookEvents = paymentKeys.length
    ? await prisma.providerWebhookEvent.findMany({
      where: { OR: paymentKeys },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        provider: true,
        paymentReference: true,
        eventType: true,
        transactionId: true,
        attempts: true,
        nextAttemptAt: true,
        processedAt: true,
        createdAt: true,
      },
    })
    : [];
  const webhookHistoryByReference = new Map();
  for (const event of webhookEvents) {
    const key = `${event.provider}:${event.paymentReference}`;
    const history = webhookHistoryByReference.get(key) ?? [];
    history.push({
      eventType: typeof event.eventType === 'string' ? event.eventType : null,
      transactionId: typeof event.transactionId === 'string' && /^\d+$/.test(event.transactionId)
        ? event.transactionId
        : null,
      attempts: Number.isSafeInteger(event.attempts) && event.attempts >= 0 ? event.attempts : 0,
      status: event.processedAt ? 'PROCESSED' : event.nextAttemptAt ? 'RETRY_SCHEDULED' : 'RECEIVED',
      processedAt: event.processedAt,
      createdAt: event.createdAt,
    });
    webhookHistoryByReference.set(key, history);
  }

  return {
    items: items.map((payment) => mapPayment(
      payment,
      webhookHistoryByReference.get(`${payment.provider}:${payment.providerReference}`) ?? [],
    )),
    nextCursor: payments.length > limit ? items[items.length - 1].id : null,
  };
};

export const reconcileAdminFlutterwavePayment = async ({ paymentId, requestId }) => {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: {
      id: true,
      provider: true,
      paymentType: true,
      providerReference: true,
      transactionId: true,
      userId: true,
      status: true,
      metadata: true,
    },
  });
  if (!payment) throw new AdminPaymentReconciliationError('Payment record not found', 404);
  if (payment.provider !== 'FLUTTERWAVE'
    || !['CONTRACT_FUNDING', 'SUBSCRIPTION'].includes(payment.paymentType)) {
    throw new AdminPaymentReconciliationError('This payment type cannot be reconciled through Flutterwave', 409);
  }

  await prisma.$transaction(async (transaction) => {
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
    if (!current) throw new AdminPaymentReconciliationError('Payment record disappeared before reconciliation', 409);
    await transaction.payment.updateMany({
      where: { id: payment.id, status: current.status },
      data: {
        metadata: {
          ...(current.metadata ?? {}),
          reconciliationAutoPaused: false,
          reconciliationLeaseUntil: null,
          reconciliationNextRetryAt: null,
          reconciliationHistory: [
            ...(Array.isArray(current.metadata?.reconciliationHistory) ? current.metadata.reconciliationHistory : []),
            { event: 'ADMIN_RETRY_REQUESTED', at: new Date().toISOString(), requestId },
          ].slice(-50),
        },
      },
    });
  });

  const transactionId = typeof payment.transactionId === 'string' && /^\d{1,32}$/.test(payment.transactionId)
    ? payment.transactionId
    : undefined;
  try {
    if (payment.paymentType === 'CONTRACT_FUNDING') {
      await reconcileFlutterwaveContractReturn({
        providerReference: payment.providerReference,
        transactionId,
      });
    } else {
      await verifySeekerSubscriptionPayment({
        userId: payment.userId,
        providerReference: payment.providerReference,
        transactionId,
        returnFailureState: true,
        recordCancelledPaymentForReview: true,
        forceReferenceLookup: !transactionId,
        forceReconciliation: true,
      });
    }
  } catch (error) {
    if (!error?.reconciliationComplete) throw error;
  }

  const current = await prisma.payment.findUnique({
    where: { id: payment.id },
    select: {
      id: true,
      status: true,
      transactionId: true,
      verifiedAt: true,
      metadata: true,
    },
  });
  if (!current) throw new AdminPaymentReconciliationError('Payment record disappeared during reconciliation', 409);
  console.info('Admin Flutterwave payment reconciliation completed', {
    requestId,
    paymentId: payment.id,
    paymentType: payment.paymentType,
    status: current.status,
    localResolution: current.metadata?.localResolution === 'CHECKOUT_ABANDONED'
      ? 'CHECKOUT_ABANDONED'
      : null,
  });
  return {
    paymentId: current.id,
    status: current.status,
    transactionId: current.transactionId,
    verifiedAt: current.verifiedAt,
    localResolution: current.metadata?.localResolution === 'CHECKOUT_ABANDONED'
      ? 'CHECKOUT_ABANDONED'
      : null,
    manualReviewRequired: current.metadata?.manualReviewRequired === true,
  };
};