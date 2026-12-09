import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';

/** ISO-8601 with an offset that Postgres stores without rounding: years 1970–9999, at most microseconds. */
export const isoTimestamp = z.iso
  .datetime({ offset: true })
  .refine((v) => /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,6})?)?(Z|[+-]\d\d:?\d\d)$/.test(v), 'at most 6 fractional digits')
  .refine((v) => {
    const year = Number(v.slice(0, 4));
    return year >= 1970 && year <= 9999;
  }, 'year must be within 1970–9999');

/** timestamptz as ISO-8601 in UTC with microseconds, independent of the session time zone and DateStyle. */
export const isoUtc = (column: SQLWrapper): SQL<string> =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
