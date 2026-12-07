import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ outcome: null as unknown, throws: false, calls: 0 }));

vi.mock('@/lib/erp/provision', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/erp/provision')>()),
  erpLoginLink: async () => {
    h.calls++;
    if (h.throws) throw new Error('boom');
    return h.outcome;
  },
}));

import { POST } from './route';

const KEY = 'erp-service-key-123';
const URL_OK = 'https://crm.cabbity.com/auth/callback?token_hash=SECRETHASH&type=magiclink&next=%2Finbox';
const body = { erp_company_id: '123', email: 'a@b.do', name: 'Ana', role: 'agent' };
const post = (b: unknown, auth: string | null = `Bearer ${KEY}`) =>
  POST(new Request('http://x/api/erp/login', {
    method: 'POST',
    headers: auth ? { authorization: auth } : {},
    body: JSON.stringify(b),
  }));

beforeEach(() => {
  vi.stubEnv('ERP_PROVISIONING_KEY', KEY);
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://crm.cabbity.com');
  h.outcome = { ok: true, url: URL_OK, createdMember: true };
  Object.assign(h, { throws: false, calls: 0 });
});

describe('POST /api/erp/login', () => {
  it('R1: éxito => url y created_member', async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ url: URL_OK, created_member: true });
  });

  it('R2: clave vacía => 503 sin tocar nada', async () => {
    vi.stubEnv('ERP_PROVISIONING_KEY', '');
    const res = await post(body);
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('erp_provisioning_disabled');
    expect(h.calls).toBe(0);
  });

  it.each([null, 'Bearer nope', `Bearer ${KEY}x`])('R3: %s => 401', async (auth) => {
    const res = await post(body, auth);
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe('unauthorized');
    expect(h.calls).toBe(0);
  });

  it.each([{ erp_company_id: 'x' }, { email: 'nope' }, { role: 'owner' }, { role: undefined }])(
    'R4: %j => 400',
    async (patch) => {
      const res = await post({ ...body, ...patch });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('bad_request');
      expect(h.calls).toBe(0);
    }
  );

  it.each([
    ['not_linked', 404],
    ['email_in_other_workspace', 409],
    ['no_seats', 409],
    ['login_failed', 502],
  ])('R5/R7/R9/R13: %s => %i', async (code, status) => {
    h.outcome = { ok: false, code };
    const res = await post({ ...body, erp_company_id: `8${status}${code.length}` });
    expect(res.status).toBe(status);
    expect((await res.json()).error.code).toBe(code);
  });

  it('R14: la 31ª llamada del mismo id => 429', async () => {
    const b = { ...body, erp_company_id: '777' };
    for (let i = 0; i < 30; i++) expect((await post(b)).status).toBe(200);
    const res = await post(b);
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe('rate_limited');
  });

  it('R15: un fallo => 500 sin Bearer, token ni URL en logs ni respuesta', async () => {
    h.throws = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await post({ ...body, erp_company_id: '555' });
    expect(res.status).toBe(500);
    const seen = JSON.stringify([spy.mock.calls, await res.json()]);
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain('SECRETHASH');
    spy.mockRestore();
  });
});
