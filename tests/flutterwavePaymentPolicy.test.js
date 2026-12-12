import { FLUTTERWAVE_ABANDONMENT_GRACE_MS, isFlutterwaveAbandonmentResolutionDue } from '../src/utils/flutterwavePaymentPolicy.js';

const checkoutExpiresAt = new Date('2026-12-01T12:15:00.000Z');
const payment = (overrides = {}) => ({
  provider: 'FLUTTERWAVE',
  status: 'PROCESSING',
  createdAt: new Date('2026-12-01T12:00:00.000Z'),
  metadata: { checkoutExpiresAt: checkoutExpiresAt.toISOString() },
  ...overrides,
});

test('checkout expiry starts a documented 24-hour settlement grace period', () => {
  expect(FLUTTERWAVE_ABANDONMENT_GRACE_MS).toBe(24 * 60 * 60 * 1000);
  expect(isFlutterwaveAbandonmentResolutionDue(
    payment(),
    new Date(checkoutExpiresAt.getTime() + FLUTTERWAVE_ABANDONMENT_GRACE_MS - 1),
  )).toBe(false);
  expect(isFlutterwaveAbandonmentResolutionDue(
    payment(),
    new Date(checkoutExpiresAt.getTime() + FLUTTERWAVE_ABANDONMENT_GRACE_MS),
  )).toBe(true);
});

test('explicit cancellation starts the settlement grace period no earlier than cancellation time', () => {
  const cancellationRequestedAt = new Date('2026-12-02T18:00:00.000Z');
  expect(isFlutterwaveAbandonmentResolutionDue(
    payment({ metadata: { checkoutExpiresAt: checkoutExpiresAt.toISOString(), cancellationRequestedAt: cancellationRequestedAt.toISOString() } }),
    new Date(cancellationRequestedAt.getTime() + FLUTTERWAVE_ABANDONMENT_GRACE_MS - 1),
  )).toBe(false);
  expect(isFlutterwaveAbandonmentResolutionDue(
    payment({ metadata: { checkoutExpiresAt: checkoutExpiresAt.toISOString(), cancellationRequestedAt: cancellationRequestedAt.toISOString() } }),
    new Date(cancellationRequestedAt.getTime() + FLUTTERWAVE_ABANDONMENT_GRACE_MS),
  )).toBe(true);
});

test('policy never closes non-Flutterwave or already terminal payments', () => {
  const dueAt = new Date(checkoutExpiresAt.getTime() + FLUTTERWAVE_ABANDONMENT_GRACE_MS);
  expect(isFlutterwaveAbandonmentResolutionDue(payment({ provider: 'PAYSTACK' }), dueAt)).toBe(false);
  expect(isFlutterwaveAbandonmentResolutionDue(payment({ status: 'FAILED' }), dueAt)).toBe(false);
});
