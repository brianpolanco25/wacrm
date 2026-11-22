// ============================================================
// Entrega de un documento que una herramienta de IA devolvió por URL
// (#1712, `ai_policy.delivers_document`).
//
// Descarga el archivo con la credencial de la integración, lo sube a
// `chat-media` y lo envía a la conversación como mensaje `document`. Nunca
// lanza: todo fallo es `{ ok: false }`. Consola (R16): solo cuenta, slug y
// key; nunca la credencial, la URL ni el teléfono.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { fetchOperationDocument } from '@/lib/integrations/execute';
import type { OperationAiPolicy } from '@/lib/integrations/types';
import { buildMediaPath } from '@/lib/storage/upload-media';
import { sendMessageToConversation } from '@/lib/whatsapp/send-message';

export interface DeliverDocumentArgs {
  accountId: string;
  conversationId: string;
  integrationSlug: string;
  operationKey: string;
  spec: NonNullable<OperationAiPolicy['delivers_document']>;
  data: unknown;
}

export interface DeliverDocumentDeps {
  fetchDocument?: typeof fetchOperationDocument;
  send?: typeof sendMessageToConversation;
  now?: () => number;
}

/** Lee `a.b.c` dentro de `data`; solo devuelve texto no vacío. */
function readPath(data: unknown, path: string): string | undefined {
  let node: unknown = data;
  for (const part of path.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' && node !== '' ? node : undefined;
}

export async function deliverToolDocument(
  db: SupabaseClient,
  args: DeliverDocumentArgs,
  deps: DeliverDocumentDeps = {}
): Promise<{ ok: true; filename: string } | { ok: false }> {
  try {
    const url = readPath(args.data, args.spec.url);
    const filename = readPath(args.data, args.spec.filename);
    if (!url || !filename) return { ok: false };
    const caption = args.spec.caption
      ? readPath(args.data, args.spec.caption)
      : undefined;

    const doc = await (deps.fetchDocument ?? fetchOperationDocument)(db, {
      accountId: args.accountId,
      integrationSlug: args.integrationSlug,
      operationKey: args.operationKey,
      url,
      conversationId: args.conversationId,
    });
    if (!doc.ok) return { ok: false };

    // Formato que `resolveOutboundMedia` reconoce como Storage propio.
    const path = buildMediaPath(
      args.accountId,
      filename,
      (deps.now ?? Date.now)(),
      'integrations'
    );
    const bucket = db.storage.from('chat-media');
    const { error } = await bucket.upload(path, doc.bytes, {
      contentType: 'application/pdf',
      upsert: false,
    });
    if (error) throw error;
    const mediaUrl = bucket.getPublicUrl(path).data.publicUrl;

    await (deps.send ?? sendMessageToConversation)(db, args.accountId, {
      conversationId: args.conversationId,
      messageType: 'document',
      mediaUrl,
      filename,
      contentText: caption ?? null,
    });
    return { ok: true, filename };
  } catch {
    console.error(
      '[ai tools] document_not_sent',
      args.accountId,
      args.integrationSlug,
      args.operationKey
    );
    return { ok: false };
  }
}
