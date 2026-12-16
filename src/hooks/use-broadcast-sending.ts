'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { BATCH_SEND_ATTEMPTS, batchRetryDelayMs } from '@/lib/broadcast-retry';
import { Contact, MessageTemplate } from '@/types';
import type { SendTimeParams } from '@/lib/whatsapp/template-send-builder';

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export interface AudienceConfig {
  type: 'all' | 'tags' | 'custom_field' | 'csv';
  tagIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: { phone: string; name?: string }[];
  /** Contacts carrying any of these tags are subtracted from the result. */
  excludeTagIds?: string[];
}

/**
 * Variable mapping — each template placeholder (by key, usually "1",
 * "2", …) is resolved at send time. `field` maps to a built-in contact
 * field (name/phone/email/company); `custom_field` maps to a
 * contact_custom_values.value row keyed by the custom_fields.id stored
 * in `value`.
 */
export type VariableMapping =
  | { type: 'static'; value: string }
  | { type: 'field'; value: string }
  | { type: 'custom_field'; value: string };

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /**
   * Media URL for an IMAGE/VIDEO/DOCUMENT header. Required at send
   * time for media-header templates — Meta rejects the send without
   * it. Passed through as `messageParams.headerMediaUrl`; the builder
   * falls back to the template's stored URL only when this is empty.
   */
  headerMediaUrl?: string;
  /**
   * Sender number (fase 4 §1). Written onto the `broadcasts` row so
   * every batch of this campaign — and any resume days later — leaves
   * through the same number. Null falls back to the account default.
   */
  whatsAppConfigId?: string | null;
}

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (payload: BroadcastPayload) => Promise<string>;
  isProcessing: boolean;
  progress: number;
}

/**
 * Meta rate-limit buffer. 10 per batch + 1 s pause matches the spec
 * and keeps us comfortably under Meta's per-phone-number messaging
 * rate so a large broadcast never trips the upstream limiter.
 *
 * Note this shape when touching `RATE_LIMITS.broadcast`: a campaign is
 * many calls to `/api/whatsapp/broadcast`, not one. A 1 000-recipient
 * send is ~100 calls over several minutes, and a bucket sized for
 * "one call per campaign" throttles most of it away (issue #472).
 */
const SEND_BATCH_SIZE = 10;
const SEND_BATCH_DELAY_MS = 1000;

/** `broadcast_recipients` inserts are independent of the send rate. */
const INSERT_BATCH_SIZE = 200;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BroadcastApiResult {
  phone: string;
  contact_id?: string;
  status: 'sent' | 'failed';
  whatsapp_message_id?: string;
  error?: string;
}

/**
 * Lote para `/api/whatsapp/broadcast`. No filtra: el servidor decide si el
 * contacto es alcanzable (teléfono o BSUID) y devuelve su motivo si no.
 */
export function toBatchRecipients(
  batch: Array<{
    template_params?: unknown;
    contact?: Pick<Contact, 'id' | 'phone' | 'wa_user_id'> | null;
  }>,
  messageParams?: SendTimeParams
) {
  return batch.map((r) => ({
    // Contacto borrado: '' y la ruta lo falla por no ser alcanzable.
    contact_id: r.contact?.id ?? '',
    phone: r.contact?.phone ?? null,
    wa_user_id: r.contact?.wa_user_id ?? null,
    // Read back off the row rather than re-resolved, so this
    // pass and any later resume send identical params.
    params: Array.isArray(r.template_params)
      ? (r.template_params as string[])
      : [],
    ...(messageParams ? { messageParams } : {}),
  }));
}

/** Resultado de un contacto; un BSUID no tiene teléfono con que emparejar. */
export function resultFor(results: BroadcastApiResult[], contactId: string) {
  return results.find((r) => r.contact_id === contactId);
}

/** contactId → (customFieldId → value). */
type CustomValueIndex = Map<string, Map<string, string>>;

/**
 * Per-contact resolution of custom-field placeholders. Static and
 * built-in-field mappings resolve synchronously; custom fields read
 * from a pre-built index to avoid N+1 queries during the send loop.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: Contact,
  customValues?: Map<string, string>
): string[] {
  // Keys are typically "1","2",... — numeric-aware sort keeps
  // {{1}} before {{10}}.
  const keys = Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });

  return keys.map((key) => {
    const v = variables[key];
    if (v.type === 'static') return v.value;

    if (v.type === 'field') {
      const fieldMap: Record<string, string | undefined> = {
        name: contact.name,
        // Fase 6 §5: sin teléfono, la variable queda vacía.
        phone: contact.phone ?? undefined,
        email: contact.email,
        company: contact.company,
      };
      return fieldMap[v.value] ?? '';
    }

    // custom_field
    return customValues?.get(v.value) ?? '';
  });
}

/**
 * Bulk-fetch contact_custom_values for a set of contacts. Returns an
 * index keyed by contact_id → field_id → value.
 */
async function fetchCustomValueIndex(
  supabase: ReturnType<typeof createClient>,
  contactIds: string[]
): Promise<CustomValueIndex> {
  const index: CustomValueIndex = new Map();
  if (contactIds.length === 0) return index;

  // Supabase PostgREST caps the .in(...) IN-clause roughly at 1000
  // values. Page through to stay safe.
  const PAGE = 500;
  for (let i = 0; i < contactIds.length; i += PAGE) {
    const slice = contactIds.slice(i, i + PAGE);
    const { data } = await supabase
      .from('contact_custom_values')
      .select('contact_id, custom_field_id, value')
      .in('contact_id', slice);

    for (const row of data ?? []) {
      const bucket = index.get(row.contact_id) ?? new Map<string, string>();
      bucket.set(row.custom_field_id, row.value ?? '');
      index.set(row.contact_id, bucket);
    }
  }
  return index;
}

type BrowserClient = ReturnType<typeof createClient>;

/** PostgREST's default `max-rows`: a read without `.range()` stops here. */
const READ_PAGE = 1000;
/** Ids per `.in()` call — every id goes in the URL. */
const IN_CHUNK = 500;

/**
 * Read every row of a query, `READ_PAGE` at a time. `page` builds the
 * query for one window and must carry a stable `.order()`, or rows can
 * repeat or vanish between pages.
 *
 * shortcut: a page shorter than READ_PAGE is taken as the last one, so a
 * server `max-rows` below 1000 would cut the read short; lower READ_PAGE
 * if that setting ever changes.
 */
export async function fetchAllPages<T>(
  label: string,
  page: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += READ_PAGE) {
    const { data, error } = await page(from, from + READ_PAGE - 1);
    if (error) throw new Error(`${label}: ${error.message}`);
    rows.push(...(data ?? []));
    if (!data || data.length < READ_PAGE) return rows;
  }
}

/** Contacts by id, `IN_CHUNK` ids per request. */
async function fetchContactsByIds(
  supabase: BrowserClient,
  ids: string[]
): Promise<Contact[]> {
  const contacts: Contact[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data, error } = await supabase
      .from('contacts')
      .select('*')
      .in('id', ids.slice(i, i + IN_CHUNK));
    if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
    contacts.push(...(data ?? []));
  }
  return contacts;
}

/** Every recipient row of a broadcast, joined to its contact. */
export function fetchBroadcastRecipients(
  supabase: BrowserClient,
  broadcastId: string
) {
  return fetchAllPages('Failed to fetch broadcast recipients', (from, to) =>
    supabase
      .from('broadcast_recipients')
      .select('*, contact:contacts(*)')
      .eq('broadcast_id', broadcastId)
      .order('id')
      .range(from, to)
  );
}

// Audience resolution reads the contact book of the account this
// browser is showing. The `all` branch filters by `account_id`
// explicitly: RLS stopped being a one-account filter in migration 057
// (a platform operator inside a support session reads the impersonated
// account too), and "all contacts" must mean one company's. The
// branches that start from tag / custom-field ids inherit the account
// from those ids.
export async function resolveAudience(
  supabase: BrowserClient,
  accountId: string | null,
  audience: AudienceConfig
): Promise<Contact[]> {
  let contacts: Contact[] = [];
  if (!accountId) return contacts;

  if (audience.type === 'all') {
    const rows = await fetchAllPages<Contact>(
      'Failed to fetch contacts',
      (from, to) =>
        supabase
          .from('contacts')
          .select('*')
          .eq('account_id', accountId)
          .order('id')
          .range(from, to)
    );
    // Offset paging can re-read a row when a contact is inserted between
    // pages; a duplicate would get the template twice.
    contacts = [...new Map(rows.map((c) => [c.id, c])).values()];
  } else if (
    audience.type === 'tags' &&
    audience.tagIds &&
    audience.tagIds.length > 0
  ) {
    const tagIds = audience.tagIds;
    const contactTags = await fetchAllPages<{ contact_id: string }>(
      'Failed to fetch contact tags',
      (from, to) =>
        supabase
          .from('contact_tags')
          .select('contact_id')
          .in('tag_id', tagIds)
          .order('id')
          .range(from, to)
    );
    contacts = await fetchContactsByIds(supabase, [
      ...new Set(contactTags.map((ct) => ct.contact_id)),
    ]);
  } else if (audience.type === 'custom_field' && audience.customField) {
    contacts = await resolveCustomFieldAudience(supabase, audience.customField);
  } else if (audience.type === 'csv' && audience.csvContacts) {
    contacts = await upsertCsvContacts(
      supabase,
      accountId,
      audience.csvContacts
    );
  }

  // Apply exclude tags (every audience type, CSV included: its contacts
  // are real rows by now).
  // A failed read throws: sending to people the user excluded is worse
  // than not sending.
  if (audience.excludeTagIds && audience.excludeTagIds.length > 0) {
    const excludeTagIds = audience.excludeTagIds;
    const excludeRows = await fetchAllPages<{ contact_id: string }>(
      'Failed to fetch excluded contacts',
      (from, to) =>
        supabase
          .from('contact_tags')
          .select('contact_id')
          .in('tag_id', excludeTagIds)
          .order('id')
          .range(from, to)
    );
    const excludedIds = new Set(excludeRows.map((r) => r.contact_id));
    contacts = contacts.filter((c) => !excludedIds.has(c.id));
  }

  return contacts;
}

/**
 * CSV uploads arrive as raw phone/name pairs, not DB rows. Before we
 * can insert broadcast_recipients (whose contact_id FKs contacts.id),
 * we need real contacts.id UUIDs. So: look up each CSV phone in the
 * caller's contacts table; insert any that don't exist; return the
 * resolved set.
 *
 * Pre-existing implementation synthesized `csv-N` strings as
 * contact_id, which failed the UUID cast on insert — every CSV
 * broadcast silently created zero recipients.
 */
async function upsertCsvContacts(
  supabase: BrowserClient,
  accountId: string,
  csvRows: { phone: string; name?: string }[]
): Promise<Contact[]> {
  if (csvRows.length === 0) return [];

  const {
    data: { session },
  } = await supabase.auth.getSession();
  const user = session?.user;
  if (!user) {
    throw new Error('You are not signed in.');
  }

  // De-duplicate by phone within the CSV (users can paste duplicates).
  const uniqueByPhone = new Map<string, { phone: string; name?: string }>();
  for (const row of csvRows) {
    if (row.phone) uniqueByPhone.set(row.phone, row);
  }
  const phones = [...uniqueByPhone.keys()];

  // Lookup of existing contacts by phone, IN_CHUNK phones per request.
  const byPhone = new Map<string, Contact>();
  for (let i = 0; i < phones.length; i += IN_CHUNK) {
    const { data: existing, error: lookupErr } = await supabase
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .eq('user_id', user.id)
      .in('phone', phones.slice(i, i + IN_CHUNK));
    if (lookupErr) {
      throw new Error(`Failed to look up CSV contacts: ${lookupErr.message}`);
    }
    for (const c of (existing ?? []) as Contact[]) {
      if (c.phone) byPhone.set(c.phone, c);
    }
  }

  // Insert only missing contacts, in one batch per 200 rows (PostgREST
  // has a default payload cap — 200 keeps individual requests small).
  const missing = phones
    .filter((p) => !byPhone.has(p))
    .map((phone) => ({
      user_id: user.id,
      account_id: accountId,
      phone,
      name: uniqueByPhone.get(phone)?.name ?? null,
    }));

  const INSERT_CHUNK = 200;
  for (let i = 0; i < missing.length; i += INSERT_CHUNK) {
    const chunk = missing.slice(i, i + INSERT_CHUNK);
    const { data: inserted, error: insertErr } = await supabase
      .from('contacts')
      .insert(chunk)
      .select();
    if (insertErr) {
      throw new Error(`Failed to create CSV contacts: ${insertErr.message}`);
    }
    for (const c of (inserted ?? []) as Contact[]) {
      if (c.phone) byPhone.set(c.phone, c);
    }
  }

  // Preserve input order so analytics roughly matches the CSV order.
  return phones
    .map((p) => byPhone.get(p))
    .filter((c): c is Contact => Boolean(c));
}

async function resolveCustomFieldAudience(
  supabase: BrowserClient,
  filter: CustomFieldFilter
): Promise<Contact[]> {
  const { fieldId, operator, value } = filter;

  const matches = await fetchAllPages<{ contact_id: string }>(
    'Custom-field filter failed',
    (from, to) => {
      // Build the WHERE clause for the operator. PostgREST supports
      // eq/neq/ilike via the query builder — use ilike with wildcards
      // for "contains" so the match is case-insensitive.
      let query = supabase
        .from('contact_custom_values')
        .select('contact_id')
        .eq('custom_field_id', fieldId);

      if (operator === 'is') query = query.eq('value', value);
      else if (operator === 'is_not') query = query.neq('value', value);
      else if (operator === 'contains')
        query = query.ilike('value', `%${value}%`);

      return query.order('id').range(from, to);
    }
  );

  return fetchContactsByIds(supabase, [
    ...new Set(matches.map((m) => m.contact_id)),
  ]);
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const { accountId } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  async function createAndSendBroadcast(
    payload: BroadcastPayload
  ): Promise<string> {
    setIsProcessing(true);
    setProgress(0);

    const supabase = createClient();

    try {
      // ── Step 0: Resolve current user ──────────────────────────────
      // broadcasts.user_id is NOT NULL + guarded by RLS
      // (auth.uid() = user_id). Without this, the INSERT below was
      // silently failing with 23502 / 42501 — the wizard would
      // no-op with no feedback.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        throw new Error('You are not signed in.');
      }
      if (!accountId) {
        throw new Error('Your profile is not linked to an account.');
      }

      // ── Step 1: Resolve audience contacts ─────────────────────────
      setProgress(5);
      const contacts = await resolveAudience(
        supabase,
        accountId,
        payload.audience
      );

      if (contacts.length === 0) {
        throw new Error('No contacts found for this audience.');
      }

      // ── Step 2: Create broadcast row ──────────────────────────────
      setProgress(10);
      const { data: broadcast, error: broadcastError } = await supabase
        .from('broadcasts')
        .insert({
          user_id: user.id,
          account_id: accountId,
          name: payload.name,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
          },
          whatsapp_config_id: payload.whatsAppConfigId ?? null,
          status: 'sending',
          total_recipients: contacts.length,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        })
        .select()
        .single();

      if (broadcastError || !broadcast) {
        throw new Error(
          `Failed to create broadcast: ${broadcastError?.message ?? 'unknown error'}`
        );
      }

      // ── Step 3: Insert recipient rows ─────────────────────────────
      // Custom values are fetched BEFORE the insert so each row can
      // carry its resolved template params. Those params are what makes
      // the campaign resumable server-side (issue #472): the send loop
      // below runs in this browser tab, and if the tab goes away the
      // only record of what {{1}} should be for each contact is this
      // column. Resolving once here also means the resume sends exactly
      // what this pass would have.
      setProgress(20);
      const customValueIndex = await fetchCustomValueIndex(
        supabase,
        contacts.map((c) => c.id)
      );
      const paramsByContact = new Map(
        contacts.map((contact) => [
          contact.id,
          resolveVariables(
            payload.variables,
            contact,
            customValueIndex.get(contact.id)
          ),
        ])
      );
      const recipientRows = contacts.map((contact) => ({
        broadcast_id: broadcast.id,
        contact_id: contact.id,
        status: 'pending' as const,
        template_params: paramsByContact.get(contact.id) ?? [],
      }));

      for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
        const batch = recipientRows.slice(i, i + INSERT_BATCH_SIZE);
        const { error: recipientError } = await supabase
          .from('broadcast_recipients')
          .insert(batch);
        if (recipientError) {
          // Previous impl logged and marched on — the broadcast then ran
          // with an incomplete recipient set, so webhook status updates
          // couldn't find some rows and the aggregate counts drifted.
          // Flip the broadcast to failed so the user sees the problem
          // immediately, then throw to abort the send loop.
          await supabase
            .from('broadcasts')
            .update({
              status: 'failed',
              failed_count: contacts.length,
            })
            .eq('id', broadcast.id);
          throw new Error(
            `Failed to insert recipient batch ${i / INSERT_BATCH_SIZE + 1}: ${recipientError.message}`
          );
        }
      }

      // ── Step 4: Fetch recipients back (joined contact) ────────────
      setProgress(30);
      const recipients = await fetchBroadcastRecipients(supabase, broadcast.id);

      let failedCount = 0;
      const totalRecipients = recipients.length;

      // Media-header templates (image/video/document) require a media
      // URL on every send. Collected in the personalize step and applied
      // to all recipients; falls back to the template's stored URL on the
      // server when omitted.
      const headerType = payload.template.header_type;
      const isMediaHeader =
        headerType === 'image' ||
        headerType === 'video' ||
        headerType === 'document';
      const headerMediaUrl = payload.headerMediaUrl?.trim();
      const messageParams =
        isMediaHeader && headerMediaUrl ? { headerMediaUrl } : undefined;

      for (let i = 0; i < recipients.length; i += SEND_BATCH_SIZE) {
        const batch = recipients.slice(i, i + SEND_BATCH_SIZE);

        const apiRecipients = toBatchRecipients(batch, messageParams);

        try {
          // Send the batch, waiting out a 429 rather than writing the
          // whole batch off as failed. Only 429 is replayed — see
          // batchRetryDelayMs for why nothing else can be.
          let data: { error?: string; results?: BroadcastApiResult[] } = {};
          for (let attempt = 1; ; attempt++) {
            const res = await fetch('/api/whatsapp/broadcast', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                // The campaign this batch belongs to. The server
                // weighs the plan's `broadcast_recipients` allowance
                // against the campaign's outstanding recipients, not
                // against this batch of ten — without it a large
                // campaign could be refused in the middle (fase 3 §4).
                broadcast_id: broadcast.id,
                recipients: apiRecipients,
                template_name: payload.template.name,
                template_language: payload.template.language ?? 'en_US',
              }),
            });

            data = await res.json();
            if (res.ok) break;

            const retryIn =
              attempt < BATCH_SEND_ATTEMPTS
                ? batchRetryDelayMs(res.status, res.headers.get('Retry-After'))
                : null;
            if (retryIn === null) {
              throw new Error(data.error || 'Broadcast API request failed');
            }
            await sleep(retryIn);
          }

          for (const recipient of batch) {
            const result = resultFor(
              (data.results ?? []) as BroadcastApiResult[],
              recipient.contact?.id ?? ''
            );

            if (!result) {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: 'No result from broadcast API',
                })
                .eq('id', recipient.id);
              continue;
            }

            if (result.status === 'sent') {
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'sent',
                  sent_at: new Date().toISOString(),
                  whatsapp_message_id: result.whatsapp_message_id ?? null,
                  error_message: null,
                })
                .eq('id', recipient.id);
            } else {
              failedCount++;
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: result.error ?? 'Unknown error',
                })
                .eq('id', recipient.id);
            }
          }
        } catch (err) {
          for (const recipient of batch) {
            failedCount++;
            await supabase
              .from('broadcast_recipients')
              .update({
                status: 'failed',
                error_message:
                  err instanceof Error ? err.message : 'Unknown error',
              })
              .eq('id', recipient.id);
          }
        }

        const progressPct =
          30 + Math.round(((i + batch.length) / totalRecipients) * 60);
        setProgress(progressPct);

        if (i + SEND_BATCH_SIZE < recipients.length) {
          await sleep(SEND_BATCH_DELAY_MS);
        }
      }

      // ── Step 5: Finalize status ───────────────────────────────────
      // Aggregate counts are maintained by the DB trigger (migration
      // 003); we only flip the final status here.
      setProgress(95);
      const finalStatus = failedCount === totalRecipients ? 'failed' : 'sent';
      await supabase
        .from('broadcasts')
        .update({ status: finalStatus })
        .eq('id', broadcast.id);

      setProgress(100);
      return broadcast.id;
    } finally {
      setIsProcessing(false);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress };
}
