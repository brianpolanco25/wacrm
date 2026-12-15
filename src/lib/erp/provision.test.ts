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
  created: [] as Record<string, unknown>[],
  invitations: [] as Record<string, unknown>[],
  deletedInvitations: [] as string[],
  admin: false,
  confirmed: true,
  hashed: 'hash-1' as string | undefined,
  authCalls: [] as string[],
  renamed: [] as [string, string][],
}));

vi.mock('@/lib/auth/admin-client', () => ({
  supabaseAdmin: () => ({
    auth: {
      admin: {
        getUserById: async () => ({ data: { user: { email_confirmed_at: h.confirmed ? 'x' : null } } }),
        updateUserById: async (_id: string, a: unknown) => void h.authCalls.push(`update:${JSON.stringify(a)}`),
        generateLink: async () => (
          h.authCalls.push('generateLink'),
          { data: { properties: { hashed_token: h.hashed } }, error: null }
        ),
      },
    },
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

vi.mock('@/lib/auth/platform-admins', () => ({ isPlatformAdmin: async () => h.admin }));

vi.mock('@/lib/platform/provisioning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform/provisioning')>()),
  findProfileByEmail: async () => h.profile,
  findAccountOwnedBy: async () => h.owned,
  createConfirmedMember: async (p: Record<string, unknown>) => {
    h.created.push(p);
    return h.invite;
  },
  insertInvitation: async (p: Record<string, unknown>) => {
    h.invitations.push(p);
    return { id: 'inv-1', expiresAt: 'x' };
  },
  deleteInvitation: async (_a: string, id: string) => void h.deletedInvitations.push(id),
  renameAccount: async (id: string, name: string) => void h.renamed.push([id, name]),
  loadCurrentSubscription: async () => h.sub,
}));

import {
  checkErpServiceAuth,
  ERP_SCOPES,
  erpLoginLink,
  parseLoginInput,
  parseProvisionInput,
  provisionErpWorkspace,
  revokeErpKey,
} from './provision';

const LITERAL_SCOPES = [
  'messages:send',
  'messages:read',
  'templates:read',
  'templates:write',
  'conversations:read',
  'conversations:write',
  'webhooks:manage',
];
const input = { erpCompanyId: '123', companyName: 'Ferretería', ownerEmail: 'a@b.do', ownerName: 'Ana' };
const subWrites = () => h.calls.filter((c) => c.table === 'subscriptions');
const unwrap = (o: Awaited<ReturnType<typeof provisionErpWorkspace>>) => {
  if (!o.ok) throw new Error(o.code);
  return o;
};

beforeEach(() => {
  Object.assign(h, {
    calls: [], links: new Map(), keys: [], insertLinkError: null, profile: null,
    owned: { id: 'acct-1', name: 'x' }, invite: { ok: true, userId: 'u-new' }, sub: null, created: [], invitations: [], deletedInvitations: [],
    admin: false, confirmed: true, hashed: 'hash-1', authCalls: [], renamed: [],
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
  it('R19: email nuevo se crea sin contraseña ni token, renombra y enlaza', async () => {
    const o = unwrap(await provisionErpWorkspace(input));
    expect(o).toMatchObject({ accountId: 'acct-1', ownerInvited: false, created: true });
    expect(h.created).toEqual([{ email: 'a@b.do', fullName: 'Ana' }]);
    expect(h.renamed).toEqual([['acct-1', 'Ferretería']]);
    expect(h.links.get('123')?.account_id).toBe('acct-1');
  });

  it('R20: creación fallida => invite_failed sin enlace', async () => {
    h.invite = { ok: false, reason: 'failed' };
    expect(await provisionErpWorkspace(input)).toEqual({ ok: false, code: 'invite_failed' });
    expect(h.links.size).toBe(0);
  });

  it('R6: dueño sin enlace se enlaza sin renombrar ni invitar', async () => {
    h.profile = { userId: 'u1', accountId: 'acct-1' };
    const o = unwrap(await provisionErpWorkspace(input));
    expect(o).toMatchObject({ ownerInvited: false, created: true });
    expect(h.renamed).toEqual([]);
    expect(h.created).toEqual([]);
  });

  it('R7: miembro no dueño => email_in_other_workspace, sin enlace/plan/clave', async () => {
    h.profile = { userId: 'u1', accountId: 'acct-9' };
    h.owned = null;
    expect(await provisionErpWorkspace(input)).toEqual({ ok: false, code: 'email_in_other_workspace' });
    expect(h.links.size + h.keys.length + subWrites().length).toBe(0);
  });

  it('R8: dueño enlazado a otra empresa => account_linked_elsewhere', async () => {
    h.profile = { userId: 'u1', accountId: 'acct-1' };
    h.insertLinkError = { code: '23505' };
    expect(await provisionErpWorkspace(input)).toEqual({ ok: false, code: 'account_linked_elsewhere' });
    expect(h.keys.length + subWrites().length).toBe(0);
  });

  it('R9: con enlace reutiliza el workspace aunque cambie el email, sin invitar', async () => {
    h.links.set('123', { account_id: 'acct-7', api_key_id: null });
    const o = unwrap(await provisionErpWorkspace({ ...input, ownerEmail: 'otro@b.do' }));
    expect(o).toMatchObject({ accountId: 'acct-7', created: false, ownerInvited: false });
    expect(h.created).toEqual([]);
  });

  it('R10: 23505 por carrera relee el enlace y sigue', async () => {
    h.profile = { userId: 'u1', accountId: 'acct-1' };
    h.insertLinkError = { code: '23505' };
    // El enlace "ganador" aparece tras el primer select vacío.
    const first = h.links.get.bind(h.links);
    let n = 0;
    h.links.get = (k: string) => (n++ === 0 ? undefined : { account_id: 'acct-1', api_key_id: null }) ?? first(k);
    const o = unwrap(await provisionErpWorkspace(input));
    expect(o).toMatchObject({ accountId: 'acct-1', created: false });
  });

  it('R11: suscripción ausente o incomplete => upsert pro manual activo', async () => {
    for (const sub of [null, { status: 'incomplete' }]) {
      h.calls = [];
      h.sub = sub;
      h.links.set('123', { account_id: 'acct-1', api_key_id: null });
      await provisionErpWorkspace(input);
      expect(subWrites()).toHaveLength(1);
      expect(subWrites()[0].payload).toMatchObject({ account_id: 'acct-1', plan_id: 'pro', provider: 'manual', status: 'active' });
    }
  });

  it.each(['active', 'past_due'])('R12: %s no se toca', async (status) => {
    h.sub = { status };
    h.links.set('123', { account_id: 'acct-1', api_key_id: null });
    await provisionErpWorkspace(input);
    expect(subWrites()).toHaveLength(0);
  });

  it('R1: ERP_SCOPES es la lista literal, con templates:write y sin contacts/webhooks/broadcasts', () => {
    expect(ERP_SCOPES).toEqual(LITERAL_SCOPES);
  });

  it('R13/R14: clave nueva con scopes exactos, solo hash, la anterior revocada', async () => {
    h.keys.push({ id: 'old' });
    h.links.set('123', { account_id: 'acct-1', api_key_id: 'old' });
    const o = unwrap(await provisionErpWorkspace(input));
    const fresh = h.keys.find((k) => k.id !== 'old')!;
    expect(fresh).toMatchObject({ account_id: 'acct-1', created_by: null, name: 'Cabbity ERP', scopes: LITERAL_SCOPES });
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

describe('parseLoginInput (R4)', () => {
  const ok = { erp_company_id: '123', email: 'A@B.do', name: ' Ana ', role: 'agent' };
  it('normaliza un cuerpo válido', () => {
    expect(parseLoginInput(ok)).toEqual({ erpCompanyId: '123', email: 'a@b.do', name: 'Ana', role: 'agent' });
    expect(parseLoginInput({ ...ok, name: null, role: 'admin' })).toMatchObject({ name: null, role: 'admin' });
  });
  it.each([{ erp_company_id: 'x' }, { email: 'nope' }, { role: 'owner' }, { role: undefined }])('rechaza %j', (patch) => {
    expect(parseLoginInput({ ...ok, ...patch })).toBeNull();
  });
});

describe('erpLoginLink', () => {
  const login = { erpCompanyId: '123', email: 'a@b.do', name: 'Ana', role: 'agent' as const };
  const linked = () => h.links.set('123', { account_id: 'acct-1', api_key_id: null });
  const member = () => (h.profile = { userId: 'u1', accountId: 'acct-1' });

  it('R1/R11/R16: miembro existente => URL con token_hash, next fijo y base recibida; nada se escribe', async () => {
    linked();
    member();
    const o = await erpLoginLink(login, 'https://crm.test/');
    expect(o).toEqual({
      ok: true,
      createdMember: false,
      url: 'https://crm.test/auth/callback?token_hash=hash-1&type=magiclink&next=%2Finbox',
    });
    expect(h.created).toEqual([]);
    expect(h.invitations).toEqual([]);
    expect(h.calls.filter((c) => c.op !== 'select')).toEqual([]);
  });

  it('R5: sin enlace => not_linked, sin usuario ni invitación', async () => {
    expect(await erpLoginLink(login, 'x')).toEqual({ ok: false, code: 'not_linked' });
    expect(h.created.length + h.invitations.length + h.authCalls.length).toBe(0);
  });

  it('R6: usuario nuevo => invitación con el rol, createUser con token y sin contraseña', async () => {
    linked();
    const o = await erpLoginLink(login, 'https://crm.test');
    expect(o).toMatchObject({ ok: true, createdMember: true });
    expect(h.invitations[0]).toMatchObject({ accountId: 'acct-1', role: 'agent', createdBy: null });
    expect(h.created[0]).toMatchObject({ email: 'a@b.do', fullName: 'Ana' });
    expect(h.created[0].inviteToken).toEqual(expect.any(String));
    expect(h.created[0]).not.toHaveProperty('password');
    expect(h.deletedInvitations).toEqual([]);
  });

  it('R7: perfil de otro workspace o sin cuenta => 409 sin enlace', async () => {
    linked();
    for (const accountId of ['acct-9', null]) {
      h.profile = { userId: 'u1', accountId };
      expect(await erpLoginLink(login, 'x')).toEqual({ ok: false, code: 'email_in_other_workspace' });
    }
    expect(h.authCalls).toEqual([]);
  });

  it('R8: operador de plataforma => 409 aunque sea miembro', async () => {
    linked();
    member();
    h.admin = true;
    expect(await erpLoginLink(login, 'x')).toEqual({ ok: false, code: 'email_in_other_workspace' });
    expect(h.authCalls).toEqual([]);
  });

  it('R9: sin asiento => no_seats y la invitación se borra', async () => {
    linked();
    h.invite = { ok: false, reason: 'rejected' };
    expect(await erpLoginLink(login, 'x')).toEqual({ ok: false, code: 'no_seats' });
    expect(h.deletedInvitations).toEqual(['inv-1']);
  });

  it('R10: exists => borra la invitación, relee el perfil y sigue', async () => {
    linked();
    h.invite = { ok: false, reason: 'exists' };
    const first = h.profile;
    let n = 0;
    Object.defineProperty(h, 'profile', {
      configurable: true,
      get: () => (n++ === 0 ? first : { userId: 'u2', accountId: 'acct-1' }),
      set: () => {},
    });
    const o = await erpLoginLink(login, 'https://crm.test');
    expect(o).toMatchObject({ ok: true, createdMember: false });
    expect(h.deletedInvitations).toEqual(['inv-1']);
    Object.defineProperty(h, 'profile', { value: null, writable: true, configurable: true, enumerable: true });
  });

  it('R12: sin confirmar => confirma antes de generar el enlace', async () => {
    linked();
    member();
    h.confirmed = false;
    await erpLoginLink(login, 'x');
    expect(h.authCalls).toEqual(['update:{"email_confirm":true}', 'generateLink']);
  });

  it('R13: generateLink sin hashed_token => login_failed', async () => {
    linked();
    member();
    h.hashed = undefined;
    expect(await erpLoginLink(login, 'x')).toEqual({ ok: false, code: 'login_failed' });
  });
});

describe('origen Health (W-1)', () => {
  it('mismo id desde ERP y Health => dos enlaces; claves y scopes de cada origen', async () => {
    unwrap(await provisionErpWorkspace(input));
    h.owned = { id: 'acct-2', name: 'x' };
    unwrap(await provisionErpWorkspace(input, 'health'));
    expect([...h.links.keys()].sort()).toEqual(['123', 'health:123']);
    const [erp, health] = h.keys;
    expect(erp).toMatchObject({ name: 'Cabbity ERP', scopes: LITERAL_SCOPES });
    expect(health).toMatchObject({ name: 'CapiSalud', scopes: [...LITERAL_SCOPES, 'members:read'] });
  });

  it('la clave de Health no ve ni revoca el enlace del ERP', async () => {
    h.keys.push({ id: 'k1' });
    h.links.set('123', { account_id: 'acct-1', api_key_id: 'k1' });
    await revokeErpKey('123', 'health');
    expect(h.keys[0].revoked_at).toBeUndefined();
    const login = { erpCompanyId: '123', email: 'a@b.do', name: null, role: 'agent' as const };
    expect(await erpLoginLink(login, 'http://x', 'health')).toEqual({ ok: false, code: 'not_linked' });
    await revokeErpKey('123');
    expect(h.keys[0].revoked_at).toBeTruthy();
  });
});

describe('checkErpServiceAuth', () => {
  const req = (auth?: string) => new Request('http://x', { headers: auth ? { authorization: auth } : {} });
  it('devuelve el origen; clave vacía o ajena => 401; sin ninguna configurada => 503', () => {
    vi.stubEnv('ERP_PROVISIONING_KEY', 'erp-k');
    vi.stubEnv('HEALTH_PROVISIONING_KEY', 'health-k');
    expect(checkErpServiceAuth(req('Bearer erp-k'))).toEqual({ source: 'erp' });
    expect(checkErpServiceAuth(req('Bearer health-k'))).toEqual({ source: 'health' });
    for (const a of [undefined, 'Bearer ', 'Bearer nope']) {
      expect((checkErpServiceAuth(req(a)) as Response).status).toBe(401);
    }
    vi.stubEnv('HEALTH_PROVISIONING_KEY', '');
    expect((checkErpServiceAuth(req('Bearer health-k')) as Response).status).toBe(401);
    vi.stubEnv('ERP_PROVISIONING_KEY', '');
    expect((checkErpServiceAuth(req('Bearer ')) as Response).status).toBe(503);
    vi.unstubAllEnvs();
  });
});
