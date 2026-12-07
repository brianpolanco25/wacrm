import { beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { table: string; op: string; payload?: Record<string, unknown>; filters: Record<string, unknown> };
type Res = { data?: unknown; error?: { code?: string } | null };

const h = vi.hoisted(() => ({
  calls: [] as Call[],
  links: new Map<string, { account_id: string; api_key_id: string | null }>(),
  keys: [] as Record<string, unknown>[],
  insertLinkError: null as { code: string } | null,
  profile: null as { userId: string; accountId: string | null } | null,
  owned: null as { id: string; name: string } | null,
  invite: { ok: true, userId: 'u-new' } as { ok: true; userId: string } | { ok: false; reason: string },
  sub: null as { status: string } | null,
  invited: 0,
  renamed: [] as [string, string][],
}));

vi.mock('@/lib/auth/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const call: Call = { table, op: 'select', filters: {} };
      const run = (): Res => {
        h.calls.push(call);
        const id = call.filters.erp_company_id as string | undefined;
        if (table === 'erp_links') {
          if (call.op === 'select') return { data: h.links.get(id!) ?? null };
          if (call.op === 'insert') {
            if (h.insertLinkError) return { error: h.insertLinkError };
            h.links.set(call.payload!.erp_company_id as string, {
              account_id: call.payload!.account_id as string,
              api_key_id: null,
            });
          }
          if (call.op === 'update') h.links.get(id!)!.api_key_id = call.payload!.api_key_id as string | null;
        }
        if (table === 'api_keys') {
          if (call.op === 'insert') {
            const row = { id: `key-${h.keys.length + 1}`, ...call.payload };
            h.keys.push(row);
            return { data: { id: row.id } };
          }
          if (call.op === 'update') {
            h.keys.find((k) => k.id === call.filters.id)!.revoked_at = call.payload!.revoked_at;
          }
        }
        return { data: null, error: null };
      };
      const b: Record<string, unknown> = {
        select: () => b,
        insert: (p: Record<string, unknown>) => ((call.op = 'insert'), (call.payload = p), b),
        update: (p: Record<string, unknown>) => ((call.op = 'update'), (call.payload = p), b),
        upsert: (p: Record<string, unknown>) => ((call.op = 'upsert'), (call.payload = p), b),
        eq: (c: string, v: unknown) => ((call.filters[c] = v), b),
        is: () => b,
        maybeSingle: async () => run(),
        single: async () => run(),
        then: (res: (r: Res) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
      };
      return b;
    },
  }),
}));

vi.mock('@/lib/platform/provisioning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform/provisioning')>()),
  findProfileByEmail: async () => h.profile,
  findAccountOwnedBy: async () => h.owned,
  inviteAuthUser: async () => {
    h.invited++;
    return h.invite;
  },
  renameAccount: async (id: string, name: string) => void h.renamed.push([id, name]),
  loadCurrentSubscription: async () => h.sub,
}));

import {
  ERP_SCOPES,
  parseProvisionInput,
  provisionErpWorkspace,
  revokeErpKey,
} from './provision';

const input = { erpCompanyId: '123', companyName: 'Ferretería', ownerEmail: 'a@b.do', ownerName: 'Ana' };
const subWrites = () => h.calls.filter((c) => c.table === 'subscriptions');
const unwrap = (o: Awaited<ReturnType<typeof provisionErpWorkspace>>) => {
  if (!o.ok) throw new Error(o.code);
  return o;
};

beforeEach(() => {
  Object.assign(h, {
    calls: [], links: new Map(), keys: [], insertLinkError: null, profile: null,
    owned: { id: 'acct-1', name: 'x' }, invite: { ok: true, userId: 'u-new' }, sub: null, invited: 0, renamed: [],
  });
});

describe('parseProvisionInput (R4)', () => {
  const ok = { erp_company_id: '123', company_name: ' Acme ', owner_email: 'A@B.do', owner_name: null };
  it('normaliza un cuerpo válido', () => {
    expect(parseProvisionInput(ok)).toEqual({ erpCompanyId: '123', companyName: 'Acme', ownerEmail: 'a@b.do', ownerName: null });
  });
  it.each([
    { erp_company_id: 'abc' },
    { erp_company_id: '1'.repeat(21) },
    { erp_company_id: 12 },
    { company_name: '  ' },
    { company_name: 'x'.repeat(121) },
    { owner_email: 'nope' },
  ])('rechaza %j', (patch) => {
    expect(parseProvisionInput({ ...ok, ...patch })).toBeNull();
  });
  it('rechaza un cuerpo no objeto', () => expect(parseProvisionInput(null)).toBeNull());
});

describe('provisionErpWorkspace', () => {
  it('R5: email nuevo invita, renombra y enlaza', async () => {
    const o = unwrap(await provisionErpWorkspace(input, 'https://x/cb'));
    expect(o).toMatchObject({ accountId: 'acct-1', ownerInvited: true, created: true });
    expect(h.renamed).toEqual([['acct-1', 'Ferretería']]);
    expect(h.links.get('123')?.account_id).toBe('acct-1');
  });

  it('R17: invitación fallida => invite_failed sin enlace', async () => {
    h.invite = { ok: false, reason: 'failed' };
    expect(await provisionErpWorkspace(input, 'x')).toEqual({ ok: false, code: 'invite_failed' });
    expect(h.links.size).toBe(0);
  });

  it('R6: dueño sin enlace se enlaza sin renombrar ni invitar', async () => {
    h.profile = { userId: 'u1', accountId: 'acct-1' };
    const o = unwrap(await provisionErpWorkspace(input, 'x'));
    expect(o).toMatchObject({ ownerInvited: false, created: true });
    expect(h.renamed).toEqual([]);
    expect(h.invited).toBe(0);
  });

  it('R7: miembro no dueño => email_in_other_workspace, sin enlace/plan/clave', async () => {
    h.profile = { userId: 'u1', accountId: 'acct-9' };
    h.owned = null;
    expect(await provisionErpWorkspace(input, 'x')).toEqual({ ok: false, code: 'email_in_other_workspace' });
    expect(h.links.size + h.keys.length + subWrites().length).toBe(0);
  });

  it('R8: dueño enlazado a otra empresa => account_linked_elsewhere', async () => {
    h.profile = { userId: 'u1', accountId: 'acct-1' };
    h.insertLinkError = { code: '23505' };
    expect(await provisionErpWorkspace(input, 'x')).toEqual({ ok: false, code: 'account_linked_elsewhere' });
    expect(h.keys.length + subWrites().length).toBe(0);
  });

  it('R9: con enlace reutiliza el workspace aunque cambie el email, sin invitar', async () => {
    h.links.set('123', { account_id: 'acct-7', api_key_id: null });
    const o = unwrap(await provisionErpWorkspace({ ...input, ownerEmail: 'otro@b.do' }, 'x'));
    expect(o).toMatchObject({ accountId: 'acct-7', created: false, ownerInvited: false });
    expect(h.invited).toBe(0);
  });

  it('R10: 23505 por carrera relee el enlace y sigue', async () => {
    h.profile = { userId: 'u1', accountId: 'acct-1' };
    h.insertLinkError = { code: '23505' };
    // El enlace "ganador" aparece tras el primer select vacío.
    const first = h.links.get.bind(h.links);
    let n = 0;
    h.links.get = (k: string) => (n++ === 0 ? undefined : { account_id: 'acct-1', api_key_id: null }) ?? first(k);
    const o = unwrap(await provisionErpWorkspace(input, 'x'));
    expect(o).toMatchObject({ accountId: 'acct-1', created: false });
  });

  it('R11: suscripción ausente o incomplete => upsert pro manual activo', async () => {
    for (const sub of [null, { status: 'incomplete' }]) {
      h.calls = [];
      h.sub = sub;
      h.links.set('123', { account_id: 'acct-1', api_key_id: null });
      await provisionErpWorkspace(input, 'x');
      expect(subWrites()).toHaveLength(1);
      expect(subWrites()[0].payload).toMatchObject({ account_id: 'acct-1', plan_id: 'pro', provider: 'manual', status: 'active' });
    }
  });

  it.each(['active', 'past_due'])('R12: %s no se toca', async (status) => {
    h.sub = { status };
    h.links.set('123', { account_id: 'acct-1', api_key_id: null });
    await provisionErpWorkspace(input, 'x');
    expect(subWrites()).toHaveLength(0);
  });

  it('R13/R14: clave nueva con scopes exactos, solo hash, la anterior revocada', async () => {
    h.keys.push({ id: 'old' });
    h.links.set('123', { account_id: 'acct-1', api_key_id: 'old' });
    const o = unwrap(await provisionErpWorkspace(input, 'x'));
    const fresh = h.keys.find((k) => k.id !== 'old')!;
    expect(fresh).toMatchObject({ account_id: 'acct-1', created_by: null, name: 'Cabbity ERP', scopes: ERP_SCOPES });
    expect(JSON.stringify(fresh)).not.toContain(o.apiKey);
    expect(o.apiKey).toMatch(/^wacrm_live_/);
    expect(h.keys.find((k) => k.id === 'old')!.revoked_at).toBeTruthy();
    expect(h.links.get('123')!.api_key_id).toBe(fresh.id);
  });
});

describe('revokeErpKey', () => {
  it('R15: revoca, deja api_key_id null y conserva el enlace', async () => {
    h.keys.push({ id: 'k1' });
    h.links.set('123', { account_id: 'acct-1', api_key_id: 'k1' });
    await revokeErpKey('123');
    expect(h.keys[0].revoked_at).toBeTruthy();
    expect(h.links.get('123')).toEqual({ account_id: 'acct-1', api_key_id: null });
  });

  it('R16: sin enlace o sin clave es no-op', async () => {
    await revokeErpKey('999');
    h.links.set('5', { account_id: 'a', api_key_id: null });
    await revokeErpKey('5');
    expect(h.calls.filter((c) => c.op !== 'select')).toEqual([]);
  });
});
