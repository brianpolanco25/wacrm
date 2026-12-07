// ============================================================
// Errores terminales del ERP (#1569, R22): fallos que el modelo no puede
// resolver. El bucle de IA corta el turno y responde con un texto fijo en
// español (con o sin traspaso a una persona). Los demás errores (R24:
// `no_encontrado`, `confirmacion_invalida`, 422…) vuelven al modelo.
// ============================================================

import type { IntegrationCallResult } from './execute';

export type ErpErrorCategory =
  'permiso' | 'plan' | 'cuenta' | 'servicio' | 'sin_vinculo' | 'limite';

const HANDOFF = 'Te paso con una persona del equipo.';

export const ERP_ERROR_TEXTS: Record<ErpErrorCategory, string> = {
  permiso: `Tu usuario de Cabbity no tiene permiso para eso; pídeselo al administrador de tu empresa. ${HANDOFF}`,
  plan: `Tu plan de Cabbity no incluye esto o tu prueba terminó. ${HANDOFF}`,
  cuenta: `Tu cuenta de Cabbity está limitada ahora mismo (suspendida, archivada o en solo lectura). ${HANDOFF}`,
  servicio: `El sistema de Cabbity no responde en este momento. ${HANDOFF}`,
  sin_vinculo:
    'Este WhatsApp no está vinculado a un usuario de Cabbity. Entra a Cabbity → Mi perfil → Vincular WhatsApp y envíame el código que te dé.',
  limite: 'Estoy recibiendo muchas consultas; intenta de nuevo en un minuto.',
};

const PLAN_CODES = [
  'module_not_available',
  'trial_expired',
  'plan_gate_denied',
  'plan_limit_exceeded',
];
const ACCOUNT_CODES = [
  'company_suspended',
  'company_delinquent',
  'company_archived',
  'documents_readonly',
  'company_context_required',
  'no_company_context',
];

/** Sin traspaso: el cliente puede resolverlo él mismo o esperar. */
const NO_HANDOFF: ErpErrorCategory[] = ['sin_vinculo', 'limite'];

/** `null` si el resultado no es un error terminal (éxito o error para el modelo). */
export function cabbityErpTerminalReply(
  res: IntegrationCallResult
): { category: ErpErrorCategory; text: string; handoff: boolean } | null {
  if (res.ok) return null;
  const category = categoryOf(res);
  if (!category) return null;
  return {
    category,
    text: ERP_ERROR_TEXTS[category],
    handoff: !NO_HANDOFF.includes(category),
  };
}

function categoryOf(
  res: Exclude<IntegrationCallResult, { ok: true }>
): ErpErrorCategory | null {
  if (res.outcome === 'rate_limited') return 'limite';
  if (res.outcome === 'not_enabled' || res.outcome === 'invalid_params') {
    return null;
  }
  if (res.outcome !== 'http_error') return 'servicio';
  const status = res.status ?? 0;
  const code = res.remoteError?.code ?? '';
  if (status >= 500) return 'servicio';
  if (status === 429 || code === 'demasiadas_solicitudes') return 'limite';
  if (status === 401) {
    return code === 'numero_no_vinculado' ? 'sin_vinculo' : 'servicio';
  }
  if (PLAN_CODES.includes(code)) return 'plan';
  if (ACCOUNT_CODES.includes(code)) return 'cuenta';
  if (status === 403) return 'permiso';
  return null;
}
