import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Entitlements } from '@/lib/billing/entitlements';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { FakeDatabase } from '@/lib/security/fake-supabase';
import { encrypt } from '@/lib/whatsapp/encryption';

import {
  executeIntegrationOperation,
  fetchOperationDocument,
} from '../execute';
import { ACCOUNT_A, ACCOUNT_B } from '../integrations.test-support';
import { CABBITY_ERP_CATALOG } from './cabbity-erp';

// #1712 (R7–R9, R12–R14): el ejecutor con el ERP falseado (fetch y resolvedor
// inyectados, base de datos falsa, sin red).

const BASE = 'https://api.cabbity.com/api/v1';
const CREDENTIAL = 'test-credential-erp-0001';
const INTEGRATION_ID = '9c000000-0000-4000-8000-0000000000e1';
const CONV = 'c0000000-0000-4000-8000-000000000001';

let db: FakeDatabase;
let fetchSpy: ReturnType<typeof vi.fn>;

function seed(
  opts: { phone?: string | null; convAccount?: string; active?: boolean } = {}
) {
  const { integration, operations } = CABBITY_ERP_CATALOG;
  return new FakeDatabase({
    integrations: [
      { ...integration, id: INTEGRATION_ID, is_active: opts.active ?? true },
    ],
    integration_operations: operations.map((op, i) => ({
      ...op,
      id: `9d000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      integration_id: INTEGRATION_ID,
      is_active: true,
    })),
    account_integrations: [
      {
        id: 'ai-a-erp',
        account_id: ACCOUNT_A,
        integration_id: INTEGRATION_ID,
        is_enabled: true,
        credential: encrypt(CREDENTIAL),
        credential_last4: '0001',
        enabled_by: null,
        enabled_at: '2026-11-05T10:00:00.000Z',
        last_tested_at: null,
        last_test_status: null,
      },
    ],
    contacts: [
      {
        id: 'ct-1',
        account_id: ACCOUNT_A,
        phone: opts.phone === undefined ? '+1 (809) 555-1234' : opts.phone,
      },
    ],
    conversations: [
      {
        id: CONV,
        account_id: opts.convAccount ?? ACCOUNT_A,
        contact_id: 'ct-1',
      },
    ],
    messages: [
      {
        id: 'm-1',
        conversation_id: CONV,
        sender_type: 'customer',
        message_id: 'wamid.ABC',
      },
      {
        id: 'm-2',
        conversation_id: CONV,
        sender_type: 'agent',
        message_id: 'wamid.AGENT',
      },
    ],
    integration_calls: [],
  });
}

const deps = () => ({
  fetch: fetchSpy as unknown as typeof fetch,
  isDeliverable: async () => true,
  entitlements: async () =>
    ({ features: ['integrations'] }) as unknown as Entitlements,
});

const run = (
  operationKey: string,
  params: Record<string, unknown>,
  conversationId: string | null = CONV
) =>
  executeIntegrationOperation(
    db.admin as unknown as SupabaseClient,
    {
      accountId: ACCOUNT_A,
      integrationSlug: 'cabbity-erp',
      operationKey,
      params,
      source: 'ai',
      conversationId,
    },
    deps()
  );

const lastCall = () =>
  (db.tables.integration_calls ?? []).at(-1) as Record<string, unknown>;

beforeEach(() => {
  __resetRateLimitForTests();
  db = seed();
  fetchSpy = vi.fn(
    async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
  );
});

describe('X-WhatsApp-Number from the conversation (R7)', () => {
  it('sends the digits of the contact phone and the Bearer key', async () => {
    const r = await run('buscar_cliente', { texto: 'Ozama' });
    expect(r).toMatchObject({ ok: true, status: 200 });
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(url).toBe(`${BASE}/assistant/contacts?texto=Ozama`);
    expect(headers['X-WhatsApp-Number']).toBe('18095551234');
    expect(headers.Authorization).toBe(`Bearer ${CREDENTIAL}`);
  });
});

describe('no usable phone → not_enabled without a request (R8)', () => {
  const cases: [string, () => void, string | null][] = [
    ['no conversation id', () => {}, null],
    [
      'a conversation of another account',
      () => {
        db = seed({ convAccount: ACCOUNT_B });
      },
      CONV,
    ],
    [
      'a contact without phone',
      () => {
        db = seed({ phone: null });
      },
      CONV,
    ],
    [
      'a 5-digit phone',
      () => {
        db = seed({ phone: '12345' });
      },
      CONV,
    ],
  ];
  it.each(cases)('%s', async (_label, arrange, conv) => {
    arrange();
    const r = await run('buscar_cliente', { texto: 'x' }, conv);
    expect(r).toMatchObject({ ok: false, outcome: 'not_enabled' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lastCall()).toMatchObject({
      outcome: 'not_enabled',
      operation_key: 'buscar_cliente',
    });
  });
});

describe('the model cannot send the header (R9)', () => {
  it('X-WhatsApp-Number as an argument is invalid_params, no request', async () => {
    const r = await run('buscar_cliente', {
      texto: 'x',
      'X-WhatsApp-Number': '18090000000',
    });
    expect(r).toMatchObject({ ok: false, outcome: 'invalid_params' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('fetchOperationDocument (R12, R13)', () => {
  const doc = (url: string, d = deps()) =>
    fetchOperationDocument(
      db.admin as unknown as SupabaseClient,
      {
        accountId: ACCOUNT_A,
        integrationSlug: 'cabbity-erp',
        operationKey: 'enviar_pdf_factura',
        url,
        conversationId: CONV,
      },
      d
    );

  beforeEach(() => {
    fetchSpy = vi.fn(
      async () =>
        new Response('%PDF-1.4', {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        })
    );
  });

  it('downloads from inside the base with the key and the number', async () => {
    const r = await doc(`${BASE}/assistant/invoices/9/pdf`);
    expect(r.ok).toBe(true);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${CREDENTIAL}`);
    expect(headers['X-WhatsApp-Number']).toBe('18095551234');
    expect(lastCall()).toMatchObject({
      outcome: 'ok',
      operation_key: 'enviar_pdf_factura',
      source: 'ai',
    });
  });

  it.each([
    'https://evil.example/x.pdf',
    'https://api.cabbity.com/otra/ruta/x.pdf',
  ])('%s: not ok and the credential never leaves', async (url) => {
    expect(await doc(url)).toEqual({ ok: false });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('an inactive integration is not ok', async () => {
    db = seed({ active: false });
    expect(await doc(`${BASE}/assistant/invoices/9/pdf`)).toEqual({
      ok: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('writes: wamid, idempotency and the array body (#1569, R7–R9, R27)', () => {
  const LINEAS = [
    { producto_id: 7, cantidad: 10 },
    { descripcion: 'Flete', cantidad: 1, precio: 1500 },
  ];
  const write = (
    operationKey: string,
    params: Record<string, unknown>,
    inboundMessageId: string | null = 'm-1'
  ) =>
    executeIntegrationOperation(
      db.admin as unknown as SupabaseClient,
      {
        accountId: ACCOUNT_A,
        integrationSlug: 'cabbity-erp',
        operationKey,
        params,
        source: 'ai',
        conversationId: CONV,
        inboundMessageId,
      },
      deps()
    );

  it('crear_proforma sends Bearer, number, wamid, a fresh UUID key and lineas as a JSON array', async () => {
    const r = await write('crear_proforma', { cliente_id: 31, lineas: LINEAS });
    expect(r).toMatchObject({ ok: true });
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(url).toBe(`${BASE}/assistant/proformas`);
    expect(init.method).toBe('POST');
    expect(headers.Authorization).toBe(`Bearer ${CREDENTIAL}`);
    expect(headers['X-WhatsApp-Number']).toBe('18095551234');
    expect(headers['X-WhatsApp-Message-Id']).toBe('wamid.ABC');
    expect(headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(init.body as string)).toEqual({
      cliente_id: 31,
      lineas: LINEAS,
    });
  });

  it('each call gets its own Idempotency-Key', async () => {
    await write('desvincular_whatsapp', {});
    await write('desvincular_whatsapp', {});
    const keys = fetchSpy.mock.calls.map(
      ([, init]) =>
        ((init as RequestInit).headers as Record<string, string>)[
          'Idempotency-Key'
        ]
    );
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([
    ['no inbound message', null],
    ['an unknown message id', 'm-404'],
    ['a message that is not from the customer', 'm-2'],
  ])('%s → not_enabled without a request (R8)', async (_l, id) => {
    const r = await write(
      'crear_proforma',
      { cliente_id: 31, lineas: LINEAS },
      id
    );
    expect(r).toMatchObject({ ok: false, outcome: 'not_enabled' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a conversation of another account → not_enabled (tenancy)', async () => {
    db = seed({ convAccount: ACCOUNT_B });
    const r = await write('desvincular_whatsapp', {});
    expect(r).toMatchObject({ ok: false, outcome: 'not_enabled' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('an invalid line is invalid_params and the model cannot send the headers (R9)', async () => {
    expect(
      await write('crear_proforma', {
        cliente_id: 31,
        lineas: [{ cantidad: 'x' }],
      })
    ).toMatchObject({ ok: false, outcome: 'invalid_params' });
    expect(
      await write('desvincular_whatsapp', { 'Idempotency-Key': 'mine' })
    ).toMatchObject({ ok: false, outcome: 'invalid_params' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the stored credential is the ciphertext, never the plain key (R26, R27)', () => {
    const row = (db.tables.account_integrations ?? [])[0] as {
      credential: string;
      credential_last4: string;
    };
    expect(row.credential).not.toContain(CREDENTIAL);
    expect(row.credential_last4).toBe('0001');
  });
});
