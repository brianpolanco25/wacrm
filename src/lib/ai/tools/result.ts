// ============================================================
// Lo que ve el modelo de una llamada a herramienta (n13.3, R17, R18,
// R21, R23, R24).
//
// Puro. El resultado del ejecutor se convierte en un objeto JSON pequeño:
// éxito con `data` (truncado a 8 KiB) o fallo con su `outcome` y una
// pista fija en inglés. Nunca lleva la credencial (el ejecutor no la
// devuelve) ni texto que no venga del resultado.
// ============================================================

import type { IntegrationCallResult } from '@/lib/integrations/execute';
import { validateCallParams } from '@/lib/integrations/request';
import type { OperationParam, RemoteError } from '@/lib/integrations/types';

import { localLabel } from './local-time';
import { AI_TOOL_RESULT_MAX_BYTES } from './types';

export type LoopErrorCode =
  | 'unknown_tool'
  | 'invalid_arguments'
  | 'limit_reached'
  | 'error'
  | 'policy_requires_prior'
  | 'unverified_id'
  | 'document_not_sent'
  | 'confirmation_required';

export const OUTCOME_HINTS: Record<string, string> = {
  invalid_params:
    'The arguments do not match the tool schema; fix them and try again.',
  not_enabled: 'This tool is not available for this business right now.',
  http_error: 'The service returned an error.',
  http_error_404: 'Not found: check the id.',
  http_error_conflict:
    'The service rejected the request; read the error and ask the customer.',
  timeout: 'The service did not respond; do not retry more than once.',
  unreachable: 'The service did not respond; do not retry more than once.',
  rate_limited: 'Too many calls; do not retry now.',
  too_large: 'The response was too large; narrow the query.',
  blocked: 'The call could not be made.',
  error: 'The call could not be made.',
  unknown_tool: 'There is no tool with that name; use only the tools listed.',
  invalid_arguments:
    'The arguments were not valid JSON; send a JSON object that matches the schema.',
  limit_reached:
    'Too many tool calls in this reply; answer with what you already have.',
  // p16.4 D1.
  unverified_id:
    'That id was not returned by any tool in this conversation. Look it up first with a tool (list or lookup) and use an id from its result; an id the customer typed must be confirmed by a lookup.',
  // #1712.
  document_not_sent:
    'The document could not be sent in this conversation; tell the customer and offer a human.',
  // #1569.
  confirmation_required:
    'Do not do this yet. Show the customer the summary from the previous result and ask them to reply SÍ to confirm.',
  // n13.7 R30: `{tools}` se sustituye por los nombres de las que faltan.
  policy_requires_prior:
    'This action is not allowed yet. First call: {tools}, and offer the customer the alternatives in this message. The action can only be done in a later message, after the customer has seen them.',
};

const REMOTE_TEXT_MAX = 300;
const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function hintFor(outcome: string, status: number | null): string {
  if (outcome === 'http_error') {
    if (status === 404) return OUTCOME_HINTS.http_error_404;
    if (status === 409 || status === 422) {
      return OUTCOME_HINTS.http_error_conflict;
    }
  }
  return OUTCOME_HINTS[outcome] ?? OUTCOME_HINTS.error;
}

const ANNOTATE_MAX_DEPTH = 6;
const ANNOTATE_MAX_ITEMS = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * n13.9: copia de `data` donde cada valor ISO 8601 con offset de un objeto
 * gana un hermano `<clave>_local` (`Friday 2026-11-13 14:00 (-04:00)`, en
 * `timeZone` o, si no vale, en el offset del propio valor). El valor
 * original no se toca y una clave `<clave>_local` existente gana. Tope de
 * profundidad y de elementos visitados; lo que pasa del tope va tal cual.
 * n13.11: con `now`, la etiqueta gana el día relativo (`(tomorrow)`) si la
 * fecha local cae entre hoy y hoy+30; sin él, sin etiqueta relativa.
 */
export function annotateLocalDates(
  data: unknown,
  timeZone: string | null,
  now?: Date
): unknown {
  let budget = ANNOTATE_MAX_ITEMS;
  const walk = (value: unknown, depth: number): unknown => {
    if (depth > ANNOTATE_MAX_DEPTH || budget <= 0) return value;
    if (Array.isArray(value)) {
      return value.map((item) => {
        if (budget <= 0) return item;
        budget -= 1;
        return walk(item, depth + 1);
      });
    }
    if (!isPlainObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (budget <= 0) {
        out[key] = item;
        continue;
      }
      budget -= 1;
      out[key] = walk(item, depth + 1);
      if (typeof item !== 'string') continue;
      const localKey = `${key}_local`;
      if (Object.prototype.hasOwnProperty.call(value, localKey)) continue;
      const label = localLabel(item, timeZone, now);
      if (label !== null) out[localKey] = label;
    }
    return out;
  };
  return walk(data, 0);
}

/**
 * R23: `{ok,status,data}`; si su JSON pasa de 8192 bytes, el prefijo más
 * largo del JSON de `data` que quepa (por puntos de código: nunca parte
 * un carácter) en `data_text`, con `truncated: true`.
 */
function successPayload(
  status: number,
  data: unknown
): Record<string, unknown> {
  const full = { ok: true, status, data };
  const fullJson = JSON.stringify(full);
  if (
    fullJson !== undefined &&
    byteLength(fullJson) <= AI_TOOL_RESULT_MAX_BYTES
  ) {
    return full;
  }
  const dataJson = JSON.stringify(data) ?? 'null';
  const chars = Array.from(dataJson);
  const build = (n: number) => ({
    ok: true,
    status,
    truncated: true,
    data_text: chars.slice(0, n).join(''),
  });
  const fits = (n: number) =>
    byteLength(JSON.stringify(build(n))) <= AI_TOOL_RESULT_MAX_BYTES;
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return build(lo);
}

function shortText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return Array.from(value).slice(0, REMOTE_TEXT_MAX).join('');
}

/** El cuerpo de error del tercero (`remoteError`, n13.5), cortado a 300. */
function remoteErrorOf(
  remote: RemoteError | undefined
): { code?: string; message?: string } | null {
  if (!remote) return null;
  const code = shortText(remote.code);
  const message = shortText(remote.message);
  if (code === null && message === null) return null;
  return {
    ...(code !== null ? { code } : {}),
    ...(message !== null ? { message } : {}),
  };
}

/** R23/R24: resultado del ejecutor → payload para el modelo. */
export function toolResultPayload(
  result: IntegrationCallResult,
  declaredParams: OperationParam[],
  flatArgs: Record<string, unknown>,
  /** n13.9: zona IANA de la integración para los campos `_local`. */
  timeZone: string | null = null,
  /** n13.11: el instante del turno, para el día relativo de los `_local`. */
  now?: Date
): { isError: boolean; payload: Record<string, unknown> } {
  if (result.ok) {
    return {
      isError: false,
      // n13.9: se anota antes de medir/truncar contra los 8 KiB.
      payload: successPayload(
        result.status,
        annotateLocalDates(result.data, timeZone, now)
      ),
    };
  }
  const payload: Record<string, unknown> = {
    ok: false,
    outcome: result.outcome,
    status: result.status ?? null,
    hint: hintFor(result.outcome, result.status ?? null),
  };
  if (result.outcome === 'invalid_params') {
    const check = validateCallParams(declaredParams, flatArgs);
    if (!check.ok) {
      payload.problem = check.problem;
      payload.param = check.param;
    }
  }
  const remote = remoteErrorOf(result.remoteError);
  if (remote) payload.error = remote;
  return { isError: true, payload };
}

/** R17/R18/R21: fallos del bucle, sin llamar al ejecutor. */
export function errorPayload(code: LoopErrorCode): {
  isError: true;
  payload: Record<string, unknown>;
} {
  return {
    isError: true,
    payload: {
      ok: false,
      outcome: code,
      status: null,
      hint: OUTCOME_HINTS[code],
    },
  };
}

/**
 * n13.7 R30: la guardia de política bloqueó la llamada. `required` = un
 * texto por paso que falta (alternativas unidas por « or »).
 */
export function policyPayload(required: string[]): {
  isError: true;
  payload: Record<string, unknown>;
} {
  const base = errorPayload('policy_requires_prior');
  return {
    isError: true,
    payload: {
      ...base.payload,
      error: 'policy_requires_prior',
      required,
      hint: OUTCOME_HINTS.policy_requires_prior.replace(
        '{tools}',
        required.join(', then ')
      ),
    },
  };
}
