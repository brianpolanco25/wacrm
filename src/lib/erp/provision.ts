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
import {
  findAccountOwnedBy,
  findProfileByEmail,
  inviteAuthUser,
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
  'conversations:read',
  'conversations:write',
];
export const ERP_KEY_NAME = 'Cabbity ERP';
export const ERP_PLAN_ID = 'pro';

/** null = autorizado; si no, la respuesta 503/401 ya construida. */
export function checkErpServiceAuth(request: Request): NextResponse | null {
  const expected = process.env.ERP_PROVISIONING_KEY ?? '';
  if (!expected) {
    return fail('erp_provisioning_disabled', 'ERP provisioning is not configured', 503);
  }
  const header = request.headers.get('authorization') ?? '';
  const supplied = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const want = Buffer.from(expected);
  if (supplied.length !== want.length || !timingSafeEqual(supplied, want)) {
    return fail('unauthorized', 'Missing or invalid service key', 401);
  }
  return null;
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
  | { ok: true; accountId: string; apiKey: string; ownerInvited: boolean; created: boolean }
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
  redirectTo: string
): Promise<ProvisionOutcome> {
  const admin = supabaseAdmin();
  let link = await getLink(input.erpCompanyId);
  let created = false;
  let ownerInvited = false;

  if (!link) {
    let accountId: string;
    const profile = await findProfileByEmail(input.ownerEmail);
    if (profile) {
      const owned = await findAccountOwnedBy(profile.userId);
      if (!owned) return { ok: false, code: 'email_in_other_workspace' };
      accountId = owned.id;
    } else {
      const invited = await inviteAuthUser({
        email: input.ownerEmail,
        fullName: input.ownerName,
        redirectTo,
      });
      // `exists` = carrera con un registro simultáneo; reintentar cae en la rama anterior.
      if (!invited.ok) return { ok: false, code: 'invite_failed' };
      const owned = await findAccountOwnedBy(invited.userId);
      if (!owned) throw new Error('invited user has no account');
      await renameAccount(owned.id, input.companyName);
      accountId = owned.id;
      ownerInvited = true;
    }

    const { error } = await admin
      .from('erp_links')
      .insert({ erp_company_id: input.erpCompanyId, account_id: accountId });
    if (!error) {
      link = { account_id: accountId, api_key_id: null };
      created = true;
    } else if (error.code === '23505') {
      // Doble clic concurrente (mismo erp_company_id) o workspace ya enlazado a otra empresa.
      link = await getLink(input.erpCompanyId);
      if (!link) return { ok: false, code: 'account_linked_elsewhere' };
      ownerInvited = false;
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
      name: ERP_KEY_NAME,
      key_prefix: key.prefix,
      key_hash: key.hash,
      scopes: ERP_SCOPES,
    })
    .select('id')
    .single();
  if (keyError || !row) throw keyError ?? new Error('api key insert returned no row');
  const { error: linkError } = await admin
    .from('erp_links')
    .update({ api_key_id: row.id })
    .eq('erp_company_id', input.erpCompanyId)
    .eq('account_id', accountId);
  if (linkError) throw linkError;
  if (previousKeyId) await revokeKey(previousKeyId, accountId);

  return { ok: true, accountId, apiKey: key.plaintext, ownerInvited, created };
}

/** Revoca la clave vigente del enlace; no-op si no hay. Enlace y workspace se conservan. */
export async function revokeErpKey(erpCompanyId: string): Promise<void> {
  const link = await getLink(erpCompanyId);
  if (!link?.api_key_id) return;
  await revokeKey(link.api_key_id, link.account_id);
  const { error } = await supabaseAdmin()
    .from('erp_links')
    .update({ api_key_id: null })
    .eq('erp_company_id', erpCompanyId)
    .eq('account_id', link.account_id);
  if (error) throw error;
}
