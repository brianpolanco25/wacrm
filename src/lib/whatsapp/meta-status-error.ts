export interface MetaStatusError {
  code?: number;
  title?: string;
  message?: string;
  error_data?: { details?: string };
}

/** `Meta <code>: <title|message> — <details>`; null si no hay errores. */
export function formatMetaStatusError(
  errors?: MetaStatusError[] | null
): string | null {
  const e = errors?.[0];
  if (!e) return null;
  const reason = e.title ?? e.message;
  let out = `Meta${e.code !== undefined ? ` ${e.code}` : ''}`;
  if (reason) out += `: ${reason}`;
  if (e.error_data?.details) out += ` — ${e.error_data.details}`;
  return out;
}
