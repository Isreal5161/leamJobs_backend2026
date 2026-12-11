import { jest } from '@jest/globals';

process.env.NODE_ENV = 'test';

const mockScheduleCallbacks = [];
const mockScheduleHandles = [];
const mockDisconnectDatabase = jest.fn().mockResolvedValue(undefined);
const mockProcessJobAlerts = jest.fn();
const mockProcessPendingRecovery = jest.fn();
const mockProcessContractPaymentReconciliation = jest.fn();
const mockProcessSubscriptionPaymentReconciliation = jest.fn();
const mockExpireBasicAvailabilityAllowances = jest.fn();
const mockCloseEmailTransport = jest.fn();
const mockWaitForActiveEmailDispatches = jest.fn().mockResolvedValue([]);
const mockServerClose = jest.fn();
const mockHandlers = {};
const mockServer = { close: mockServerClose };

jest.unstable_mockModule('../src/app.js', () => ({
  default: { listen: jest.fn((_port, _host, callback) => { callback(); return mockServer; }) },
}));
jest.unstable_mockModule('../src/config/env.js', () => ({
  env: { PORT: 5000, HOST: 'localhost', NODE_ENV: 'test' },
}));
jest.unstable_mockModule('../src/config/database.js', () => ({
  connectDatabase: jest.fn().mockResolvedValue(undefined),
  disconnectDatabase: mockDisconnectDatabase,
}));
jest.unstable_mockModule('node-cron', () => ({
  default: {
    schedule: jest.fn((_expression, callback) => {
      mockScheduleCallbacks.push(callback);
      const handle = { stop: jest.fn() };
      mockScheduleHandles.push(handle);
      return handle;
    }),
  },
}));
jest.unstable_mockModule('../src/services/jobAlerts.service.js', () => ({
  processJobAlerts: mockProcessJobAlerts,
}));
jest.unstable_mockModule('../src/services/contractPayment.service.js', () => ({
  processPendingContractWebhookEvents: mockProcessPendingRecovery,
  processPendingContractPaymentReconciliation: mockProcessContractPaymentReconciliation,
}));
jest.unstable_mockModule('../src/services/seekerSubscription.service.js', () => ({
  processPendingSeekerSubscriptionReconciliation: mockProcessSubscriptionPaymentReconciliation,
}));
jest.unstable_mockModule('../src/services/seekerAvailability.service.js', () => ({
  expireBasicAvailabilityAllowances: mockExpireBasicAvailabilityAllowances,
}));
jest.unstable_mockModule('../src/services/email.service.js', () => ({
  closeEmailTransport: mockCloseEmailTransport,
  waitForActiveEmailDispatches: mockWaitForActiveEmailDispatches,
}));

test('shutdown stops cron and waits for active scheduled work before disconnecting', async () => {
  let finishJobAlerts;
  let finishRecovery;
  let finishSubscriptionReconciliation;
  mockProcessJobAlerts.mockReturnValue(new Promise((resolve) => { finishJobAlerts = resolve; }));
  mockProcessPendingRecovery.mockReturnValue(new Promise((resolve) => { finishRecovery = resolve; }));
  mockProcessContractPaymentReconciliation.mockResolvedValue({ reconciled: 0 });
  mockProcessSubscriptionPaymentReconciliation.mockReturnValue(new Promise((resolve) => { finishSubscriptionReconciliation = resolve; }));
  mockExpireBasicAvailabilityAllowances.mockResolvedValue(0);
  mockServerClose.mockImplementation((callback) => { mockHandlers.serverClose = callback(); });
  const onSpy = jest.spyOn(process, 'on').mockImplementation((event, handler) => {
    mockHandlers[event] = handler;
    return process;
  });
  const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined);

  try {
    await import('../src/server.js');
    await new Promise(setImmediate);

    mockScheduleCallbacks[0]();
    mockScheduleCallbacks[1]();
    mockScheduleCallbacks[2]();
    mockScheduleCallbacks[3]();
    mockHandlers.SIGTERM();
    expect(mockScheduleHandles.map(({ stop }) => stop)).toHaveLength(5);
    expect(mockScheduleHandles.every(({ stop }) => stop.mock.calls.length === 1)).toBe(true);
    expect(mockDisconnectDatabase).not.toHaveBeenCalled();

    finishJobAlerts();
    await new Promise(setImmediate);
    expect(mockDisconnectDatabase).not.toHaveBeenCalled();

    finishRecovery();
    finishSubscriptionReconciliation();
    await mockHandlers.serverClose;

    expect(mockWaitForActiveEmailDispatches).toHaveBeenCalledTimes(1);
    expect(mockCloseEmailTransport).toHaveBeenCalledTimes(1);
    expect(mockDisconnectDatabase).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  } finally {
    onSpy.mockRestore();
    exitSpy.mockRestore();
  }
});
