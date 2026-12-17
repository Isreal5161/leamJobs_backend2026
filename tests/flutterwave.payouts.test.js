import { jest } from '@jest/globals';

process.env.NODE_ENV = 'test';
process.env.FLW_SECRET_KEY = 'flutterwave-test-secret';

const fetchMock = jest.fn();
global.fetch = fetchMock;
const {
  createFlutterwaveTransfer,
  getFlutterwaveBanks,
  getFlutterwaveTransactionByReference,
  getFlutterwaveTransactionsByReference,
  getFlutterwaveTransferById,
  initializeFlutterwavePayment,
  normalizeFlutterwaveTransferStatus,
  resolveFlutterwaveBankAccount,
} = await import('../src/services/flutterwave.service.js');

const response = (data, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: jest.fn().mockResolvedValue(data),
});

afterEach(() => jest.clearAllMocks());

test('loads bank codes from Flutterwave for the requested country', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', data: [{ code: '058', name: 'GTBank PLC' }] }));

  await expect(getFlutterwaveBanks('NG')).resolves.toEqual([{ code: '058', name: 'GTBank PLC' }]);
  expect(fetchMock.mock.calls[0][0]).toBe('https://api.flutterwave.com/v3/banks/NG');
});

test('resolves Nigerian bank account details without trusting a client account name', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', data: { account_number: '0123456789', account_name: 'Jane Doe' } }));

  await expect(resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })).resolves.toEqual({ accountName: 'Jane Doe' });
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.flutterwave.com/v3/accounts/resolve');
  expect(JSON.parse(options.body)).toEqual({ account_number: '0123456789', account_bank: '058' });
});

test('initializes hosted Flutterwave checkout with a 15-minute session duration', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', data: { link: 'https://checkout.test', tx_ref: 'contract-ref' } }));

  await expect(initializeFlutterwavePayment({
    amount: '525000.00',
    currency: 'NGN',
    email: 'employer@example.com',
    txRef: 'contract-ref',
    meta: { contractId: 'contract-id' },
  })).resolves.toEqual({ checkoutUrl: 'https://checkout.test', providerReference: 'contract-ref' });

  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.flutterwave.com/v3/payments');
  expect(JSON.parse(options.body).configurations).toEqual({ session_duration: 15 });
});

test('lists Flutterwave transactions by reference with the supplied date range and page', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'success',
    data: [{ id: 12345, tx_ref: 'contract-ref' }],
    meta: { page_info: { total_pages: 2 } },
  }));

  await expect(getFlutterwaveTransactionsByReference({
    txRef: 'contract-ref',
    from: '2026-10-11',
    to: '2026-10-12',
    page: 2,
  })).resolves.toEqual({ transactions: [{ id: 12345, tx_ref: 'contract-ref' }], totalPages: 2 });

  const [url] = fetchMock.mock.calls[0];
  const requestUrl = new URL(url);
  expect(requestUrl.pathname).toBe('/v3/transactions');
  expect(requestUrl.searchParams.get('tx_ref')).toBe('contract-ref');
  expect(requestUrl.searchParams.get('from')).toBe('2026-10-11');
  expect(requestUrl.searchParams.get('to')).toBe('2026-10-12');
  expect(requestUrl.searchParams.get('page')).toBe('2');
});

test('accepts valid empty transaction search results with zero pages', async () => {
  fetchMock.mockResolvedValueOnce(response({ status: 'success', data: [], meta: { page_info: { total_pages: 0 } } }));
  await expect(getFlutterwaveTransactionsByReference({
    txRef: 'subscription-ref',
    from: '2026-12-01',
    to: '2026-12-14',
  })).resolves.toEqual({ transactions: [], totalPages: 0 });

  fetchMock.mockResolvedValueOnce(response({
    status: 'success',
    data: [],
    meta: { page_info: { total_pages: 1 } },
  }));
  await expect(getFlutterwaveTransactionsByReference({
    txRef: 'subscription-ref',
    from: '2026-12-01',
    to: '2026-12-14',
  })).resolves.toEqual({ transactions: [], totalPages: 1 });
});

test('rejects empty transaction lists without pagination metadata as incomplete', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', data: [] }));
  await expect(getFlutterwaveTransactionsByReference({
    txRef: 'subscription-ref',
    from: '2026-12-01',
    to: '2026-12-14',
  })).rejects.toMatchObject({ name: 'FlutterwaveRequestError', outcomeUnknown: true });
});

test('rejects transaction rows paired with zero pages as inconsistent provider data', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'success',
    data: [{ id: 12345, tx_ref: 'subscription-ref' }],
    meta: { page_info: { total_pages: 0 } },
  }));
  await expect(getFlutterwaveTransactionsByReference({
    txRef: 'subscription-ref',
    from: '2026-12-01',
    to: '2026-12-14',
  })).rejects.toMatchObject({ name: 'FlutterwaveRequestError' });
});

test.each([
  ['over 31 days', '2026-01-01', '2026-02-01'],
  ['invalid calendar date', '2026-02-30', '2026-03-01'],
  ['reversed dates', '2026-02-02', '2026-02-01'],
])('rejects transaction searches with %s', async (_label, from, to) => {
  await expect(getFlutterwaveTransactionsByReference({
    txRef: 'subscription-ref',
    from,
    to,
  })).rejects.toMatchObject({ name: 'FlutterwaveRequestError', status: 422 });
  expect(fetchMock).not.toHaveBeenCalled();
});

test('accepts a transaction search spanning exactly 31 calendar days', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', data: [], meta: { page_info: { total_pages: 0 } } }));

  await expect(getFlutterwaveTransactionsByReference({
    txRef: 'subscription-ref',
    from: '2026-01-01',
    to: '2026-01-31',
  })).resolves.toEqual({ transactions: [], totalPages: 0 });
});

test.each([
  ['missing transaction id', { id: null, tx_ref: 'subscription-ref' }],
  ['wrong transaction reference', { id: 12345, tx_ref: 'another-ref' }],
])('rejects list entries with %s', async (_label, transaction) => {
  fetchMock.mockResolvedValue(response({
    status: 'success',
    data: [transaction],
    meta: { page_info: { total_pages: 1 } },
  }));
  await expect(getFlutterwaveTransactionsByReference({
    txRef: 'subscription-ref',
    from: '2026-12-01',
    to: '2026-12-14',
  })).rejects.toMatchObject({ name: 'FlutterwaveRequestError', outcomeUnknown: true });
});

test('supports exact Flutterwave transaction lookup by reference', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'success',
    data: { id: 12345, tx_ref: 'subscription-ref' },
  }));
  await expect(getFlutterwaveTransactionByReference('subscription-ref')).resolves.toEqual({
    transactions: [{ id: 12345, tx_ref: 'subscription-ref' }],
    totalPages: 1,
  });
  const [url] = fetchMock.mock.calls[0];
  const parsedUrl = new URL(url);
  expect(parsedUrl.pathname).toBe('/v3/transactions/verify_by_reference');
  expect(parsedUrl.searchParams.get('tx_ref')).toBe('subscription-ref');
});

test('accepts an explicitly successful empty exact-reference result', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'success',
    data: [],
    meta: { page_info: { total_pages: 0 } },
  }));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .resolves.toEqual({ transactions: [], totalPages: 0 });
});

test('rejects empty exact-reference arrays without pagination metadata as incomplete', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', data: [] }));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({ name: 'FlutterwaveRequestError', outcomeUnknown: true });
});

test.each([200, 400])('classifies Flutterwave documented transaction-not-found response at HTTP %s', async (httpStatus) => {
  fetchMock.mockResolvedValue(response({
    status: 'error',
    message: 'No transaction was found for this id',
    data: null,
  }, httpStatus));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({
      name: 'FlutterwaveRequestError',
      transactionNotFound: true,
      referenceEndpointUnavailable: false,
      originalHttpStatus: httpStatus,
      providerStatus: 'error',
    });
});

test('does not classify generic provider 400 responses as transaction-not-found', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'error',
    message: 'Invalid request parameters',
    data: null,
  }, 400));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({
      name: 'FlutterwaveRequestError',
      transactionNotFound: false,
      referenceEndpointUnavailable: false,
      originalHttpStatus: 400,
    });
});

test.each([401, 403, 408, 429, 500, 503])('does not classify HTTP %s as a not-found result', async (httpStatus) => {
  fetchMock.mockResolvedValue(response({
    status: 'error',
    message: 'No transaction was found for this id',
    data: null,
  }, httpStatus));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({
      name: 'FlutterwaveRequestError',
      transactionNotFound: false,
      referenceEndpointUnavailable: false,
      originalHttpStatus: httpStatus,
    });
});

test('classifies an explicitly unavailable reference endpoint separately', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'error',
    message: 'Route not found',
    data: null,
  }, 404));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({
      name: 'FlutterwaveRequestError',
      transactionNotFound: false,
      referenceEndpointUnavailable: true,
      originalHttpStatus: 404,
    });
});

test('does not fall back for an unstructured HTTP 404 response', async () => {
  fetchMock.mockResolvedValue(response({ message: 'Not found' }, 404));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({
      name: 'FlutterwaveRequestError',
      transactionNotFound: false,
      referenceEndpointUnavailable: false,
      originalHttpStatus: 404,
    });
});

test('malformed HTTP 200 provider JSON remains an unknown outcome', async () => {
  const malformedResponse = response(null, 200);
  malformedResponse.json.mockRejectedValue(new SyntaxError('invalid JSON'));
  fetchMock.mockResolvedValue(malformedResponse);

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({
      name: 'FlutterwaveRequestError',
      outcomeUnknown: true,
      transactionNotFound: false,
    });
});

test('malformed HTTP 400 provider JSON is not classified as transaction-not-found', async () => {
  const malformedResponse = response(null, 400);
  malformedResponse.json.mockRejectedValue(new SyntaxError('invalid JSON'));
  fetchMock.mockResolvedValue(malformedResponse);

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({
      name: 'FlutterwaveRequestError',
      outcomeUnknown: false,
      transactionNotFound: false,
      originalHttpStatus: 400,
    });
});

test.each([
  ['missing status', { data: [] }],
  ['missing data', { status: 'success' }],
  ['null data', { status: 'success', data: null }],
  ['wrong data type', { status: 'success', data: 'no transactions' }],
  ['empty envelope', {}],
  ['malformed transaction', { status: 'success', data: {} }],
  ['unrelated transaction reference', { status: 'success', data: { id: 12345, tx_ref: 'another-ref' } }],
  ['invalid pagination', { status: 'success', data: [], meta: { page_info: { total_pages: -1 } } }],
])('rejects exact-reference response with %s instead of treating it as empty', async (_label, payload) => {
  fetchMock.mockResolvedValue(response(payload));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({ name: 'FlutterwaveRequestError', outcomeUnknown: true });
});

test.each([400, 401, 403, 429, 503])('does not treat HTTP %s as an empty exact-reference result', async (httpStatus) => {
  fetchMock.mockResolvedValue(response({
    status: 'error',
    message: 'Provider lookup failed',
    data: null,
  }, httpStatus));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({ name: 'FlutterwaveRequestError', originalHttpStatus: httpStatus });
});

test('does not treat a network failure as an empty exact-reference result', async () => {
  fetchMock.mockRejectedValue(new Error('network unavailable'));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({ name: 'FlutterwaveRequestError', outcomeUnknown: true });
});

test('transaction verification lookups have a bounded timeout and timeout errors stay unknown', async () => {
  fetchMock.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'));

  await expect(getFlutterwaveTransactionByReference('subscription-ref'))
    .rejects.toMatchObject({ name: 'FlutterwaveRequestError', outcomeUnknown: true });
  expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
});

test('preserves bounded provider Retry-After guidance for reconciliation backoff', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'error',
    message: 'Rate limited',
    code: 'RATE_LIMITED',
  }, 429, { 'retry-after': '120' }));
  const error = await getFlutterwaveTransactionsByReference({
    txRef: 'subscription-ref',
    from: '2026-12-01',
    to: '2026-12-14',
  }).catch((caught) => caught);
  expect(error).toMatchObject({
    status: 422,
    originalHttpStatus: 429,
    retryAfterMs: 120000,
  });
});

test('retains expected provider status and symbolic diagnostic code without retaining the payload', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'error',
    message: 'Invalid account',
    code: 'INVALID_ACCOUNT',
    data: { account_number: 'must-not-be-retained' },
  }, 422));

  const error = await resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })
    .catch((caught) => caught);

  expect(error).toMatchObject({
    status: 422,
    originalHttpStatus: 422,
    providerStatus: 'error',
    providerCode: 'INVALID_ACCOUNT',
    message: 'Flutterwave declined this operation. Contact support if the issue persists.',
  });
  expect(error).not.toHaveProperty('data');
  expect(error).not.toHaveProperty('payload');
  expect(JSON.stringify(error)).not.toContain('must-not-be-retained');
  expect(JSON.stringify(error)).not.toContain('0123456789');
});

const getFlutterwaveErrorForMessage = async (message) => {
  fetchMock.mockResolvedValue(response({ status: 'error', message }, 400));
  return resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })
    .catch((error) => error);
};

test('preserves a normal sanitized provider rejection message', async () => {
  const error = await getFlutterwaveErrorForMessage('Invalid beneficiary account');

  expect(error.providerMessage).toBe('Invalid beneficiary account');
  expect(error.message).toBe('Flutterwave declined this operation. Contact support if the issue persists.');
});

test.each([
  'Invalid bank code',
  'Invalid account details',
  'Insufficient balance',
  'Transfers to this bank are restricted',
])('preserves useful provider rejection: %s', async (message) => {
  const error = await getFlutterwaveErrorForMessage(message);

  expect(error.providerMessage).toBe(message);
});

test('redacts email addresses from provider messages', async () => {
  const error = await getFlutterwaveErrorForMessage('Account for jane.doe@example.com could not be verified');

  expect(error.providerMessage).toBe('Account for [REDACTED] could not be verified');
  expect(error.providerMessage).not.toContain('jane.doe@example.com');
});

test('redacts phone numbers and long numeric sequences from provider messages', async () => {
  const error = await getFlutterwaveErrorForMessage('Phone +234 803-123-4567 and account 123456789012 are invalid');

  expect(error.providerMessage).toBe('Phone [REDACTED] and account [REDACTED] are invalid');
  expect(JSON.stringify(error)).not.toContain('+234 803-123-4567');
  expect(JSON.stringify(error)).not.toContain('123456789012');
});

test('redacts bearer credentials, labeled secrets, and token-shaped values', async () => {
  const bearer = await getFlutterwaveErrorForMessage('Authorization: Bearer abc.def-123');
  const labeledSecret = await getFlutterwaveErrorForMessage('api_key=FLWSECK_TEST-super-secret-key token=secret-value');
  const productionSecret = await getFlutterwaveErrorForMessage('api_key=FLWSECK-production-secret-value');
  const publicKey = await getFlutterwaveErrorForMessage('public key FLWPUBK_TEST-public-value-123');
  const clientSecret = await getFlutterwaveErrorForMessage('client_secret=private-value private_key=key-value');
  const jwt = await getFlutterwaveErrorForMessage('Request token eyJabc.eyJpayload.sig was rejected');

  expect(bearer.providerMessage).toBe('Authorization=[REDACTED]');
  expect(labeledSecret.providerMessage).toBe('api_key=[REDACTED] token=[REDACTED]');
  expect(productionSecret.providerMessage).toBe('api_key=[REDACTED]');
  expect(publicKey.providerMessage).toBe('public key [REDACTED]');
  expect(clientSecret.providerMessage).toBe('client_secret=[REDACTED] private_key=[REDACTED]');
  expect(jwt.providerMessage).toBe('Request token [REDACTED] was rejected');
  expect(JSON.stringify([bearer, labeledSecret, productionSecret, publicKey, clientSecret, jwt])).not.toContain('super-secret-key');
  expect(JSON.stringify([bearer, labeledSecret, productionSecret, publicKey, clientSecret, jwt])).not.toContain('production-secret-value');
  expect(JSON.stringify([bearer, labeledSecret, productionSecret, publicKey, clientSecret, jwt])).not.toContain('public-value-123');
  expect(JSON.stringify([bearer, labeledSecret, productionSecret, publicKey, clientSecret, jwt])).not.toContain('secret-value');
  expect(JSON.stringify([bearer, labeledSecret, productionSecret, publicKey, clientSecret, jwt])).not.toContain('private-value');
  expect(JSON.stringify([bearer, labeledSecret, productionSecret, publicKey, clientSecret, jwt])).not.toContain('abc.def-123');
  expect(JSON.stringify([bearer, labeledSecret, productionSecret, publicKey, clientSecret, jwt])).not.toContain('eyJpayload');
});

test('does not preserve the raw provider message in the request error', async () => {
  const rawMessage = 'Invalid account for jane@example.com, phone +234 803-123-4567, key FLWSECK_TEST-sensitive-value';
  const error = await getFlutterwaveErrorForMessage(rawMessage);

  expect(error.providerMessage).toBe('Invalid account for [REDACTED], phone [REDACTED], key [REDACTED]');
  expect(JSON.stringify(error)).not.toContain(rawMessage);
  expect(JSON.stringify(error)).not.toContain('jane@example.com');
  expect(JSON.stringify(error)).not.toContain('+234 803-123-4567');
  expect(JSON.stringify(error)).not.toContain('sensitive-value');
});

test('truncates sanitized provider messages to 200 characters', async () => {
  const error = await getFlutterwaveErrorForMessage('x'.repeat(250));

  expect(error.providerMessage).toHaveLength(200);
});

test.each([
  ['missing', undefined],
  ['null', null],
  ['non-string', { message: 'not a string' }],
  ['empty', ' \t\r\n '],
])('uses null when the provider message is %s', async (_label, message) => {
  const error = await getFlutterwaveErrorForMessage(message);

  expect(error.providerMessage).toBeNull();
});

test('retains success as an expected provider status in an HTTP error response', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', code: 'INVALID_ACCOUNT' }, 400));

  const error = await resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })
    .catch((caught) => caught);

  expect(error).toMatchObject({ status: 422, originalHttpStatus: 400, providerStatus: 'success' });
});

test.each([
  ['numeric provider code', 1395568038],
  ['digit-only provider code', '1395568038'],
  ['bank-code-shaped provider code', '044'],
  ['account-number-shaped provider code', '0123456789'],
  ['arbitrary long provider code', 'INVALID_ACCOUNT_CODE_THAT_IS_LONGER_THAN_SIXTY_FOUR_CHARACTERS_AND_MUST_NOT_BE_RETAINED'],
])('discards %s', async (_label, code) => {
  fetchMock.mockResolvedValue(response({ status: 'error', code }, 422));

  const error = await resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })
    .catch((caught) => caught);

  expect(error).not.toHaveProperty('providerCode');
});

test('discards unexpected provider status values', async () => {
  fetchMock.mockResolvedValue(response({ status: 'account 0123456789', code: 'INVALID_ACCOUNT' }, 422));

  const error = await resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })
    .catch((caught) => caught);

  expect(error).not.toHaveProperty('providerStatus');
  expect(error).toHaveProperty('providerCode', 'INVALID_ACCOUNT');
});

test.each([401, 403])('normalizes Flutterwave HTTP %s to 503 and retains its original status', async (httpStatus) => {
  fetchMock.mockResolvedValue(response({ status: 'error', code: 'AUTH_REJECTED' }, httpStatus));

  const error = await resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })
    .catch((caught) => caught);

  expect(error).toMatchObject({
    status: 503,
    originalHttpStatus: httpStatus,
    providerStatus: 'error',
    providerCode: 'AUTH_REJECTED',
  });
});

test('normalizes Flutterwave 5xx to 502 and retains its original status', async () => {
  fetchMock.mockResolvedValue(response({ status: 'error', code: 'PROVIDER_FAILURE' }, 503));

  const error = await resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })
    .catch((caught) => caught);

  expect(error).toMatchObject({
    status: 502,
    originalHttpStatus: 503,
    providerStatus: 'error',
    providerCode: 'PROVIDER_FAILURE',
  });
});

test('normalizes other Flutterwave 4xx errors to 422', async () => {
  fetchMock.mockResolvedValue(response({ status: 'error', code: 'INVALID_ACCOUNT' }, 400));

  const error = await resolveFlutterwaveBankAccount({ accountNumber: '0123456789', bankCode: '058' })
    .catch((caught) => caught);

  expect(error).toMatchObject({ status: 422, originalHttpStatus: 400 });
});

test('creates a deterministic NGN transfer with the saved net amount', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', data: { id: 12345, status: 'NEW', amount: 95000, currency: 'NGN', reference: 'lj_wd_test' } }));

  await createFlutterwaveTransfer({
    amount: '95000.00',
    accountNumber: '0123456789',
    bankCode: '058',
    beneficiaryName: 'Jane Doe',
    reference: 'lj_wd_test',
    narration: 'LeamJobs wallet withdrawal',
  });

  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.flutterwave.com/v3/transfers');
  expect(JSON.parse(options.body)).toEqual({
    amount: 95000,
    account_bank: '058',
    account_number: '0123456789',
    beneficiary_name: 'Jane Doe',
    currency: 'NGN',
    debit_currency: 'NGN',
    reference: 'lj_wd_test',
    narration: 'LeamJobs wallet withdrawal',
  });
  expect(options.headers.Authorization).toContain(process.env.FLW_SECRET_KEY);
});

test('creates an international USD transfer with the official beneficiary metadata mapping', async () => {
  fetchMock.mockResolvedValue(response({ status: 'success', data: { id: 12346, status: 'NEW', amount: 500, currency: 'USD', reference: 'lj_wd_usd' } }));
  const meta = [{
    routing_number: '101019644',
    swift_code: 'IRVTUS3N',
    bank_name: 'BANK OF AMERICA, N.A.',
    account_type: 'checking',
    beneficiary_address: '4 Newton Street, San Francisco',
    postal_code: '94105',
    street_number: '4',
    street_name: 'Newton Street',
  }];

  await createFlutterwaveTransfer({
    amount: '500.00',
    accountNumber: '210868791872',
    beneficiaryName: 'Jane Doe',
    reference: 'lj_wd_usd',
    narration: 'LeamJobs wallet withdrawal',
    currency: 'USD',
    debitCurrency: 'USD',
    meta,
  });

  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.flutterwave.com/v3/transfers');
  expect(JSON.parse(options.body)).toEqual({
    amount: 500,
    account_number: '210868791872',
    beneficiary_name: 'Jane Doe',
    currency: 'USD',
    debit_currency: 'USD',
    reference: 'lj_wd_usd',
    narration: 'LeamJobs wallet withdrawal',
    meta,
  });
});

test('rejects USD transfers with fractional amounts or incomplete metadata before provider request', async () => {
  const transfer = {
    amount: '95.50',
    accountNumber: '210868791872',
    beneficiaryName: 'Jane Doe',
    reference: 'lj_wd_usd',
    narration: 'LeamJobs wallet withdrawal',
    currency: 'USD',
    debitCurrency: 'USD',
    meta: [],
  };
  await expect(createFlutterwaveTransfer(transfer)).rejects.toMatchObject({ status: 422 });
  await expect(createFlutterwaveTransfer({ ...transfer, amount: '95.00', meta: [{}] })).rejects.toMatchObject({ status: 422 });

  expect(fetchMock).not.toHaveBeenCalled();
});

test('fetches transfer status by provider transfer ID and normalizes lifecycle states', async () => {
  fetchMock.mockResolvedValue(response({
    status: 'success',
    data: { id: 12345, reference: 'lj_wd_usd', status: 'SUCCESSFUL', amount: 100, currency: 'USD' },
  }));

  await expect(getFlutterwaveTransferById('12345')).resolves.toMatchObject({ status: 'SUCCESSFUL' });
  expect(fetchMock.mock.calls[0][0]).toBe('https://api.flutterwave.com/v3/transfers/12345');
  expect(fetchMock.mock.calls[0][1].signal).toBeDefined();
  expect(normalizeFlutterwaveTransferStatus('NEW')).toBe('PROCESSING');
  expect(normalizeFlutterwaveTransferStatus('FAILED')).toBe('FAILED');
  expect(normalizeFlutterwaveTransferStatus('REVERSED')).toBe('REVERSED');
  await expect(getFlutterwaveTransferById('not-an-id')).rejects.toThrow(/valid Flutterwave transfer ID/);
});

test.each([
  ['missing reference', { id: 12345, status: 'SUCCESSFUL', amount: 100, currency: 'USD' }],
  ['different transfer ID', { id: 54321, reference: 'lj_wd_usd', status: 'SUCCESSFUL', amount: 100, currency: 'USD' }],
  ['unknown status', { id: 12345, reference: 'lj_wd_usd', status: 'DONE', amount: 100, currency: 'USD' }],
])('treats a malformed transfer lookup response with %s as unresolved', async (_label, data) => {
  fetchMock.mockResolvedValue(response({ status: 'success', data }));

  await expect(getFlutterwaveTransferById('12345')).rejects.toMatchObject({ outcomeUnknown: true });
});
