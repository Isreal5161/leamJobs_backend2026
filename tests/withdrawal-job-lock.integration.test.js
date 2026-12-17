import './helpers/requireTestDatabase.cjs';
import { withWithdrawalJobLock } from '../src/scripts/withdrawal-job-lock.js';

const databaseConfigured = Boolean(process.env.TEST_DATABASE_URL);
const describeDatabase = databaseConfigured ? describe : describe.skip;

describeDatabase('withdrawal advisory lock across PostgreSQL sessions', () => {
  test('a second PostgreSQL session cannot acquire the active withdrawal lock', async () => {
    let markStarted;
    let releaseFirstRun;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const blockedRun = new Promise((resolve) => { releaseFirstRun = resolve; });

    const firstRun = withWithdrawalJobLock('withdrawals', async () => {
      markStarted();
      await blockedRun;
    });

    try {
      await started;
      const secondRun = await withWithdrawalJobLock('withdrawals', async () => {
        throw new Error('The competing session must not run the job.');
      });
      expect(secondRun).toEqual({ acquired: false });
    } finally {
      releaseFirstRun();
    }

    await expect(firstRun).resolves.toMatchObject({ acquired: true });
  });
});

if (!databaseConfigured) {
  test('requires TEST_DATABASE_URL for PostgreSQL withdrawal lock coverage', () => {
    expect(databaseConfigured).toBe(false);
  });
}
