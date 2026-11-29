import { jest } from '@jest/globals';

const canonicalEmployerId = '11111111-1111-4111-8111-111111111111';
const contractId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const providerReference = 'leamjobs_contract_reference';
const paymentService = {
  cancelEmployerContractPayment: jest.fn(),
  handleFlutterwaveWebhook: jest.fn(),
  getEmployerContractPaymentStatus: jest.fn(),
  getPaystackContractReturnUrl: jest.fn(),
  initializeContractPayment: jest.fn(),
  verifyContractPayment: jest.fn(),
};
const getLeamJobsEmployerIdentity = jest.fn();

jest.unstable_mockModule('../src/services/contractPayment.service.js', () => paymentService);
jest.unstable_mockModule('../src/services/leamjobsEmployer.service.js', () => ({ getLeamJobsEmployerIdentity }));

const {
  cancelAdminContractPayment,
  getAdminContractPaymentStatusController,
  initializeAdminContractPayment,
  getEmployerContractPaymentStatusController,
} = await import('../src/controllers/contract.controller.js');

const createResponse = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const req = (body = {}) => ({
  user: { sub: 'staff-admin-id' },
  params: { contractId },
  body,
  get: jest.fn(),
});

beforeEach(() => {
  jest.resetAllMocks();
  getLeamJobsEmployerIdentity.mockResolvedValue({ userId: canonicalEmployerId });
});

test('admin initialization uses the canonical LeamJobs employer and result return path', async () => {
  const res = createResponse();
  paymentService.initializeContractPayment.mockResolvedValue({ payment: { providerReference } });

  await initializeAdminContractPayment(req({ idempotencyKey: 'fresh-key' }), res, jest.fn());

  expect(paymentService.initializeContractPayment).toHaveBeenCalledWith({
    contractId,
    employerId: canonicalEmployerId,
    idempotencyKey: 'fresh-key',
    redirectPath: `/admin/contracts/payment-result?contractId=${contractId}`,
  });
  expect(res.status).toHaveBeenCalledWith(200);
});

test('admin status and cancellation use the canonical owner and mark the trusted funding context', async () => {
  const status = { payment: { status: 'SUCCESSFUL' }, contract: { type: 'FREELANCE_PROJECT' } };
  paymentService.getEmployerContractPaymentStatus.mockResolvedValue(status);
  paymentService.cancelEmployerContractPayment.mockResolvedValue(status);

  const statusRes = createResponse();
  await getAdminContractPaymentStatusController(req({ providerReference, transactionId: 456 }), statusRes, jest.fn());
  expect(paymentService.getEmployerContractPaymentStatus).toHaveBeenCalledWith({
    contractId,
    employerId: canonicalEmployerId,
    providerReference,
    transactionId: '456',
  });
  expect(statusRes.json).toHaveBeenCalledWith({
    success: true,
    data: { ...status, fundingContext: 'ADMIN' },
  });

  const cancelRes = createResponse();
  await cancelAdminContractPayment(req({ providerReference }), cancelRes, jest.fn());
  expect(paymentService.cancelEmployerContractPayment).toHaveBeenCalledWith({
    contractId,
    employerId: canonicalEmployerId,
    providerReference,
    transactionId: undefined,
  });
  expect(cancelRes.json).toHaveBeenCalledWith({
    success: true,
    data: { ...status, fundingContext: 'ADMIN' },
  });
});

test('employer payment status remains scoped to the authenticated employer', async () => {
  const employerReq = {
    ...req({ providerReference }),
    user: { sub: 'authenticated-employer-id' },
  };
  const res = createResponse();
  paymentService.getEmployerContractPaymentStatus.mockResolvedValue({ payment: { status: 'PENDING' } });

  await getEmployerContractPaymentStatusController(employerReq, res, jest.fn());

  expect(paymentService.getEmployerContractPaymentStatus).toHaveBeenCalledWith({
    contractId,
    employerId: 'authenticated-employer-id',
    providerReference,
    transactionId: undefined,
  });
  expect(res.json).toHaveBeenCalledWith({
    success: true,
    data: { payment: { status: 'PENDING' }, fundingContext: 'EMPLOYER' },
  });
});
