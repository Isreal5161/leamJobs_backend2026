import { buildFlutterwaveDateWindows } from '../src/utils/flutterwaveTransactionWindows.js';

test('builds contiguous inclusive UTC windows with no gap or overlap', () => {
  const result = buildFlutterwaveDateWindows(
    new Date('2026-10-01T23:59:59.999-07:00'),
    new Date('2026-12-14T00:01:00+08:00'),
    { maxWindows: 10 },
  );
  expect(result.complete).toBe(true);
  expect(result.windows[0].from).toBe('2026-10-02');
  expect(result.windows.at(-1).to).toBe('2026-12-13');
  for (const window of result.windows) {
    const difference = (Date.parse(`${window.to}T00:00:00.000Z`) - Date.parse(`${window.from}T00:00:00.000Z`)) / 86_400_000;
    expect(difference).toBeLessThanOrEqual(30);
  }
  for (let index = 1; index < result.windows.length; index += 1) {
    const previousEnd = Date.parse(`${result.windows[index - 1].to}T00:00:00.000Z`);
    const currentStart = Date.parse(`${result.windows[index].from}T00:00:00.000Z`);
    expect(currentStart - previousEnd).toBe(86_400_000);
  }
});

test('splits search coverage across bounded passes and resumes at the next UTC day', () => {
  const firstPass = buildFlutterwaveDateWindows('2025-01-01', '2025-04-15', { maxWindows: 2 });
  expect(firstPass).toEqual({
    windows: [
      { from: '2025-01-01', to: '2025-01-31' },
      { from: '2025-02-01', to: '2025-03-03' },
    ],
    complete: false,
    nextCursor: '2025-03-04',
  });

  const secondPass = buildFlutterwaveDateWindows('2025-01-01', '2025-04-15', {
    cursor: firstPass.nextCursor,
    maxWindows: 2,
  });
  expect(secondPass.windows[0].from).toBe('2025-03-04');
  expect(secondPass.complete).toBe(true);
  expect(secondPass.nextCursor).toBe('2025-01-01');
});

test('handles leap days, UTC midnight, and a one-day range', () => {
  expect(buildFlutterwaveDateWindows(
    '2024-02-28T23:30:00-02:00',
    '2024-03-01T00:00:00Z',
  ).windows).toEqual([{ from: '2024-02-29', to: '2024-03-01' }]);

  expect(buildFlutterwaveDateWindows('2026-12-14', '2026-12-14').windows)
    .toEqual([{ from: '2026-12-14', to: '2026-12-14' }]);
});

test('rejects invalid date ranges and excessive window configuration', () => {
  expect(() => buildFlutterwaveDateWindows('invalid', '2026-01-01')).toThrow(TypeError);
  expect(() => buildFlutterwaveDateWindows('2026-01-02', '2026-01-01')).toThrow(RangeError);
  expect(() => buildFlutterwaveDateWindows('2026-01-01', '2026-01-02', { maxWindows: 32 })).toThrow(RangeError);
});
