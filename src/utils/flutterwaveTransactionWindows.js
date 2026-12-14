const asUtcDay = (value) => {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('A valid transaction search date is required');
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
};

export const buildFlutterwaveDateWindows = (startDate, endDate, { cursor, maxWindows = 4 } = {}) => {
  if (!Number.isInteger(maxWindows) || maxWindows < 1 || maxWindows > 31) {
    throw new RangeError('The transaction search window limit is invalid');
  }
  const start = asUtcDay(startDate);
  const end = asUtcDay(endDate);
  if (end < start) throw new RangeError('The transaction search end date precedes its start date');

  const cursorDate = cursor ? asUtcDay(cursor) : start;
  let nextStart = cursorDate >= start && cursorDate <= end ? cursorDate : start;
  const windows = [];
  while (nextStart <= end && windows.length < maxWindows) {
    const windowEnd = new Date(Math.min(nextStart.getTime() + 30 * 24 * 60 * 60 * 1000, end.getTime()));
    windows.push({
      from: nextStart.toISOString().slice(0, 10),
      to: windowEnd.toISOString().slice(0, 10),
    });
    nextStart = new Date(windowEnd.getTime() + 24 * 60 * 60 * 1000);
  }
  const complete = nextStart > end;
  return {
    windows,
    complete,
    nextCursor: complete ? start.toISOString().slice(0, 10) : nextStart.toISOString().slice(0, 10),
  };
};
