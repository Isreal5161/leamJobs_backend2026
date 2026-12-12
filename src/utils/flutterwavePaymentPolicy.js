import { FLUTTERWAVE_CHECKOUT_SESSION_MS } from '../services/flutterwave.service.js';

// Keep an empty, expired checkout pending for a full day to allow delayed bank-transfer or USSD settlement.
export const FLUTTERWAVE_ABANDONMENT_GRACE_MS = 24 * 60 * 60 * 1000;

const checkoutExpiresAt = (payment) => {
  const configuredExpiry = Date.parse(payment.metadata?.checkoutExpiresAt);
  if (Number.isFinite(configuredExpiry)) return configuredExpiry;
  return payment.createdAt instanceof Date
    ? payment.createdAt.getTime() + FLUTTERWAVE_CHECKOUT_SESSION_MS
    : Number.POSITIVE_INFINITY;
};

export const isFlutterwaveAbandonmentResolutionDue = (payment, now = new Date()) => {
  if (payment.provider !== 'FLUTTERWAVE'
    || !['PENDING', 'PROCESSING'].includes(payment.status)) return false;
  const cancellationRequestedAt = Date.parse(payment.metadata?.cancellationRequestedAt);
  const uncertaintyPeriodStartsAt = Number.isFinite(cancellationRequestedAt)
    ? Math.max(checkoutExpiresAt(payment), cancellationRequestedAt)
    : checkoutExpiresAt(payment);
  return uncertaintyPeriodStartsAt + FLUTTERWAVE_ABANDONMENT_GRACE_MS <= now.getTime();
};
