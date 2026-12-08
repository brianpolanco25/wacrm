import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  outcome: null as unknown,
  throws: false,
  provisionCalls: 0,
  revoked: [] as string[],
}));

vi.mock('@/lib/erp/provision', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/erp/provision')>()),
  provisionErpWorkspace: async () => {
    h.provisionCalls++;
    if (h.throws) throw new Error('boom');
    return h.outcome;
  },
  revokeErpKey: async (id: string) => void h.revoked.push(id),
}));

import { POST } from './route';
import { DELETE } from './[erpCompanyId]/route';

const KEY = 'erp-service-key-123';
const body = { erp_company_id: '123', company_name: 'Acme', owner_email: 'a@b.do', owner_name: null };
const post = (b: unknown, auth: string | null = `Bearer ${KEY}`) =>
  POST(new Request('http://x/api/erp/provision', {
    method: 'POST',
    headers: auth ? { authorization: auth } : {},
    body: JSON.stringify(b),
  }));
const del = (id: string, auth: string | null = `Bearer ${KEY}`) =>
  DELETE(new Request(`http://x/api/erp/provision/${id}`, { method: 'DELETE', headers: auth ? { authorization: auth } : {} }), {
    params: Promise.resolve({ erpCompanyId: id }),
  });

beforeEach(() => {
  vi.stubEnv('ERP_PROVISIONING_KEY', KEY);
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://crm.cabbity.com');
  h.outcome = { ok: true, accountId: 'acct-1', apiKey: 'wacrm_live_secret', ownerInvited: false, created: true };
  Object.assign(h, { throws: false, provisionCalls: 0, revoked: [] });
});

describe('auth (R2, R3)', () => {
  it('R2: clave vacía => 503 en POST y DELETE, sin tocar nada', async () => {
    vi.stubEnv('ERP_PROVISIONING_KEY', '');
    for (const res of [await post(body), await del('123')]) {
      expect(res.status).toBe(503);
      expect((await res.json()).error.code).toBe('erp_provisioning_disabled');
    }
    expect(h.provisionCalls + h.revoked.length).toBe(0);
  });

  it.each([null, 'Bearer nope', `Bearer ${KEY}x`, 'Bearer '])('R3: %s => 401', async (auth) => {
    for (const res of [await post(body, auth), await del('123', auth)]) {
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe('unauthorized');
    }
    expect(h.provisionCalls + h.revoked.length).toBe(0);
  });
});

describe('POST', () => {
  it('R4: cuerpo inválido => 400', async () => {
    const res = await post({ ...body, erp_company_id: 'x' });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('bad_request');
  });

  it('R1: éxito con las seis claves de data', async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toEqual({
      account_id: 'acct-1',
      base_url: 'https://crm.cabbity.com',
      api_key: 'wacrm_live_secret',
      scopes: ['messages:send', 'messages:read', 'templates:read', 'templates:write', 'conversations:read', 'conversations:write', 'webhooks:manage'],
      owner_invited: false,
      created: true,
    });
  });

  it('R18: la 31ª llamada del mismo id => 429', async () => {
    const id = '777';
    for (let i = 0; i < 30; i++) expect((await post({ ...body, erp_company_id: id })).status).toBe(200);
    const res = await post({ ...body, erp_company_id: id });
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe('rate_limited');
  });

  it.each([
    [{ ok: false, code: 'email_in_other_workspace' }, 409],
    [{ ok: false, code: 'account_linked_elsewhere' }, 409],
    [{ ok: false, code: 'invite_failed' }, 502],
  ])('R7/R8/R17: %j propaga el code', async (outcome, status) => {
    h.outcome = outcome;
    const res = await post({ ...body, erp_company_id: `9${status}${(outcome as { code: string }).code.length}` });
    expect(res.status).toBe(status);
    expect((await res.json()).error.code).toBe((outcome as { code: string }).code);
  });

  it('R20: un fallo => 500 sin la clave ni el Bearer en logs ni respuesta', async () => {
    h.throws = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await post({ ...body, erp_company_id: '555' });
    expect(res.status).toBe(500);
    const seen = JSON.stringify([spy.mock.calls, await res.json()]);
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain('wacrm_live_');
    spy.mockRestore();
  });
});

describe('DELETE (R15, R16)', () => {
  it('204 y revoca; un id no numérico también da 204 sin revocar', async () => {
    expect((await del('123')).status).toBe(204);
    expect((await del('abc')).status).toBe(204);
    expect(h.revoked).toEqual(['123']);
  });
});
