import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { z } from 'zod';

/** ISO-8601 that Postgres stores as is: years 1970–9999, at most microseconds, offsets within its ±15:59. */
export const isoTimestamp = z.iso
  .datetime({ offset: true })
  .refine(
    (v) => /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,6})?)?(Z|[+-](0\d|1[0-5]):?[0-5]\d)$/.test(v),
    'at most 6 fractional digits and an offset within ±15:59',
  )
  .refine((v) => {
    const year = Number(v.slice(0, 4));
    return year >= 1970 && year <= 9999;
  }, 'year must be within 1970–9999');

/** timestamptz as ISO-8601 in UTC with microseconds, independent of the session time zone and DateStyle. */
export const isoUtc = (column: SQLWrapper): SQL<string> =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
