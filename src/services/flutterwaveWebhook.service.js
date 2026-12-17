import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database.js';
import { sanitizeFlutterwaveProviderMessage } from './flutterwave.service.js';
import { handleFlutterwaveWebhook as handleContractFlutterwaveWebhook } from './contractPayment.service.js';
import { verifySeekerSubscriptionPayment } from './seekerSubscription.service.js';
import { reconcileWithdrawal } from './withdrawalExecution.service.js';

export class FlutterwaveWebhookError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'FlutterwaveWebhookError';
    this.status = status;
  }
}

const webhookPaymentSelect = {
  id: true,
  userId: true,
  subscriptionId: true,
  providerReference: true,
  transactionId: true,
  paymentType: true,
  provider: true,
};

const resolveWebhookPayment = async ({ providerReference, transactionId }) => {
  const byReference = providerReference
    ? await prisma.payment.findUnique({ where: { providerReference }, select: webhookPaymentSelect })
    : null;
  const byTransactionId = transactionId
    ? await prisma.payment.findUnique({ where: { transactionId: String(transactionId) }, select: webhookPaymentSelect })
    : null;

  if (byReference && byTransactionId && byReference.id !== byTransactionId.id) {
    throw new FlutterwaveWebhookError('Flutterwave transaction identifiers do not match the same payment', 409);
  }
  return byReference ?? byTransactionId;
};

export const handleFlutterwaveWebhook = async ({ payload }) => {
  const data = payload?.data;
  const providerReference = data?.tx_ref || data?.reference;
  const transactionIdValue = data?.id ?? data?.transaction_id;
  const transactionId = transactionIdValue === undefined || transactionIdValue === null
    ? null
    : String(transactionIdValue);

  if (providerReference) {
    const withdrawal = await prisma.withdrawal.findUnique({
      where: { providerReference },
      select: {
        id: true,
        provider: true,
        status: true,
        providerReference: true,
        currency: true,
        payoutAmount: true,
        payout: { select: { id: true, amount: true } },
      },
    });
    if (withdrawal?.provider === 'FLUTTERWAVE') {
      return handleFlutterwaveWithdrawalWebhook({ payload, withdrawal, transferId: transactionId });
    }
  }

  const payment = await resolveWebhookPayment({ providerReference, transactionId });
  if (payment?.provider === 'FLUTTERWAVE' && payment.paymentType === 'SUBSCRIPTION') {
    return handleSeekerSubscriptionWebhook({
      payload,
      providerReference: payment.providerReference,
      transactionId: transactionId ?? payment.transactionId,
    });
  }

  return handleContractFlutterwaveWebhook({ payload });
};

const handleFlutterwaveWithdrawalWebhook = async ({ payload, withdrawal, transferId }) => {
  if (!transferId || !/^\d+$/.test(transferId) || !withdrawal.payout) {
    throw new FlutterwaveWebhookError('Flutterwave withdrawal transfer identifiers are incomplete', 400);
  }
  const data = payload?.data;
  const webhookReference = data?.reference || data?.tx_ref;
  const webhookCurrency = String(data?.currency ?? '').trim().toUpperCase();
  const webhookAmount = data?.amount;
  if (webhookReference !== withdrawal.providerReference) {
    throw new FlutterwaveWebhookError('Flutterwave withdrawal reference does not match the saved withdrawal', 409);
  }
  let amountMatches = false;
  try {
    amountMatches = webhookAmount !== undefined && webhookAmount !== null
      && new Prisma.Decimal(webhookAmount).eq(withdrawal.payout.amount);
  } catch {
    amountMatches = false;
  }
  if (!amountMatches || webhookCurrency !== withdrawal.currency) {
    throw new FlutterwaveWebhookError('Flutterwave withdrawal amount or currency does not match the saved withdrawal', 409);
  }

  const eventType = String(payload?.event ?? '').trim();
  const status = String(payload?.data?.status ?? '').trim().toUpperCase();
  const providerEventId = `withdrawal:${payload?.id ?? `${transferId}:${eventType}:${status}`}`;
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const eventWhere = { provider_providerEventId: { provider: 'FLUTTERWAVE', providerEventId } };
  try {
    await prisma.providerWebhookEvent.create({
      data: {
        provider: 'FLUTTERWAVE',
        providerEventId,
        eventType: eventType || null,
        payloadHash,
        paymentReference: withdrawal.providerReference,
        transactionId: transferId,
      },
    });
  } catch (error) {
    if (error?.code !== 'P2002') throw error;
    const existingEvent = await prisma.providerWebhookEvent.findUnique({
      where: eventWhere,
      select: { payloadHash: true, processedAt: true, paymentReference: true, transactionId: true },
    });
    if (!existingEvent) throw error;
    if (existingEvent.payloadHash !== payloadHash) {
      throw new FlutterwaveWebhookError('Flutterwave reused a webhook event identifier with different content', 409);
    }
    if (existingEvent.paymentReference && existingEvent.paymentReference !== withdrawal.providerReference) {
      throw new FlutterwaveWebhookError('Flutterwave webhook reference does not match the stored withdrawal', 409);
    }
    if (existingEvent.transactionId && existingEvent.transactionId !== transferId) {
      throw new FlutterwaveWebhookError('Flutterwave webhook transfer ID does not match the stored withdrawal', 409);
    }
    if (existingEvent.processedAt) return { duplicate: true };
    if (!existingEvent.paymentReference || !existingEvent.transactionId) {
      await prisma.providerWebhookEvent.update({
        where: eventWhere,
        data: {
          paymentReference: withdrawal.providerReference,
          transactionId: transferId,
        },
      });
    }
  }

  try {
    const attempt = await prisma.payoutAttempt.findFirst({
      where: { payoutId: withdrawal.payout.id },
      orderBy: [{ attemptNumber: 'desc' }],
      select: { id: true, providerReference: true },
    });
    if (!attempt) throw new FlutterwaveWebhookError('Flutterwave withdrawal attempt not found', 409);
    if (attempt.providerReference && attempt.providerReference !== transferId) {
      throw new FlutterwaveWebhookError('Flutterwave transfer ID does not match the withdrawal attempt', 409);
    }
    const association = await prisma.payoutAttempt.updateMany({
      where: {
        id: attempt.id,
        OR: [{ providerReference: null }, { providerReference: transferId }],
      },
      data: { providerReference: transferId },
    });
    if (association.count !== 1) {
      throw new FlutterwaveWebhookError('A different Flutterwave transfer is already associated with this withdrawal attempt', 409);
    }

    const result = await reconcileWithdrawal(withdrawal.id);
    await prisma.providerWebhookEvent.update({ where: eventWhere, data: { processedAt: new Date() } });
    return { duplicate: false, withdrawalId: withdrawal.id, ...result };
  } catch (error) {
    const status = Number.isInteger(error?.originalHttpStatus)
      ? error.originalHttpStatus
      : Number.isInteger(error?.status) ? error.status : null;
    const providerMessage = sanitizeFlutterwaveProviderMessage(
      error?.providerMessage ?? error?.message,
    );
    await prisma.providerWebhookEvent.update({
      where: eventWhere,
      data: {
        attempts: { increment: 1 },
        lastError: `${status ? `HTTP_${status}` : 'WEBHOOK_RECONCILIATION_ERROR'}${providerMessage ? `: ${providerMessage}` : ''}`.slice(0, 500),
      },
    });
    throw error;
  }
};

const getSubscriptionWebhookEventId = ({ payload, transactionId, eventType, providerStatus }) => {
  const providerEventId = payload?.id;
  const eventIdentity = providerEventId === undefined || providerEventId === null || String(providerEventId).trim() === ''
    ? transactionId
    : String(providerEventId);
  if (!eventIdentity) return null;
  return `${eventIdentity}:${eventType || 'charge'}:${providerStatus || 'unknown'}`;
};

export const recordSubscriptionWebhookEvent = async ({
  provider = 'FLUTTERWAVE',
  payload,
  payment,
  transactionId,
  processPayment,
}) => {
  const providerStatus = String(payload?.data?.status ?? payload?.status ?? '').trim().toLowerCase();
  const eventType = String(payload?.event ?? '').trim();
  const providerEventId = getSubscriptionWebhookEventId({ payload, transactionId, eventType, providerStatus });
  if (!providerEventId) {
    throw new FlutterwaveWebhookError('Flutterwave webhook event could not be identified', 400);
  }

  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  let existingEvent;

  try {
    await prisma.providerWebhookEvent.create({
      data: {
        provider,
        providerEventId,
        eventType: eventType || null,
        payloadHash,
        paymentReference: payment.providerReference,
        transactionId: transactionId === undefined || transactionId === null ? null : String(transactionId),
      },
    });
  } catch (error) {
    if (error?.code !== 'P2002') throw error;
    existingEvent = await prisma.providerWebhookEvent.findUnique({
      where: { provider_providerEventId: { provider, providerEventId } },
      select: { payloadHash: true, processedAt: true, paymentReference: true, transactionId: true },
    });
    if (!existingEvent) throw error;
    if (existingEvent.payloadHash !== payloadHash) {
      throw new FlutterwaveWebhookError('Flutterwave reused a webhook event identifier with different content', 409);
    }
    if (existingEvent.paymentReference && existingEvent.paymentReference !== payment.providerReference) {
      throw new FlutterwaveWebhookError('Flutterwave event reference does not match the stored subscription payment', 409);
    }
    if (existingEvent.transactionId && existingEvent.transactionId !== String(transactionId)) {
      throw new FlutterwaveWebhookError('Flutterwave event transaction does not match the stored subscription payment', 409);
    }
    if (!existingEvent.paymentReference || !existingEvent.transactionId) {
      await prisma.providerWebhookEvent.update({
        where: { provider_providerEventId: { provider, providerEventId } },
        data: {
          paymentReference: payment.providerReference,
          transactionId: transactionId === undefined || transactionId === null ? null : String(transactionId),
        },
      });
    }
    if (existingEvent.processedAt) return { duplicate: true };
  }

  const result = await processPayment();
  await prisma.providerWebhookEvent.update({
    where: { provider_providerEventId: { provider, providerEventId } },
    data: { processedAt: new Date() },
  });
  return {
    duplicate: false,
    paymentId: payment.id,
    status: result.failed ? 'FAILED' : result.pending ? 'PENDING' : result.payment?.status ?? null,
    ...(result.manualReviewRequired ? { manualReviewRequired: true } : {}),
  };
};

const handleSeekerSubscriptionWebhook = async ({ payload, providerReference, transactionId }) => {
  if (!providerReference) {
    throw new FlutterwaveWebhookError('Flutterwave subscription payment reference is required', 400);
  }
  if (!transactionId || !/^[0-9]+$/.test(String(transactionId))) {
    throw new FlutterwaveWebhookError('A valid Flutterwave transaction ID is required', 400);
  }

  const payment = await prisma.payment.findUnique({
    where: { providerReference },
    select: webhookPaymentSelect,
  });
  if (!payment || payment.provider !== 'FLUTTERWAVE' || payment.paymentType !== 'SUBSCRIPTION' || !payment.subscriptionId) {
    throw new FlutterwaveWebhookError('Subscription payment record not found', 404);
  }

  const payloadReference = payload?.data?.tx_ref || payload?.data?.reference;
  if (payloadReference && payloadReference !== payment.providerReference) {
    throw new FlutterwaveWebhookError('Flutterwave transaction reference does not match the subscription payment', 422);
  }
  if (payment.transactionId && String(payment.transactionId) !== String(transactionId)) {
    throw new FlutterwaveWebhookError('Flutterwave transaction ID does not match the subscription payment', 422);
  }

  return recordSubscriptionWebhookEvent({
    payload,
    payment,
    transactionId: String(transactionId),
    processPayment: () => verifySeekerSubscriptionPayment({
      userId: payment.userId,
      providerReference: payment.providerReference,
      transactionId: String(transactionId),
      returnProviderFailure: true,
      recordCancelledPaymentForReview: true,
      forceReconciliation: true,
    }),
  });
};
