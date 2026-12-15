import { prisma } from '../config/database.js';
import {
  ContractPaymentError,
  reconcileFlutterwaveContractReturn,
  recordFlutterwaveContractCancellationRequest,
} from './contractPayment.service.js';
import { ContractNotFoundError } from './contract.service.js';
import {
  SeekerSubscriptionError,
  recordFlutterwaveSubscriptionCancellationRequest,
  verifySeekerSubscriptionPayment,
} from './seekerSubscription.service.js';

export class FlutterwaveReturnError extends Error {
  constructor(message, status = 404) {
    super(message);
    this.name = 'FlutterwaveReturnError';
    this.status = status;
  }
}

const paymentReturnSelect = {
  id: true,
  userId: true,
  subscriptionId: true,
  providerReference: true,
  provider: true,
  paymentType: true,
  metadata: true,
  subscription: {
    select: {
      id: true,
      userId: true,
      plan: { select: { key: true } },
    },
  },
  escrow: {
    select: {
      freelanceContract: {
        select: {
          contract: { select: { id: true, employerId: true } },
        },
      },
    },
  },
};

const paymentResultPath = (payment) => {
  if (payment.paymentType === 'SUBSCRIPTION') {
    const planKey = payment.subscription?.plan?.key;
    if (!planKey) throw new FlutterwaveReturnError('Payment return could not be matched');
    const params = new URLSearchParams({
      providerReference: payment.providerReference,
      plan: planKey,
    });
    return `/seeker/subscription/payment-result?${params.toString()}`;
  }

  const contract = payment.escrow?.freelanceContract?.contract;
  if (!contract?.id || contract.employerId !== payment.userId) {
    throw new FlutterwaveReturnError('Payment return could not be matched');
  }
  const configuredPath = payment.metadata?.returnPath;
  let isAdminPayment = false;
  if (typeof configuredPath === 'string') {
    try {
      isAdminPayment = new URL(configuredPath, 'https://leamjobs.invalid').pathname === '/admin/contracts/payment-result';
    } catch {
      isAdminPayment = false;
    }
  }
  const params = new URLSearchParams({
    contractId: contract.id,
    providerReference: payment.providerReference,
  });
  return `/${isAdminPayment ? 'admin' : 'employer'}/contracts/payment-result?${params.toString()}`;
};

const isReconciliationError = (error) => (
  error instanceof ContractPaymentError
  || error instanceof SeekerSubscriptionError
  || error?.name === 'FlutterwaveRequestError'
);

export const reconcileFlutterwaveReturn = async ({ providerReference, transactionId, returnStatus = 'unknown', requestId }) => {
  const payment = await prisma.payment.findUnique({
    where: { providerReference },
    select: paymentReturnSelect,
  });
  if (!payment || payment.provider !== 'FLUTTERWAVE'
    || !['SUBSCRIPTION', 'CONTRACT_FUNDING'].includes(payment.paymentType)) {
    throw new FlutterwaveReturnError('Payment return could not be matched');
  }

  const redirectPath = paymentResultPath(payment);
  console.info('Flutterwave return requested reconciliation', {
    requestId,
    paymentId: payment.id,
    paymentType: payment.paymentType,
    providerReturnStatus: ['successful', 'failed', 'cancelled', 'canceled'].includes(returnStatus)
      ? returnStatus
      : 'unknown',
    providerStatusVerified: false,
  });
  const verifiedTransactionId = typeof transactionId === 'string' && /^\d+$/.test(transactionId)
    ? transactionId
    : undefined;
  const cancellationRequested = ['cancelled', 'canceled'].includes(returnStatus);
  try {
    if (payment.paymentType === 'SUBSCRIPTION') {
      if (!payment.subscription
        || payment.subscriptionId !== payment.subscription.id
        || payment.subscription.userId !== payment.userId) {
        throw new FlutterwaveReturnError('Payment return could not be matched');
      }
      const cancellation = cancellationRequested
        ? await recordFlutterwaveSubscriptionCancellationRequest(payment.id)
        : { recorded: false, newlyRecorded: false };
      if (cancellationRequested && !cancellation.recorded) {
        throw new SeekerSubscriptionError('Subscription cancellation could not be recorded for this payment', 409);
      }
      await verifySeekerSubscriptionPayment({
        userId: payment.userId,
        providerReference,
        transactionId: verifiedTransactionId,
        returnFailureState: true,
        recordCancelledPaymentForReview: true,
        forceReferenceLookup: !verifiedTransactionId,
        ...(cancellation.newlyRecorded ? { forceRetry: true } : {}),
      });
    } else {
      const cancellation = cancellationRequested
        ? await recordFlutterwaveContractCancellationRequest(payment.id)
        : { recorded: false, newlyRecorded: false };
      if (cancellationRequested && !cancellation.recorded) {
        throw new ContractPaymentError('Contract cancellation could not be recorded for this payment', 409);
      }
      await reconcileFlutterwaveContractReturn({
        providerReference,
        transactionId: verifiedTransactionId,
        ...(cancellation.newlyRecorded ? { forceReconciliation: true } : {}),
      });
    }
  } catch (error) {
    if (!isReconciliationError(error)) throw error;
    console.warn('Flutterwave return reconciliation did not complete', {
      requestId,
      paymentId: payment.id,
      provider: 'FLUTTERWAVE',
      errorName: typeof error?.name === 'string' ? error.name : 'Error',
      ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
    });
  }

  return { redirectPath };
};
