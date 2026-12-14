import { sanitizeFlutterwaveProviderMessage } from '../services/flutterwave.service.js';

const safeAmount = (value) => {
  const amount = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return /^\d{1,18}(?:\.\d{1,8})?$/.test(amount) ? amount : null;
};
const safeCurrency = (value) => {
  const currency = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(currency) ? currency : null;
};

export const createPaymentVerificationMismatch = ({
  reason,
  providerReference,
  transactionId,
  expectedAmount,
  actualAmount,
  expectedCurrency,
  actualCurrency,
}) => ({
  reason: typeof reason === 'string' && /^[a-z0-9_]{1,60}$/i.test(reason)
    ? reason.toUpperCase()
    : 'PROVIDER_DETAILS_MISMATCH',
  providerReference: typeof providerReference === 'string' && /^[a-z0-9_-]{1,120}$/i.test(providerReference)
    ? providerReference
    : null,
  transactionId: typeof transactionId === 'string' && /^\d{1,32}$/.test(transactionId)
    ? transactionId
    : null,
  expectedAmount: safeAmount(expectedAmount),
  actualAmount: safeAmount(actualAmount),
  expectedCurrency: safeCurrency(expectedCurrency),
  actualCurrency: safeCurrency(actualCurrency),
});

export const sanitizeSafeReconciliationError = (value) => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? {
      category: ['FLUTTERWAVE_REQUEST_ERROR', 'RECONCILIATION_ERROR', 'NO_PROVIDER_TRANSACTION_FOUND'].includes(value.category)
        ? value.category
        : 'RECONCILIATION_ERROR',
      httpStatus: Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599
        ? value.httpStatus
        : null,
      providerStatus: ['error', 'success'].includes(value.providerStatus)
        ? value.providerStatus
        : null,
      providerCode: typeof value.providerCode === 'string'
        && /^[A-Z][A-Z_]{0,63}$/.test(value.providerCode)
        ? value.providerCode
        : null,
      providerMessage: sanitizeFlutterwaveProviderMessage(value.providerMessage),
      outcomeUnknown: value.outcomeUnknown === true,
      operation: [
        'SUBSCRIPTION_REFERENCE_LOOKUP',
        'SUBSCRIPTION_TRANSACTION_VERIFY',
        'CONTRACT_PAYMENT_RECONCILIATION',
        'CONTRACT_REFERENCE_LOOKUP',
        'CONTRACT_TRANSACTION_VERIFY',
      ].includes(value.operation)
        ? value.operation
        : null,
      retryClass: ['TRANSIENT', 'DETERMINISTIC', 'INCONCLUSIVE'].includes(value.retryClass)
        ? value.retryClass
        : null,
      recordedAt: typeof value.recordedAt === 'string' && Number.isFinite(Date.parse(value.recordedAt))
        ? value.recordedAt
        : null,
    }
    : null
);

export const sanitizePaymentVerificationMismatch = (value) => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? createPaymentVerificationMismatch(value)
    : null
);

export const sanitizePaymentVerificationMismatches = (metadata) => {
  const entries = [
    ...(Array.isArray(metadata?.verificationMismatches) ? metadata.verificationMismatches : []),
    ...(metadata?.verificationMismatch ? [metadata.verificationMismatch] : []),
  ];
  const mismatches = entries
    .map(sanitizePaymentVerificationMismatch)
    .filter(Boolean);
  return [...new Map(mismatches.map((mismatch) => [
    `${mismatch.reason}:${mismatch.transactionId}:${mismatch.expectedAmount}:${mismatch.actualAmount}:${mismatch.expectedCurrency}:${mismatch.actualCurrency}`,
    mismatch,
  ])).values()].slice(-20);
};

export const createSafeReconciliationError = (error, recordedAt = new Date(), {
  operation,
  retryClass,
} = {}) => {
  const httpStatus = Number.isInteger(error?.originalHttpStatus)
    ? error.originalHttpStatus
    : Number.isInteger(error?.status)
      ? error.status
      : null;
  const safeOperation = [
    'SUBSCRIPTION_REFERENCE_LOOKUP',
    'SUBSCRIPTION_TRANSACTION_VERIFY',
    'CONTRACT_PAYMENT_RECONCILIATION',
    'CONTRACT_REFERENCE_LOOKUP',
    'CONTRACT_TRANSACTION_VERIFY',
  ].includes(operation)
    ? operation
    : null;
  const safeRetryClass = ['TRANSIENT', 'DETERMINISTIC', 'INCONCLUSIVE'].includes(retryClass)
    ? retryClass
    : null;
  return {
    category: error?.name === 'FlutterwaveRequestError'
      ? 'FLUTTERWAVE_REQUEST_ERROR'
      : 'RECONCILIATION_ERROR',
    httpStatus,
    providerStatus: ['error', 'success'].includes(error?.providerStatus)
      ? error.providerStatus
      : null,
    providerCode: typeof error?.providerCode === 'string'
      && /^[A-Z][A-Z_]{0,63}$/.test(error.providerCode)
      ? error.providerCode
      : null,
    providerMessage: sanitizeFlutterwaveProviderMessage(error?.providerMessage),
    outcomeUnknown: error?.outcomeUnknown === true,
    ...(safeOperation ? { operation: safeOperation } : {}),
    ...(safeRetryClass ? { retryClass: safeRetryClass } : {}),
    recordedAt: recordedAt.toISOString(),
  };
};
