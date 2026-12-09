/** Postgres timestamptz text ("2026-12-09 10:00:00.123+00") to ISO-8601. */
export const toIso = (value: string): string => new Date(value.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')).toISOString();
