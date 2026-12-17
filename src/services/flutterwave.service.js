import crypto from 'node:crypto';
import { env } from '../config/env.js';

export const FLUTTERWAVE_CHECKOUT_SESSION_MINUTES = 15;
export const FLUTTERWAVE_CHECKOUT_SESSION_MS = FLUTTERWAVE_CHECKOUT_SESSION_MINUTES * 60 * 1000;

export class FlutterwaveConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FlutterwaveConfigurationError';
    this.status = 503;
  }
}

export class FlutterwaveRequestError extends Error {
  constructor(message, {
    outcomeUnknown = false,
    status = 502,
    originalHttpStatus,
    providerStatus,
    providerCode,
    providerMessage,
    retryAfterMs,
    transactionNotFound = false,
    referenceEndpointUnavailable = false,
  } = {}) {
    super(message);
    this.name = 'FlutterwaveRequestError';
    this.status = status;
    this.outcomeUnknown = outcomeUnknown;
    if (originalHttpStatus !== undefined) this.originalHttpStatus = originalHttpStatus;
    if (providerStatus !== undefined) this.providerStatus = providerStatus;
    if (providerCode !== undefined) this.providerCode = providerCode;
    this.providerMessage = sanitizeFlutterwaveProviderMessage(providerMessage);
    if (Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0) this.retryAfterMs = retryAfterMs;
    this.transactionNotFound = transactionNotFound;
    this.referenceEndpointUnavailable = referenceEndpointUnavailable;
  }
}

export const sanitizeFlutterwaveProviderMessage = (value) => {
  if (typeof value !== 'string') return null;

  const sanitized = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:(?:FLWSECK|FLWPUBK)(?:_(?:TEST|LIVE))?-[A-Za-z0-9_-]{8,}|(?:sk|pk)_(?:test|live)_[A-Za-z0-9_-]{8,})\b/gi, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(
      /\b(api[\s_-]?key|client[\s_-]?secret|private[\s_-]?key|encryption[\s_-]?key|secret(?:[\s_-]?key)?|access[\s_-]?token|refresh[\s_-]?token|webhook[\s_-]?(?:secret|hash|token)|authorization|password|token|jwt)\b\s*[:=]\s*(?:Bearer\s+\[REDACTED\]|"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1=[REDACTED]',
    )
    .replace(/(?:\+?\d[\d\s().-]*\d)/g, (sequence) => (
      sequence.replace(/\D/g, '').length >= 7 ? '[REDACTED]' : sequence
    ))
    .trim();

  return sanitized ? sanitized.slice(0, 200) : null;
};

const safeProviderStatus = (value) => (
  value === 'error' || value === 'success' ? value : undefined
);

const safeProviderCode = (value) => (
  typeof value === 'string' && /^[A-Z][A-Z_]{0,63}$/.test(value) ? value : undefined
);

const isTransactionNotFoundResponse = (response, payload) => (
  payload?.status === 'error'
  && payload?.data === null
  && typeof payload?.message === 'string'
  && /^no transaction was found for this id\.?$/i.test(payload.message.trim())
  && response.status !== 401
  && response.status !== 403
  && response.status !== 408
  && response.status !== 429
  && response.status < 500
);

const isReferenceEndpointUnavailableResponse = (response, payload) => (
  [404, 405, 501].includes(response.status)
  && payload?.status === 'error'
  && payload?.data === null
  && typeof payload?.message === 'string'
  && /(?:route|endpoint|method).*(?:not found|unsupported|not supported)/i.test(payload.message)
);

const parseRetryAfter = (value, now = Date.now()) => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.min(Math.max(Math.ceil(delay), 0), 24 * 60 * 60 * 1000) : undefined;
};

const requireSecretKey = () => {
  if (!env.FLUTTERWAVE_SECRET_KEY) {
    throw new FlutterwaveConfigurationError('Flutterwave payment configuration is unavailable');
  }
};

export const isFlutterwaveConfigured = () => Boolean(env.FLUTTERWAVE_SECRET_KEY);

const requestFlutterwave = async (path, options = {}) => {
  requireSecretKey();
  const { timeoutMs, ...requestOptions } = options;
  let response;
  try {
    response = await fetch(`${env.FLUTTERWAVE_BASE_URL}${path}`, {
      ...requestOptions,
      ...(Number.isInteger(timeoutMs) && timeoutMs > 0
        ? { signal: AbortSignal.timeout(timeoutMs) }
        : {}),
      headers: {
        Authorization: `Bearer ${env.FLUTTERWAVE_SECRET_KEY}`,
        'Content-Type': 'application/json',
        ...(requestOptions.headers ?? {}),
      },
    });
  } catch {
    throw new FlutterwaveRequestError('Flutterwave request outcome is unknown and requires reconciliation', { outcomeUnknown: true });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    if (response.ok) {
      throw new FlutterwaveRequestError('Flutterwave returned an invalid response', { outcomeUnknown: true });
    }
    payload = null;
  }
  if (!response.ok || payload?.status === 'error') {
    const providerRejected = payload?.status === 'error';
    const unknownOutcome = response.status >= 500;
    const status = unknownOutcome
      ? 502
      : response.status === 401 || response.status === 403
        ? 503
        : providerRejected || (response.status >= 400 && response.status < 500)
          ? 422
          : 502;
    throw new FlutterwaveRequestError(
      providerRejected
        ? 'Flutterwave declined this operation. Contact support if the issue persists.'
        : 'Flutterwave is currently unable to process this operation.',
      {
      outcomeUnknown: unknownOutcome,
      status,
      originalHttpStatus: response.status,
      providerStatus: safeProviderStatus(payload?.status),
      providerCode: safeProviderCode(payload?.code),
      providerMessage: payload?.message,
      retryAfterMs: parseRetryAfter(response.headers?.get?.('retry-after')),
      transactionNotFound: isTransactionNotFoundResponse(response, payload),
      referenceEndpointUnavailable: isReferenceEndpointUnavailableResponse(response, payload),
      },
    );
  }
  return payload;
};

export const initializeFlutterwavePayment = async ({ amount, currency, email, customerName, txRef, meta, redirectUrl, title = 'LeamJobs contract funding' }) => {
  const payload = await requestFlutterwave('/payments', {
    method: 'POST',
    body: JSON.stringify({
      tx_ref: txRef,
      amount,
      currency,
      redirect_url: redirectUrl || env.FLUTTERWAVE_REDIRECT_URL || undefined,
      payment_options: 'card,banktransfer,ussd',
      customer: { email, ...(customerName ? { name: customerName } : {}) },
      meta,
      configurations: { session_duration: FLUTTERWAVE_CHECKOUT_SESSION_MINUTES },
      customizations: { title },
    }),
  });

  if (!payload?.data?.link) {
    throw new FlutterwaveRequestError('Flutterwave did not return a checkout link', { outcomeUnknown: true });
  }
  return { checkoutUrl: payload.data.link, providerReference: payload.data.tx_ref || txRef };
};

export const verifyFlutterwaveTransaction = async (transactionId) => {
  if (!transactionId || !/^\d+$/.test(String(transactionId))) {
    throw new FlutterwaveRequestError('A valid Flutterwave transaction ID is required');
  }
  const payload = await requestFlutterwave(`/transactions/${encodeURIComponent(transactionId)}/verify`, {
    method: 'GET',
    timeoutMs: 15_000,
  });
  if (!payload?.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
    throw new FlutterwaveRequestError('Flutterwave returned no valid transaction data', { outcomeUnknown: true });
  }
  return payload.data;
};

export const getFlutterwaveTransactionsByReference = async ({ txRef, from, to, page = 1 }) => {
  const validDate = (value) => (
    typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00.000Z`))
    && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value
  );
  if (typeof txRef !== 'string' || !txRef.trim()
    || !validDate(from)
    || !validDate(to)
    || Date.parse(`${to}T00:00:00.000Z`) < Date.parse(`${from}T00:00:00.000Z`)
    || Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`) > 30 * 24 * 60 * 60 * 1000
    || !Number.isInteger(page) || page < 1) {
    throw new FlutterwaveRequestError('A valid Flutterwave transaction reference and maximum 31-day date range are required', { status: 422 });
  }
  const query = new URLSearchParams({ from, to, tx_ref: txRef, page: String(page) });
  const payload = await requestFlutterwave(`/transactions?${query.toString()}`, {
    method: 'GET',
    timeoutMs: 15_000,
  });
  if (!payload || payload.status !== 'success' || !Array.isArray(payload.data)) {
    throw new FlutterwaveRequestError('Flutterwave returned an invalid transaction list', { outcomeUnknown: true });
  }
  const totalPages = payload.meta?.page_info?.total_pages;
  if (!Number.isInteger(totalPages) || totalPages < 0) {
    throw new FlutterwaveRequestError('Flutterwave returned invalid transaction pagination', { outcomeUnknown: true });
  }
  if (payload.data.length && totalPages === 0) {
    throw new FlutterwaveRequestError('Flutterwave returned inconsistent transaction pagination', { outcomeUnknown: true });
  }
  for (const transaction of payload.data) {
    const id = String(transaction?.id ?? transaction?.transaction_id ?? '');
    const reference = String(transaction?.tx_ref ?? transaction?.reference ?? '');
    if (!/^\d{1,32}$/.test(id) || reference !== txRef) {
      throw new FlutterwaveRequestError('Flutterwave returned an invalid transaction list entry', { outcomeUnknown: true });
    }
  }
  return {
    transactions: payload.data,
    totalPages: totalPages ?? (payload.data.length ? 1 : 0),
  };
};

export const getFlutterwaveTransactionByReference = async (txRef) => {
  if (typeof txRef !== 'string' || !txRef.trim()) {
    throw new FlutterwaveRequestError('A valid Flutterwave transaction reference is required', { status: 422 });
  }
  const query = new URLSearchParams({ tx_ref: txRef });
  const payload = await requestFlutterwave(`/transactions/verify_by_reference?${query.toString()}`, {
    method: 'GET',
    timeoutMs: 15_000,
  });
  if (!payload || typeof payload !== 'object' || payload.status !== 'success') {
    throw new FlutterwaveRequestError('Flutterwave returned an invalid reference lookup response', { outcomeUnknown: true });
  }
  const data = payload?.data;
  if (Array.isArray(data)) {
    const totalPages = payload.meta?.page_info?.total_pages;
    if (!Number.isInteger(totalPages) || totalPages < 0) {
      throw new FlutterwaveRequestError('Flutterwave returned invalid reference lookup pagination', { outcomeUnknown: true });
    }
    if (totalPages !== undefined && totalPages > 1) {
      throw new FlutterwaveRequestError('Flutterwave returned an incomplete paginated reference lookup', { outcomeUnknown: true });
    }
    if (data.length && totalPages === 0) {
      throw new FlutterwaveRequestError('Flutterwave returned inconsistent reference lookup pagination', { outcomeUnknown: true });
    }
    for (const transaction of data) {
      const id = String(transaction?.id ?? transaction?.transaction_id ?? '');
      const reference = String(transaction?.tx_ref ?? transaction?.reference ?? '');
      if (!/^\d{1,32}$/.test(id) || reference !== txRef) {
        throw new FlutterwaveRequestError('Flutterwave returned an invalid reference lookup transaction', { outcomeUnknown: true });
      }
    }
    return { transactions: data, totalPages: data.length ? totalPages ?? 1 : totalPages ?? 0 };
  }
  if (!data || typeof data !== 'object') {
    throw new FlutterwaveRequestError('Flutterwave returned an invalid reference lookup response', { outcomeUnknown: true });
  }
  const id = String(data.id ?? data.transaction_id ?? '');
  const reference = String(data.tx_ref ?? data.reference ?? '');
  if (!/^\d{1,32}$/.test(id) || reference !== txRef) {
    throw new FlutterwaveRequestError('Flutterwave returned an invalid reference lookup transaction', { outcomeUnknown: true });
  }
  return { transactions: [data], totalPages: 1 };
};

export const getFlutterwaveBanks = async (countryCode = 'NG') => {
  const payload = await requestFlutterwave(`/banks/${encodeURIComponent(countryCode)}`, { method: 'GET' });
  if (!Array.isArray(payload?.data)) {
    throw new FlutterwaveRequestError('Flutterwave returned an invalid bank list');
  }
  return payload.data
    .filter((bank) => bank && bank.code !== undefined && typeof bank.name === 'string')
    .map((bank) => ({ code: String(bank.code), name: bank.name }));
};

export const resolveFlutterwaveBankAccount = async ({ accountNumber, bankCode }) => {
  const payload = await requestFlutterwave('/accounts/resolve', {
    method: 'POST',
    body: JSON.stringify({ account_number: accountNumber, account_bank: bankCode }),
  });
  const accountName = payload?.data?.account_name;
  if (typeof accountName !== 'string' || !accountName.trim()) {
    throw new FlutterwaveRequestError('Flutterwave could not verify the bank account', { outcomeUnknown: false });
  }
  return { accountName: accountName.trim() };
};

export const createFlutterwaveTransfer = async ({
  amount,
  accountNumber,
  bankCode,
  beneficiaryName,
  reference,
  narration,
  currency = 'NGN',
  debitCurrency = currency,
  meta,
}) => {
  if (!['NGN', 'USD'].includes(currency) || debitCurrency !== currency) {
    throw new FlutterwaveRequestError('Flutterwave withdrawals require a supported matching transfer and debit currency', { status: 422 });
  }
  if (currency === 'USD') {
    const numericAmount = Number(amount);
    const requiredMetadata = ['routing_number', 'swift_code', 'bank_name', 'account_type', 'beneficiary_address', 'postal_code', 'street_number', 'street_name'];
    if (!Number.isSafeInteger(numericAmount) || numericAmount <= 0
      || !Array.isArray(meta) || meta.length !== 1
      || requiredMetadata.some((key) => !String(meta[0]?.[key] ?? '').trim())
      || !['checking', 'depository'].includes(String(meta[0]?.account_type ?? '').toLowerCase())) {
      throw new FlutterwaveRequestError('Flutterwave USD transfers require a whole-unit amount and complete beneficiary banking metadata', { status: 422 });
    }
  }
  const payload = await requestFlutterwave('/transfers', {
    method: 'POST',
    body: JSON.stringify({
      amount: Number(amount),
      ...(bankCode ? { account_bank: bankCode } : {}),
      account_number: accountNumber,
      beneficiary_name: beneficiaryName,
      currency,
      debit_currency: debitCurrency,
      reference,
      narration,
      ...(meta ? { meta } : {}),
    }),
  });
  if (!payload?.data || payload.data.id === undefined || payload.data.id === null || !payload.data.reference) {
    throw new FlutterwaveRequestError('Flutterwave did not return a transfer result', { outcomeUnknown: true });
  }
  return payload.data;
};

export const getFlutterwaveTransferById = async (transferId) => {
  if (!transferId || !/^\d+$/.test(String(transferId))) {
    throw new FlutterwaveRequestError('A valid Flutterwave transfer ID is required');
  }
  const payload = await requestFlutterwave(`/transfers/${encodeURIComponent(transferId)}`, {
    method: 'GET',
    timeoutMs: 15_000,
  });
  const transfer = payload?.data;
  const validStatuses = new Set([
    'SUCCESSFUL', 'SUCCESS', 'FAILED', 'CANCELLED', 'REVERSED',
    'NEW', 'PENDING', 'QUEUED', 'PROCESSING', 'RETRYING',
  ]);
  if (!transfer || typeof transfer !== 'object' || Array.isArray(transfer)
    || String(transfer.id ?? '') !== String(transferId)
    || typeof transfer.reference !== 'string' || !transfer.reference.trim()
    || !Number.isFinite(Number(transfer.amount)) || Number(transfer.amount) <= 0
    || typeof transfer.currency !== 'string' || !/^[A-Z]{3}$/i.test(transfer.currency)
    || typeof transfer.status !== 'string'
    || !validStatuses.has(transfer.status.trim().toUpperCase())) {
    throw new FlutterwaveRequestError('Flutterwave returned an invalid transfer verification response', { outcomeUnknown: true });
  }
  return transfer;
};

export const normalizeFlutterwaveTransferStatus = (status) => {
  switch (String(status ?? '').trim().toUpperCase()) {
    case 'SUCCESSFUL':
    case 'SUCCESS':
      return 'SUCCESSFUL';
    case 'FAILED':
    case 'CANCELLED':
      return 'FAILED';
    case 'REVERSED':
      return 'REVERSED';
    case 'NEW':
    case 'PENDING':
    case 'QUEUED':
    case 'PROCESSING':
    case 'RETRYING':
    default:
      return 'PROCESSING';
  }
};

export const assertFlutterwaveWebhookSignature = (signature) => {
  if (!env.FLUTTERWAVE_SECRET_HASH || !signature) {
    throw new FlutterwaveConfigurationError('Flutterwave webhook verification is unavailable');
  }
  const expected = Buffer.from(env.FLUTTERWAVE_SECRET_HASH);
  const received = Buffer.from(String(signature));
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    const error = new Error('Invalid Flutterwave webhook signature');
    error.status = 401;
    throw error;
  }
};