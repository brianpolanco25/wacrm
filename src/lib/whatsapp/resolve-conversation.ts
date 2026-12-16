// ============================================================
// Resolve (or create) the conversation for a phone number.
//
// The dashboard composer always has a `conversation_id` in hand. The
// public API doesn't — an external automation knows a *phone number*,
// not an internal UUID. This helper bridges that: given an E.164
// phone, it finds-or-creates the contact and its conversation so the
// shared `sendMessageToConversation` core can run unchanged.
//
// It deliberately reuses the exact find-or-create logic the inbound
// webhook uses (the `findExistingContact` dedupe helper, the
// one-conversation-per-(account, contact) convention, the
// account_id-tenancy / user_id-audit split) so a contact created via
// the API is indistinguishable from one created by an inbound message.
//
// Audit user: created rows need a NOT NULL `user_id`. As with the
// webhook (where there's no logged-in human either), we attribute
// them to the WhatsApp config owner — a stable account-level default.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  findContactByWaUserId,
  findExistingContact,
  isUniqueViolation,
} from '@/lib/contacts/dedupe';
import { sanitizePhoneForMeta, isValidE164 } from '@/lib/whatsapp/phone-utils';
import { isValidBsuid } from '@/lib/whatsapp/bsuid';
import {
  SendMessageError,
  toSendMessageError,
} from '@/lib/whatsapp/send-message';
import {
  resolveWhatsAppConfig,
  type WhatsAppConfigRow,
} from '@/lib/whatsapp/resolve-config';
import { resolveAuditUserId, ContactError } from '@/lib/api/v1/contacts';

export interface ResolvedConversation {
  conversationId: string;
  contactId: string;
  /** True if this call created the contact (vs matched an existing one). */
  contactCreated: boolean;
}

/** A quién va dirigido: teléfono (`to`) o BSUID (`to_user_id`). */
export interface ConversationTarget {
  phone?: string | null;
  waUserId?: string | null;
}

/**
 * Compat: la firma de siempre, por teléfono.
 */
export async function resolveConversationByPhone(
  db: SupabaseClient,
  accountId: string,
  phone: string,
  name?: string | null,
  configId?: string | null
): Promise<ResolvedConversation> {
  return resolveConversationForTarget(db, accountId, { phone }, name, configId);
}

/**
 * Find or create the contact + conversation for a recipient within
 * `accountId`. Throws `SendMessageError` (shared with the send core,
 * so the route maps one error family) on a bad recipient, a missing
 * WhatsApp config, or a DB failure.
 *
 * Fase 6 §5: el destinatario puede llegar como teléfono E.164 o como
 * BSUID. Con los dos, manda el teléfono —es la identidad estable— y el
 * BSUID solo se guarda en el contacto que se cree.
 */
export async function resolveConversationForTarget(
  db: SupabaseClient,
  accountId: string,
  target: ConversationTarget,
  name?: string | null,
  /** Explicit sender number (the public API's `from`), already
   *  translated to our row id. Null = the account default. */
  configId?: string | null
): Promise<ResolvedConversation> {
  const sanitized = sanitizePhoneForMeta(target.phone ?? '');
  const waUserId = target.waUserId?.trim() ?? '';
  const hasPhone = isValidE164(sanitized);

  if (!hasPhone && !waUserId) {
    throw new SendMessageError(
      'bad_request',
      "'to' must be a valid phone number in E.164 format (e.g. +14155550123)",
      400
    );
  }
  if (!hasPhone && !isValidBsuid(waUserId)) {
    throw new SendMessageError(
      'bad_request',
      "'to_user_id' must be a WhatsApp user id in the form CC.<alphanumerics>",
      400
    );
  }

  // Fail fast (and create nothing) when the account has no WhatsApp
  // connected — the same error the send would raise anyway. Post-053
  // an account can have several numbers, so this resolves the one this
  // send will actually go through (explicit `from`, else the default)
  // and seals it onto the conversation it may be about to create.
  let config: WhatsAppConfigRow;
  try {
    config = (await resolveWhatsAppConfig(db, { accountId, configId })).row;
  } catch (err) {
    throw toSendMessageError(err);
  }

  // Audit user for created rows = the single account-wide default used
  // by every public-API write (see resolveAuditUserId), so a contact
  // created here is attributed identically to one created via
  // POST /api/v1/contacts. resolveAuditUserId throws ContactError only
  // if the owner can't be resolved — remap it to the send error family
  // the callers already handle.
  let ownerUserId: string;
  try {
    ownerUserId = await resolveAuditUserId(db, accountId);
  } catch (err) {
    if (err instanceof ContactError) {
      throw new SendMessageError('db_error', err.message, err.status);
    }
    throw err;
  }

  // ---- contact -------------------------------------------------
  let contactId: string;
  let contactCreated = false;

  // El teléfono manda en la búsqueda; el BSUID cubre a quien nunca nos
  // dio número.
  const existing =
    (hasPhone ? await findExistingContact(db, accountId, sanitized) : null) ??
    (waUserId ? await findContactByWaUserId(db, accountId, waUserId) : null);
  if (existing) {
    contactId = existing.id;
    if (name && name !== existing.name) {
      await db
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existing.id);
    }
  } else {
    const { data: created, error: createErr } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        user_id: ownerUserId,
        phone: hasPhone ? sanitized : null,
        wa_user_id: waUserId || null,
        name: name || (hasPhone ? sanitized : waUserId),
      })
      .select('id')
      .single();

    if (createErr || !created) {
      // Lost a race against a concurrent inbound/API create — the
      // unique index (migration 022) rejected the duplicate. Re-resolve.
      if (isUniqueViolation(createErr)) {
        const raced =
          (hasPhone
            ? await findExistingContact(db, accountId, sanitized)
            : null) ??
          (waUserId
            ? await findContactByWaUserId(db, accountId, waUserId)
            : null);
        if (raced) {
          contactId = raced.id;
        } else {
          throw new SendMessageError(
            'db_error',
            'Failed to create contact',
            500
          );
        }
      } else {
        console.error(
          '[resolve-conversation] contact create error:',
          createErr
        );
        throw new SendMessageError('db_error', 'Failed to create contact', 500);
      }
    } else {
      contactId = created.id;
      contactCreated = true;
    }
  }

  // ---- conversation -------------------------------------------
  // One conversation per (account, contact) — same convention as the
  // webhook. Order oldest-first and take one row rather than
  // `.maybeSingle()`, which errors on ≥2 rows: if duplicates predate the
  // unique index (migration 036), we resolve to the canonical survivor
  // instead of falling through and creating yet another (issue #363).
  const conversationId = await findOrCreateConversationRow(
    db,
    accountId,
    contactId,
    ownerUserId,
    config.id
  );

  return { conversationId, contactId, contactCreated };
}

/**
 * Find (oldest-first) or create the single conversation for
 * `(accountId, contactId)`. Handles the unique-index race the same way
 * the inbound webhook does: on a 23505 from a concurrent create,
 * re-resolve the winning row rather than failing the send.
 */
export async function findOrCreateConversationRow(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  ownerUserId: string,
  whatsAppConfigId: string
): Promise<string> {
  const { data: existing, error: findErr } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1);

  if (findErr) {
    console.error('[resolve-conversation] conversation lookup error:', findErr);
    throw new SendMessageError(
      'db_error',
      'Failed to resolve conversation',
      500
    );
  }

  if (existing && existing.length > 0) {
    return existing[0].id;
  }

  const { data: newConv, error: convErr } = await db
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: ownerUserId,
      contact_id: contactId,
      // Seal the sender number onto the thread (migration 053) so every
      // later reply — inbox, flow, automation — goes out through the
      // same one instead of falling back to the account default.
      whatsapp_config_id: whatsAppConfigId,
    })
    .select('id')
    .single();

  if (convErr || !newConv) {
    if (isUniqueViolation(convErr)) {
      const { data: raced } = await db
        .from('conversations')
        .select('id')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1);
      if (raced && raced.length > 0) {
        return raced[0].id;
      }
    }
    console.error('[resolve-conversation] conversation create error:', convErr);
    throw new SendMessageError(
      'db_error',
      'Failed to create conversation',
      500
    );
  }

  return newConv.id;
}
