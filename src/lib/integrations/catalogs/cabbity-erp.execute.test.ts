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
