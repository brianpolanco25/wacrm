import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deliverToolDocument } from './deliver-document';

// #1712 (R12, R15, R16): entrega del PDF con storage y envío falsos.

const CRED = 'sk-erp-secret-0001';
const URL_ = 'https://api.cabbity.com/api/v1/assistant/invoices/9/pdf';
const PHONE = '18095551234';

const SPEC = {
  url: 'data.archivo_url',
  filename: 'data.nombre_archivo',
  caption: 'data.leyenda',
};
const DATA = {
  data: {
    archivo_url: URL_,
    nombre_archivo: 'E31-9.pdf',
    leyenda: 'Tu factura',
  },
};

function setup(over: { uploadError?: unknown } = {}) {
  const upload = vi.fn(async () => ({ error: over.uploadError ?? null }));
  const from = vi.fn(() => ({
    upload,
    getPublicUrl: (p: string) => ({ data: { publicUrl: `https://st/${p}` } }),
  }));
  const db = { storage: { from } } as unknown as SupabaseClient;
  const fetchDocument = vi.fn(async () => ({
    ok: true as const,
    bytes: new Uint8Array([1]),
    mimeType: 'application/pdf',
  }));
  const send = vi.fn(async () => ({ messageId: 'm', whatsappMessageId: 'w' }));
  const args = (data: unknown = DATA) => ({
    accountId: 'acc-1',
    conversationId: 'conv-1',
    integrationSlug: 'cabbity-erp',
    operationKey: 'enviar_pdf_factura',
    spec: SPEC,
    data,
  });
  const deps = { fetchDocument, send: send as never, now: () => 1700 };
  return { db, upload, from, fetchDocument, send, args, deps };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('deliverToolDocument', () => {
  it('uploads under account-<id>/integrations and sends a document with the caption', async () => {
    const s = setup();
    const r = await deliverToolDocument(s.db, s.args(), s.deps);
    expect(r).toEqual({ ok: true, filename: 'E31-9.pdf' });
    expect(s.from).toHaveBeenCalledWith('chat-media');
    const path = (s.upload.mock.calls[0] as unknown[])[0] as string;
    expect(path.startsWith('account-acc-1/integrations/')).toBe(true);
    expect(s.send).toHaveBeenCalledWith(s.db, 'acc-1', {
      conversationId: 'conv-1',
      messageType: 'document',
      mediaUrl: `https://st/${path}`,
      filename: 'E31-9.pdf',
      contentText: 'Tu factura',
    });
  });

  it('no archivo_url → not ok, nothing downloaded', async () => {
    const s = setup();
    const r = await deliverToolDocument(
      s.db,
      s.args({ data: { nombre_archivo: 'x.pdf' } }),
      s.deps
    );
    expect(r).toEqual({ ok: false });
    expect(s.fetchDocument).not.toHaveBeenCalled();
  });

  it('a failed download is not ok and sends nothing', async () => {
    const s = setup();
    s.fetchDocument.mockResolvedValueOnce({ ok: false } as never);
    expect(await deliverToolDocument(s.db, s.args(), s.deps)).toEqual({
      ok: false,
    });
    expect(s.send).not.toHaveBeenCalled();
  });

  it('a failed upload is not ok and does not send', async () => {
    const s = setup({ uploadError: new Error('boom') });
    expect(await deliverToolDocument(s.db, s.args(), s.deps)).toEqual({
      ok: false,
    });
    expect(s.send).not.toHaveBeenCalled();
  });

  it('a send that throws does not propagate and the log has no secrets', async () => {
    const s = setup();
    s.send.mockRejectedValueOnce(
      new Error(`fail ${CRED} ${URL_} ${PHONE}`) as never
    );
    expect(await deliverToolDocument(s.db, s.args(), s.deps)).toEqual({
      ok: false,
    });
    const logged = JSON.stringify(
      (console.error as ReturnType<typeof vi.fn>).mock.calls
    );
    expect(logged).toContain('document_not_sent');
    for (const secret of [CRED, URL_, PHONE]) {
      expect(logged).not.toContain(secret);
    }
  });
});
