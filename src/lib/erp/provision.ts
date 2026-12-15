// ============================================================
// Provisión servicio-a-servicio del ERP (feature 2002): enlaza una
// empresa del ERP con un workspace de wacrm y emite su API key.
//
// Todo corre con el service role. Las lecturas de `erp_links` por
// `erp_company_id` RESUELVEN el tenant (qué cuenta es de esta empresa del
// ERP), así que no pueden llevar filtro de cuenta; las escrituras sí.
// ============================================================

import { timingSafeEqual } from 'node:crypto';
import type { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/auth/admin-client';
import { generateApiKey } from '@/lib/api-keys/keys';
import type { ApiScope } from '@/lib/api-keys/scopes';
import { fail } from '@/lib/api/v1/respond';
import { AUTH_CALLBACK_PATH } from '@/lib/auth/redirects';
import { generateInviteToken, inviteExpiresAt } from '@/lib/auth/invitations';
import { isPlatformAdmin } from '@/lib/auth/platform-admins';
import {
  findAccountOwnedBy,
  findProfileByEmail,
  createConfirmedMember,
  deleteInvitation,
  insertInvitation,
  loadCurrentSubscription,
  manualPlanRow,
  MAX_ACCOUNT_NAME_LENGTH,
  normalizeEmail,
  renameAccount,
} from '@/lib/platform/provisioning';

export const ERP_SCOPES: ApiScope[] = [
  'messages:send',
  'messages:read',
  'templates:read',
  'templates:write',
  'conversations:read',
  'conversations:write',
  'webhooks:manage',
];
export const ERP_KEY_NAME = 'Cabbity ERP';
export const HEALTH_KEY_NAME = 'CapiSalud';
export const ERP_PLAN_ID = 'pro';

/** Quién llama: cada origen tiene su clave de servicio y su propio espacio de enlaces. */
export type ServiceSource = 'erp' | 'health';

/** Health recibe además la lista de miembros (agenda del equipo en el CRM). */
export const scopesFor = (source: ServiceSource): ApiScope[] =>
  source === 'health' ? [...ERP_SCOPES, 'members:read'] : ERP_SCOPES;
const keyNameFor = (source: ServiceSource) => (source === 'health' ? HEALTH_KEY_NAME : ERP_KEY_NAME);
/** `erp_links.erp_company_id` es texto: Health se guarda con prefijo y no choca con ids del ERP. */
export const linkId = (source: ServiceSource, id: string) => (source === 'health' ? `health:${id}` : id);

const sameKey = (supplied: Buffer, expected: string) => {
  const want = Buffer.from(expected);
  return supplied.length === want.length && timingSafeEqual(supplied, want);
};

/** `{source}` = autorizado; si no, la respuesta 503/401 ya construida. */
export function checkErpServiceAuth(request: Request): { source: ServiceSource } | NextResponse {
  const keys: [ServiceSource, string][] = [
    ['erp', process.env.ERP_PROVISIONING_KEY ?? ''],
    ['health', process.env.HEALTH_PROVISIONING_KEY ?? ''],
  ];
  const configured = keys.filter(([, k]) => k);
  if (!configured.length) {
    return fail('erp_provisioning_disabled', 'ERP provisioning is not configured', 503);
  }
  const header = request.headers.get('authorization') ?? '';
  const supplied = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  // Se comparan todas (sin early return) para no filtrar por tiempo cuál coincidió.
  const hits = configured.filter(([, k]) => sameKey(supplied, k));
  if (!hits.length) return fail('unauthorized', 'Missing or invalid service key', 401);
  return { source: hits[0][0] };
}

export interface ProvisionInput {
  erpCompanyId: string;
  companyName: string;
  ownerEmail: string;
  ownerName: string | null;
}

export function parseProvisionInput(body: unknown): ProvisionInput | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const erpCompanyId = b.erp_company_id;
  if (typeof erpCompanyId !== 'string' || !/^\d{1,20}$/.test(erpCompanyId)) return null;
  const companyName = typeof b.company_name === 'string' ? b.company_name.trim() : '';
  if (!companyName || companyName.length > MAX_ACCOUNT_NAME_LENGTH) return null;
  const ownerEmail = normalizeEmail(b.owner_email);
  if (!ownerEmail) return null;
  const ownerName =
    typeof b.owner_name === 'string' && b.owner_name.trim()
      ? b.owner_name.trim().slice(0, MAX_ACCOUNT_NAME_LENGTH)
      : null;
  return { erpCompanyId, companyName, ownerEmail, ownerName };
}

export type ProvisionOutcome =
  | { ok: true; accountId: string; apiKey: string; ownerInvited: false; created: boolean }
  | { ok: false; code: 'email_in_other_workspace' | 'account_linked_elsewhere' | 'invite_failed' };

interface Link {
  account_id: string;
  api_key_id: string | null;
}

async function getLink(erpCompanyId: string): Promise<Link | null> {
  const { data, error } = await supabaseAdmin()
    .from('erp_links')
    .select('account_id, api_key_id')
    .eq('erp_company_id', erpCompanyId)
    .maybeSingle();
  if (error) throw error;
  return (data as Link | null) ?? null;
}

async function revokeKey(keyId: string, accountId: string): Promise<void> {
  const { error } = await supabaseAdmin()
    .from('api_keys')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', keyId)
    .eq('account_id', accountId)
    .is('revoked_at', null);
  if (error) throw error;
}

export async function provisionErpWorkspace(
  input: ProvisionInput,
  source: ServiceSource = 'erp'
): Promise<ProvisionOutcome> {
  const admin = supabaseAdmin();
  const id = linkId(source, input.erpCompanyId);
  let link = await getLink(id);
  let created = false;

  if (!link) {
    let accountId: string;
    const profile = await findProfileByEmail(input.ownerEmail);
    if (profile) {
      const owned = await findAccountOwnedBy(profile.userId);
      if (!owned) return { ok: false, code: 'email_in_other_workspace' };
      accountId = owned.id;
    } else {
      // Confirmado, sin contraseña ni correo: entra por «Abrir CRM» (#2018).
      const made = await createConfirmedMember({
        email: input.ownerEmail,
        fullName: input.ownerName ?? input.ownerEmail,
      });
      // `exists` = carrera con un registro simultáneo; reintentar cae en la rama anterior.
      if (!made.ok) return { ok: false, code: 'invite_failed' };
      const owned = await findAccountOwnedBy(made.userId);
      if (!owned) throw new Error('created user has no account');
      await renameAccount(owned.id, input.companyName);
      accountId = owned.id;
    }

    const { error } = await admin
      .from('erp_links')
      .insert({ erp_company_id: id, account_id: accountId });
    if (!error) {
      link = { account_id: accountId, api_key_id: null };
      created = true;
    } else if (error.code === '23505') {
      // Doble clic concurrente (mismo erp_company_id) o workspace ya enlazado a otra empresa.
      link = await getLink(id);
      if (!link) return { ok: false, code: 'account_linked_elsewhere' };
    } else {
      throw error;
    }
  }

  const accountId = link.account_id;
  const previousKeyId = link.api_key_id;
  const sub = await loadCurrentSubscription(accountId);
  if (!sub || !['active', 'past_due'].includes(sub.status ?? '')) {
    const { error } = await admin
      .from('subscriptions')
      .upsert(manualPlanRow(accountId, ERP_PLAN_ID), { onConflict: 'account_id' });
    if (error) throw error;
  }

  // Insertar antes de revocar: si algo falla a medias, el ERP conserva una clave válida.
  const key = generateApiKey();
  const { data: row, error: keyError } = await admin
    .from('api_keys')
    .insert({
      account_id: accountId,
      created_by: null,
      name: keyNameFor(source),
      key_prefix: key.prefix,
      key_hash: key.hash,
      scopes: scopesFor(source),
    })
    .select('id')
    .single();
  if (keyError || !row) throw keyError ?? new Error('api key insert returned no row');
  const { error: linkError } = await admin
    .from('erp_links')
    .update({ api_key_id: row.id })
    .eq('erp_company_id', id)
    .eq('account_id', accountId);
  if (linkError) throw linkError;
  if (previousKeyId) await revokeKey(previousKeyId, accountId);

  return { ok: true, accountId, apiKey: key.plaintext, ownerInvited: false, created };
}

/** Revoca la clave vigente del enlace; no-op si no hay. Enlace y workspace se conservan. */
export async function revokeErpKey(erpCompanyId: string, source: ServiceSource = 'erp'): Promise<void> {
  const id = linkId(source, erpCompanyId);
  const link = await getLink(id);
  if (!link?.api_key_id) return;
  await revokeKey(link.api_key_id, link.account_id);
  const { error } = await supabaseAdmin()
    .from('erp_links')
    .update({ api_key_id: null })
    .eq('erp_company_id', id)
    .eq('account_id', link.account_id);
  if (error) throw error;
}

export interface LoginInput {
  erpCompanyId: string;
  email: string;
  name: string | null;
  role: 'admin' | 'agent';
}

export function parseLoginInput(body: unknown): LoginInput | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const erpCompanyId = b.erp_company_id;
  if (typeof erpCompanyId !== 'string' || !/^\d{1,20}$/.test(erpCompanyId)) return null;
  const email = normalizeEmail(b.email);
  if (!email) return null;
  if (b.role !== 'admin' && b.role !== 'agent') return null;
  const name =
    typeof b.name === 'string' && b.name.trim()
      ? b.name.trim().slice(0, MAX_ACCOUNT_NAME_LENGTH)
      : null;
  return { erpCompanyId, email, name, role: b.role };
}

export type LoginOutcome =
  | { ok: true; url: string; createdMember: boolean }
  | { ok: false; code: 'not_linked' | 'email_in_other_workspace' | 'no_seats' | 'login_failed' };

/**
 * Enlace de un solo uso para entrar a wacrm como `input.email` (feature 2018).
 * El workspace sale SOLO de `erp_links`; nunca se mueve a nadie de cuenta ni
 * se toca el rol de un usuario existente. No registra el token ni la URL.
 */
export async function erpLoginLink(
  input: LoginInput,
  baseUrl: string,
  source: ServiceSource = 'erp'
): Promise<LoginOutcome> {
  const link = await getLink(linkId(source, input.erpCompanyId));
  if (!link) return { ok: false, code: 'not_linked' };

  let profile = await findProfileByEmail(input.email);
  let createdMember = false;
  if (!profile) {
    const { token, hash } = generateInviteToken();
    const invitation = await insertInvitation({
      accountId: link.account_id,
      tokenHash: hash,
      role: input.role,
      createdBy: null,
      label: input.email,
      expiresAt: inviteExpiresAt(1),
    });
    const made = await createConfirmedMember({
      email: input.email,
      fullName: input.name ?? input.email,
      inviteToken: token,
    });
    if (!made.ok) {
      await deleteInvitation(link.account_id, invitation.id);
      if (made.reason === 'rejected') return { ok: false, code: 'no_seats' };
      if (made.reason === 'failed') return { ok: false, code: 'login_failed' };
      // `exists`: doble clic simultáneo; el otro ya lo creó.
      profile = await findProfileByEmail(input.email);
      if (!profile) return { ok: false, code: 'login_failed' };
    } else {
      createdMember = true;
      profile = { userId: made.userId, accountId: link.account_id, fullName: null, email: input.email };
    }
  }
  if (profile.accountId !== link.account_id || (await isPlatformAdmin(profile.userId))) {
    return { ok: false, code: 'email_in_other_workspace' };
  }

  const admin = supabaseAdmin();
  // Un dueño de #2002 que nunca aceptó el correo antiguo sigue sin confirmar.
  const { data: user } = await admin.auth.admin.getUserById(profile.userId);
  if (user?.user && !user.user.email_confirmed_at) {
    await admin.auth.admin.updateUserById(profile.userId, { email_confirm: true });
  }
  const { data, error } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email: input.email,
  });
  const hashed = data?.properties?.hashed_token;
  if (error || !hashed) return { ok: false, code: 'login_failed' };

  const qs = new URLSearchParams({ token_hash: hashed, type: 'magiclink', next: '/inbox' });
  return {
    ok: true,
    url: `${baseUrl.replace(/\/+$/, '')}${AUTH_CALLBACK_PATH}?${qs}`,
    createdMember,
  };
}
