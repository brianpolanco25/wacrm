import { describe, expect, it } from 'vitest';

import type { IntegrationCallResult } from './execute';
import { ERP_ERROR_TEXTS, cabbityErpTerminalReply } from './cabbity-erp-errors';

const http = (status: number, code?: string): IntegrationCallResult => ({
  ok: false,
  outcome: 'http_error',
  status,
  latencyMs: 1,
  ...(code
    ? { remoteError: { code, message: 'm', field: null, requestId: null } }
    : {}),
});
const outcome = (
  o: 'timeout' | 'unreachable' | 'blocked' | 'error' | 'too_large'
): IntegrationCallResult => ({
  ok: false,
  outcome: o,
  status: null,
  latencyMs: 1,
});

describe('cabbityErpTerminalReply (R22)', () => {
  it.each([
    [
      '403 insufficient_permission',
      http(403, 'insufficient_permission'),
      'permiso',
    ],
    ['403 forbidden', http(403, 'forbidden'), 'permiso'],
    ['403 sin código', http(403), 'permiso'],
    ['403 código desconocido', http(403, 'otra_cosa'), 'permiso'],
    ['403 module_not_available', http(403, 'module_not_available'), 'plan'],
    ['402 trial_expired', http(402, 'trial_expired'), 'plan'],
    ['403 plan_gate_denied', http(403, 'plan_gate_denied'), 'plan'],
    ['403 plan_limit_exceeded', http(403, 'plan_limit_exceeded'), 'plan'],
    ['403 company_suspended', http(403, 'company_suspended'), 'cuenta'],
    ['403 company_delinquent', http(403, 'company_delinquent'), 'cuenta'],
    ['403 company_archived', http(403, 'company_archived'), 'cuenta'],
    ['403 documents_readonly', http(403, 'documents_readonly'), 'cuenta'],
    [
      '422 company_context_required',
      http(422, 'company_context_required'),
      'cuenta',
    ],
    ['403 no_company_context', http(403, 'no_company_context'), 'cuenta'],
    ['timeout', outcome('timeout'), 'servicio'],
    ['unreachable', outcome('unreachable'), 'servicio'],
    ['blocked', outcome('blocked'), 'servicio'],
    ['error', outcome('error'), 'servicio'],
    ['too_large', outcome('too_large'), 'servicio'],
    ['503', http(503), 'servicio'],
    [
      '401 clave_de_servicio_invalida',
      http(401, 'clave_de_servicio_invalida'),
      'servicio',
    ],
    ['401 sin código', http(401), 'servicio'],
    [
      '401 numero_no_vinculado',
      http(401, 'numero_no_vinculado'),
      'sin_vinculo',
    ],
    ['429', http(429), 'limite'],
    ['demasiadas_solicitudes', http(409, 'demasiadas_solicitudes'), 'limite'],
    [
      'rate_limited',
      {
        ok: false,
        outcome: 'rate_limited',
        status: 429,
        latencyMs: 1,
      } as IntegrationCallResult,
      'limite',
    ],
  ])('%s → %s', (_l, res, category) => {
    const r = cabbityErpTerminalReply(res);
    expect(r?.category).toBe(category);
    expect(r?.text).toBe(
      ERP_ERROR_TEXTS[category as keyof typeof ERP_ERROR_TEXTS]
    );
  });

  it('handoff only for permiso, plan, cuenta and servicio', () => {
    expect(cabbityErpTerminalReply(http(403))?.handoff).toBe(true);
    expect(cabbityErpTerminalReply(http(503))?.handoff).toBe(true);
    expect(
      cabbityErpTerminalReply(http(401, 'numero_no_vinculado'))?.handoff
    ).toBe(false);
    expect(cabbityErpTerminalReply(http(429))?.handoff).toBe(false);
  });

  it.each([
    ['no_encontrado', 404],
    ['factura_no_encontrada', 404],
    ['confirmacion_invalida', 422],
    ['confirmacion_requerida', 409],
    ['proforma_no_emitible', 422],
    ['emision_fallida', 422],
    ['codigo_invalido', 422],
    ['idempotency_key_requerida', 422],
    ['idempotency_key_reutilizada', 422],
    ['solicitud_en_proceso', 409],
    ['validation_error', 422],
  ])('%s is not terminal (R24)', (code, status) => {
    expect(cabbityErpTerminalReply(http(status, code))).toBeNull();
  });

  it('success, not_enabled and invalid_params are not terminal', () => {
    expect(
      cabbityErpTerminalReply({ ok: true, status: 200, data: {}, latencyMs: 1 })
    ).toBeNull();
    expect(
      cabbityErpTerminalReply({
        ok: false,
        outcome: 'not_enabled',
        status: null,
        latencyMs: 1,
      })
    ).toBeNull();
    expect(
      cabbityErpTerminalReply({
        ok: false,
        outcome: 'invalid_params',
        status: null,
        latencyMs: 1,
      })
    ).toBeNull();
  });
});
