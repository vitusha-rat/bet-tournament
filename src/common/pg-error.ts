/** SQLSTATE of a Postgres error. Drizzle wraps driver errors, so the code may sit on the cause. */
export function pgErrorCode(error: unknown): string | undefined {
  const e = error as { code?: unknown; cause?: { code?: unknown } };
  const code = e.code ?? e.cause?.code;
  return typeof code === 'string' ? code : undefined;
}
