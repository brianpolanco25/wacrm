// ============================================================
// Vínculo del número con Cabbity (#1569, R11–R15): un entrante con un código
// `CAB-XXXXXX` se confirma contra el ERP sin pasar por el modelo. La clave de
// servicio viaja solo en el servidor, dentro del ejecutor de integraciones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { executeIntegrationOperation } from './execute';
import { cabbityErpTerminalReply } from './cabbity-erp-errors';

export const CABBITY_LINK_CODE_RE = /\bCAB-?[2-9A-HJ-NP-Z]{6}\b/i;

const REPLY_MAX = 400;
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;
const LINKED_FALLBACK = 'Listo, tu WhatsApp quedó vinculado a Cabbity.';

/** El código en mayúsculas, tal cual llegó (con o sin guion), o `null`. */
export function matchCabbityLinkCode(text: string): string | null {
  const m = CABBITY_LINK_CODE_RE.exec(text);
  return m ? m[0].toUpperCase() : null;
}

function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.replace(CONTROL_RE, ' ').trim().slice(0, REPLY_MAX).trim();
  return t || null;
}

/**
 * `null` si la cuenta no tiene `cabbity-erp` activa (el turno sigue normal);
 * si no, el texto a enviar y si hay traspaso.
 */
export async function confirmCabbityLink(
  db: SupabaseClient,
  input: {
    accountId: string;
    conversationId: string;
    inboundMessageId: string;
    code: string;
  },
  deps: { execute?: typeof executeIntegrationOperation } = {}
): Promise<{ text: string; handoff: boolean } | null> {
  const res = await (deps.execute ?? executeIntegrationOperation)(db, {
    accountId: input.accountId,
    integrationSlug: 'cabbity-erp',
    operationKey: 'vincular_whatsapp',
    params: { codigo: input.code },
    source: 'ai',
    conversationId: input.conversationId,
    inboundMessageId: input.inboundMessageId,
  });
  if (res.ok) {
    const mensaje = (res.data as { mensaje?: unknown } | null)?.mensaje;
    return { text: clean(mensaje) ?? LINKED_FALLBACK, handoff: false };
  }
  if (res.outcome === 'not_enabled') return null;
  const terminal = cabbityErpTerminalReply(res);
  if (terminal) return { text: terminal.text, handoff: terminal.handoff };
  const message = clean(res.remoteError?.message);
  if (message) return { text: message, handoff: false };
  return {
    text: cabbityErpTerminalReply({ ...res, outcome: 'error' })!.text,
    handoff: true,
  };
}
