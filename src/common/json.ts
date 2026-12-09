/**
 * JSON.parse that keeps numbers as their exact source text, so 12.70 or 1.0800000001 never pass through a float.
 * With `keys`, only those properties are kept as text; other numbers stay numbers.
 */
export function parseExactJson(raw: string, keys?: ReadonlySet<string>): unknown {
  return JSON.parse(raw, (key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && context?.source !== undefined && (!keys || keys.has(key)) ? context.source : value,
  );
}
