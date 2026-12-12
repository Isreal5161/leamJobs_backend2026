import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';

const returnPath = '/api/payments/flutterwave/return';
const validProviderReference = (value) => (
  typeof value === 'string'
  && value.length <= 200
  && /^[a-z0-9._-]+$/i.test(value)
);

const signProviderReference = (providerReference) => createHmac('sha256', env.JWT_SECRET || '')
  .update(`flutterwave-return:${providerReference}`)
  .digest('hex');

export const buildFlutterwaveReturnUrl = (providerReference, frontendBaseUrl) => {
  if (!validProviderReference(providerReference)) {
    throw new Error('A valid LeamJobs Flutterwave payment reference is required');
  }
  const callbackUrl = env.FLUTTERWAVE_RETURN_URL
    ? new URL(env.FLUTTERWAVE_RETURN_URL)
    : new URL(returnPath, frontendBaseUrl);
  if (callbackUrl.pathname !== returnPath || callbackUrl.search || callbackUrl.hash) {
    throw new Error('FLUTTERWAVE_RETURN_URL must be the public Flutterwave return endpoint');
  }
  if (env.NODE_ENV === 'production' && callbackUrl.protocol !== 'https:') {
    throw new Error('FLUTTERWAVE_RETURN_URL must use HTTPS in production');
  }
  callbackUrl.searchParams.set('providerReference', providerReference);
  callbackUrl.searchParams.set('state', signProviderReference(providerReference));
  return callbackUrl.toString();
};

export const verifyFlutterwaveReturnState = (providerReference, state) => {
  if (!validProviderReference(providerReference)
    || typeof state !== 'string'
    || !/^[a-f0-9]{64}$/i.test(state)) return false;
  const expected = Buffer.from(signProviderReference(providerReference), 'hex');
  const supplied = Buffer.from(state, 'hex');
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
};
