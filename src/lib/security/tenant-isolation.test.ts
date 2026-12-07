import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDatabase, type Row } from './fake-supabase';
import {
  unscopedServiceRoleQueries,
  type ScopeWaiver,
} from './service-role-audit';
import { encrypt } from '@/lib/whatsapp/encryption';
import { hashApiKey } from '@/lib/api-keys/keys';
import { API_SCOPES } from '@/lib/api-keys/scopes';
import { currentPeriodStart } from '@/lib/billing/entitlements';

// ============================================================
// Tenant-isolation suite.
//
// Every route that runs with the service role bypasses RLS, so the only
// thing standing between two companies is the `.eq('account_id', …)`
// each query carries by hand. This suite seeds two accounts — A and B —
// with parallel data in EVERY table those routes touch, runs each route
// as an actor from A, and asserts three things:
//
//   1. nothing that belongs to B appears in the response;
//   2. addressing B's ids as A yields 404 (never 403, never the row);
//   3. B's rows are byte-for-byte unchanged afterwards.
//
// And, after every single test, a fourth thing that does not depend on
// the test having thought of the right case: every query the route ran
// through the service role carried its account scope (see
// `service-role-audit.ts` and GLOBAL_WAIVERS below).
//
// The database is `fake-supabase.ts`, which evaluates queries for real.
// B's rows are deliberately seeded FIRST in each table and, where the
// data allows it, B carries the same phone number / template name as A,
// so an unscoped `.limit(1)` or `.single()` lands on B — removing an
// `account_id` filter from any covered route fails a test here.
//
// Routes that run under the cookie-session client rely on RLS, which the
// fake simulates from migration 017; they are covered so a switch to the
// admin client without a filter would surface immediately.
// ============================================================

const A = 'acct-a';
const B = 'acct-b';
// Real UUIDs: the templates lifecycle route rejects a non-UUID template
// id outright, and a legacy `<uid>/…` storage path is only recognised as
// one when the first segment parses as a UUID.
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const TPL_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const TPL_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const SHARED_PHONE = '+15551230000';
// El MISMO BSUID en las dos cuentas. Meta lo emite por par
// portafolio/usuario, así que en rigor sería distinto para cada
// negocio; se comparte a propósito para que un fallo de acotación
// (buscar el contacto por `wa_user_id` sin `account_id`) case con la
// fila equivocada y el test lo vea. Fase 6 §5.
const SHARED_WA_USER_ID = 'US.1349700000000001';
const KEY_A = 'wacrm_live_keyA_keyA_keyA_keyA_keyA_keyA_keyA';
const KEY_B = 'wacrm_live_keyB_keyB_keyB_keyB_keyB_keyB_keyB';

const h = vi.hoisted(() => ({
  db: null as unknown as import('./fake-supabase').FakeDatabase,
  actor: { userId: '', accountId: 'acct-a' } as {
    userId: string;
    accountId: string;
  },
  after: [] as (() => Promise<void> | void)[],
  meta: {
    sends: [] as { fn: string; args: Record<string, unknown> }[],
  },
  webhookEvents: [] as { accountId: string; event: string }[],
  /** Result of the platform signature check (#1651 signs as a tenant). */
  platformSignatureOk: true,
  ingestedDocuments: [] as string[],
  validatedAiKeys: [] as string[],
  /** Browser cookie jar, for the support-session routes. */
  cookies: new Map<string, string>(),
  /** Emails the s9.4 routes asked Supabase to invite. */
  invitedEmails: [] as string[],
  createdMembers: [] as string[],
}));

// ---- module mocks --------------------------------------------------

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => h.db.asUser(h.actor),
}));

// The support-session routes read and write a cookie. A plain in-memory
// jar is enough: what this suite cares about is which account the queries
// they run are scoped to, not the Set-Cookie header.
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      h.cookies.has(name) ? { name, value: h.cookies.get(name) } : undefined,
    set: (name: string, value: string) => h.cookies.set(name, value),
    delete: (name: string) => h.cookies.delete(name),
  }),
}));

// Every admin client (the three lib modules and the two routes that
// build their own from `@supabase/supabase-js`) resolves to the current
// test's database through one forwarding client.
vi.mock('@supabase/supabase-js', async (importOriginal) => {
  const mod = await import('./fake-supabase');
  const forward = mod.forwardingClient(() => h.db.admin);
  return {
    ...(await importOriginal<typeof import('@supabase/supabase-js')>()),
    createClient: () => forward,
  };
});
vi.mock('@/lib/flows/admin-client', async () => {
  const mod = await import('./fake-supabase');
  const forward = mod.forwardingClient(() => h.db.admin);
  return { supabaseAdmin: () => forward };
});
vi.mock('@/lib/automations/admin-client', async () => {
  const mod = await import('./fake-supabase');
  const forward = mod.forwardingClient(() => h.db.admin);
  return { supabaseAdmin: () => forward };
});
vi.mock('@/lib/ai/admin-client', async () => {
  const mod = await import('./fake-supabase');
  const forward = mod.forwardingClient(() => h.db.admin);
  return { supabaseAdmin: () => forward };
});

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (cb: () => Promise<void> | void) => {
    h.after.push(cb);
  },
}));

vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: () => ({
    success: true,
    limit: 1000,
    remaining: 999,
    reset: Date.now() + 60_000,
  }),
}));

vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@/lib/whatsapp/meta-api')>();
  const record =
    (fn: string, result: unknown) => async (args: Record<string, unknown>) => {
      h.meta.sends.push({ fn, args });
      return result;
    };
  return {
    ...original,
    sendTextMessage: record('sendTextMessage', { messageId: 'wamid.T' }),
    sendTemplateMessage: record('sendTemplateMessage', {
      messageId: 'wamid.TPL',
    }),
    sendMediaMessage: record('sendMediaMessage', { messageId: 'wamid.M' }),
    sendInteractiveButtons: record('sendInteractiveButtons', {
      messageId: 'wamid.B',
    }),
    sendInteractiveList: record('sendInteractiveList', {
      messageId: 'wamid.L',
    }),
    sendReactionMessage: record('sendReactionMessage', {
      messageId: 'wamid.R',
    }),
    uploadMedia: record('uploadMedia', { mediaId: 'MEDIA-1' }),
    getMediaUrl: record('getMediaUrl', {
      url: 'https://lookaside.fbsbx.com/x',
      mimeType: 'image/jpeg',
      fileSize: 10,
    }),
    downloadMedia: record('downloadMedia', {
      buffer: Buffer.alloc(10),
      contentType: 'image/jpeg',
    }),
    verifyPhoneNumber: record('verifyPhoneNumber', {
      id: 'pn-x',
      display_phone_number: '+1 555 000',
    }),
    registerPhoneNumber: record('registerPhoneNumber', {
      success: true,
      alreadyRegistered: false,
    }),
    subscribeWabaToApp: record('subscribeWabaToApp', undefined),
    // p11.1: the payment-method check after a save. Not recorded in
    // `sends` (it is a read, and the A↔B assertions above are about what
    // reaches Meta in a customer's name); answering here keeps the
    // suite off the network.
    getWabaFundingInfo: async (args: Record<string, unknown>) => ({
      id: args.wabaId,
      primary_funding_id: 'fund-1',
    }),
    // Template lifecycle. Kept out of dry-run mode on purpose: the
    // dry-run short-circuit skips the header-handle step, which is the
    // one place those routes touch the service-role client.
    submitMessageTemplate: record('submitMessageTemplate', {
      id: 'meta-tpl-new',
      status: 'PENDING',
    }),
    editMessageTemplate: record('editMessageTemplate', { success: true }),
    deleteMessageTemplate: record('deleteMessageTemplate', { success: true }),
    uploadResumableMedia: record('uploadResumableMedia', {
      handle: 'HANDLE-1',
    }),
  };
});

function seedOwner(email: string): string {
  const userId = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  h.db.rows('accounts').push({
    id: accountId,
    name: email,
    owner_user_id: userId,
  });
  h.db.rows('profiles').push({
    id: `profile-${userId}`,
    user_id: userId,
    account_id: accountId,
    account_role: 'owner',
    full_name: '',
    email,
  });
  h.db.rows('subscriptions').push({
    id: `sub-${accountId}`,
    account_id: accountId,
    plan_id: 'pro',
    provider: 'paypal',
    // 073 (s9.6): the seed is `incomplete` now, no trial.
    status: 'incomplete',
    provider_subscription_id: null,
  });
  return userId;
}

// s9.4: `inviteUserByEmail` is Supabase Auth, not PostgREST, and the fake
// has no `auth.admin`. What matters to this suite is what it does to the
// database: Supabase creates the auth user and `handle_new_user()` (017)
// gives them a profile and a company of their own, and 073 its unpaid
// `incomplete` seed (046 seeded a trial before it).
// That is simulated here, so the route's writes that follow land on a real
// third company and the snapshots of A and B can be compared.
vi.mock('@/lib/platform/provisioning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/platform/provisioning')>()),
  inviteAuthUser: async ({ email }: { email: string }) => {
    h.invitedEmails.push(email);
    return { ok: true, userId: seedOwner(email) };
  },
  // i12.2: `auth.admin.createUser` is Supabase Auth too. With the invite
  // token in the metadata, `handle_new_user()` (090) finds the pending
  // invitation by its hash, makes the person a member of THAT company
  // with its role and accepts it — no company of their own. Simulated
  // here so the snapshot comparison sees exactly what the trigger writes.
  createConfirmedMember: async ({
    email,
    fullName,
    inviteToken,
  }: {
    email: string;
    fullName: string;
    inviteToken?: string;
  }) => {
    // #2018: sin token = dueño nuevo con cuenta propia, sin correo.
    if (!inviteToken) return { ok: true, userId: seedOwner(email) };
    const { hashInviteToken } = await import('@/lib/auth/invitations');
    const invitation = h.db
      .rows('account_invitations')
      .find(
        (r) =>
          r.token_hash === hashInviteToken(inviteToken) && r.accepted_at == null
      );
    if (!invitation) return { ok: false, reason: 'rejected' };
    const userId = crypto.randomUUID();
    h.db.rows('profiles').push({
      id: `profile-${userId}`,
      user_id: userId,
      account_id: invitation.account_id,
      account_role: invitation.role,
      full_name: fullName,
      email,
    });
    invitation.accepted_at = new Date().toISOString();
    invitation.accepted_by_user_id = userId;
    h.createdMembers.push(email);
    return { ok: true, userId };
  },
}));

vi.mock('@/lib/whatsapp/webhook-signature', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/whatsapp/webhook-signature')
  >()),
  verifyMetaWebhookSignature: () => h.platformSignatureOk,
}));

vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: async (
    _db: unknown,
    accountId: string,
    event: string
  ) => {
    h.webhookEvents.push({ accountId, event });
  },
}));

vi.mock('@/lib/ai/generate', () => ({
  generateReply: async () => ({
    text: 'AI says hi',
    handoff: false,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  }),
}));
vi.mock('@/lib/ai/knowledge', () => ({
  retrieveKnowledge: async () => [],
  ingestDocument: async (
    _db: unknown,
    _accountId: string,
    _config: unknown,
    documentId: string
  ) => {
    h.ingestedDocuments.push(documentId);
  },
}));
vi.mock('@/lib/ai/validate', () => ({
  validateAiCredentials: async ({ apiKey }: { apiKey: string }) => {
    h.validatedAiKeys.push(apiKey);
  },
}));

// ---- routes under test ---------------------------------------------

import * as v1Me from '@/app/api/v1/me/route';
import * as v1Contacts from '@/app/api/v1/contacts/route';
import * as v1ContactById from '@/app/api/v1/contacts/[id]/route';
import * as v1Conversations from '@/app/api/v1/conversations/route';
import * as v1ConversationById from '@/app/api/v1/conversations/[id]/route';
import * as v1ConversationMessages from '@/app/api/v1/conversations/[id]/messages/route';
import * as v1Messages from '@/app/api/v1/messages/route';
import * as v1Broadcasts from '@/app/api/v1/broadcasts/route';
import * as v1BroadcastById from '@/app/api/v1/broadcasts/[id]/route';
import * as v1Webhooks from '@/app/api/v1/webhooks/route';
import * as v1WebhookById from '@/app/api/v1/webhooks/[id]/route';
import * as v1WebhookDeliveries from '@/app/api/v1/webhooks/[id]/deliveries/route';
import * as v1WebhookRetry from '@/app/api/v1/webhooks/[id]/deliveries/[deliveryId]/retry/route';
import * as v1WebhookTest from '@/app/api/v1/webhooks/[id]/test/route';
import * as v1WebhookRotate from '@/app/api/v1/webhooks/[id]/rotate-secret/route';
import * as v1ConversationExport from '@/app/api/v1/conversations/[id]/export/route';
import * as v1Exports from '@/app/api/v1/exports/route';
import * as v1ExportById from '@/app/api/v1/exports/[id]/route';
import * as waSend from '@/app/api/whatsapp/send/route';
import * as waBroadcast from '@/app/api/whatsapp/broadcast/route';
import * as waBroadcastResume from '@/app/api/whatsapp/broadcast/[id]/resume/route';
import * as waWebhook from '@/app/api/whatsapp/webhook/route';
import * as waCoexistenceCron from '@/app/api/whatsapp/coexistence/cron/route';
import * as waConfig from '@/app/api/whatsapp/config/route';
import * as waConfigById from '@/app/api/whatsapp/config/[id]/route';
import * as waEmbeddedSignup from '@/app/api/whatsapp/embedded-signup/route';
import * as waPaymentStatus from '@/app/api/whatsapp/config/payment-status/route';
import * as waServiceCap from '@/app/api/whatsapp/service-cap/route';
import * as waTemplateById from '@/app/api/whatsapp/templates/[id]/route';
import * as waTemplateSubmit from '@/app/api/whatsapp/templates/submit/route';
import * as automationsCron from '@/app/api/automations/cron/route';
import * as flowsCron from '@/app/api/flows/cron/route';
import * as automations from '@/app/api/automations/route';
import * as automationById from '@/app/api/automations/[id]/route';
import * as automationDuplicate from '@/app/api/automations/[id]/duplicate/route';
import * as flows from '@/app/api/flows/route';
import * as flowById from '@/app/api/flows/[id]/route';
import * as flowActivate from '@/app/api/flows/[id]/activate/route';
import * as quickReplies from '@/app/api/quick-replies/route';
import * as quickReplyById from '@/app/api/quick-replies/[id]/route';
import * as aiDraft from '@/app/api/ai/draft/route';
import * as aiConfig from '@/app/api/ai/config/route';
import * as aiUsage from '@/app/api/ai/usage/route';
import * as aiAutoreply from '@/app/api/ai/autoreply/[conversationId]/route';
import * as aiKnowledge from '@/app/api/ai/knowledge/route';
import * as aiKnowledgeById from '@/app/api/ai/knowledge/[id]/route';
import * as aiKnowledgeReindex from '@/app/api/ai/knowledge/reindex/route';
import * as aiPlayground from '@/app/api/ai/playground/route';
import * as aiTest from '@/app/api/ai/test/route';
import { getCurrentAccount } from '@/lib/auth/account';
import { SUPPORT_COOKIE, signSupportSession } from '@/lib/auth/impersonation';
import * as platformImpersonate from '@/app/api/platform/impersonate/route';
import * as platformImpersonateStop from '@/app/api/platform/impersonate/stop/route';
import * as platformAccounts from '@/app/api/platform/accounts/route';
import * as erpProvision from '@/app/api/erp/provision/route';
import * as erpLogin from '@/app/api/erp/login/route';
import * as platformAccountById from '@/app/api/platform/accounts/[id]/route';
import * as platformAccountHold from '@/app/api/platform/accounts/[id]/hold/route';
import * as platformMetrics from '@/app/api/platform/metrics/route';
import * as platformPlans from '@/app/api/platform/plans/route';
import * as platformPlanById from '@/app/api/platform/plans/[id]/route';
import * as platformPlanSync from '@/app/api/platform/plans/[id]/sync/route';
import * as platformAccountPlan from '@/app/api/platform/accounts/[id]/plan/route';
import * as platformAccountMetaPricing from '@/app/api/platform/accounts/[id]/meta-pricing/route';
import * as platformAccountMembers from '@/app/api/platform/accounts/[id]/members/route';
import * as platformAccountMemberCreate from '@/app/api/platform/accounts/[id]/members/create/route';
import * as platformOperators from '@/app/api/platform/operators/route';
import * as platformOperatorById from '@/app/api/platform/operators/[userId]/route';
// Etiquetas (fase 7 §2) y plantillas (fase 7 §3) de la API pública. Al
// final de la lista a propósito: las dos mitades de la fase crecían por
// el mismo sitio en paralelo.
import * as v1Tags from '@/app/api/v1/tags/route';
import * as v1TagById from '@/app/api/v1/tags/[id]/route';
// s9.6: step 1 of the paid onboarding.
import * as onboardingCompany from '@/app/api/onboarding/company/route';
// m14.1: the server signer for media objects in support sessions.
import * as mediaSign from '@/app/api/media/sign/route';
import * as v1ContactTags from '@/app/api/v1/contacts/[id]/tags/route';
import * as v1ContactTagById from '@/app/api/v1/contacts/[id]/tags/[tagId]/route';
import * as v1Templates from '@/app/api/v1/templates/route';
import * as v1TemplateById from '@/app/api/v1/templates/[id]/route';
import * as v1TemplatesSync from '@/app/api/v1/templates/sync/route';
// s10.4: statements at the cut-off (customer side, operator side, cron).
import * as billingStatements from '@/app/api/billing/statements/route';
import * as billingStatementClaim from '@/app/api/billing/statements/[sid]/claim-paid/route';
import * as billingCron from '@/app/api/billing/cron/route';
import * as billingMetaUsage from '@/app/api/billing/meta-usage/route';
import * as billingBroadcastEstimate from '@/app/api/billing/broadcast-estimate/route';
import * as platformStatements from '@/app/api/platform/accounts/[id]/statements/route';
import * as platformStatementConfirm from '@/app/api/platform/accounts/[id]/statements/[sid]/confirm/route';
// n13.1: catálogo de integraciones (plataforma) y su activación por cuenta.
import * as platformIntegrations from '@/app/api/platform/integrations/route';
import * as platformIntegrationById from '@/app/api/platform/integrations/[id]/route';
import * as platformIntegrationOps from '@/app/api/platform/integrations/[id]/operations/route';
import * as platformIntegrationOpById from '@/app/api/platform/integrations/[id]/operations/[opId]/route';
import * as accountIntegrations from '@/app/api/account/integrations/route';
import * as accountIntegrationById from '@/app/api/account/integrations/[integrationId]/route';
import * as accountIntegrationTest from '@/app/api/account/integrations/[integrationId]/test/route';
import { executeIntegrationOperation } from '@/lib/integrations/execute';
import { loadAiToolset } from '@/lib/ai/tools/load';
import { runToolLoop } from '@/lib/ai/tools/loop';

// ---- seed ------------------------------------------------------------

const PAST = '2026-01-01T00:00:00.000Z';
const OLDER = '2025-12-31T00:00:00.000Z';
/** Far enough out that the seeded subscriptions are never mid-lapse. */
const FUTURE = '2099-01-01T00:00:00.000Z';

/**
 * Two parallel accounts. B is seeded first in every table on purpose,
 * and shares the customer phone number and the template name with A, so
 * an unscoped lookup lands on B's row.
 */
function seed(): FakeDatabase {
  const perAccount = (acct: string, user: string, tag: string) => {
    const created = acct === B ? OLDER : PAST;
    return {
      account: { id: acct, name: `Company ${tag}`, owner_user_id: user },
      profile: {
        id: `profile-${tag}`,
        user_id: user,
        account_id: acct,
        account_role: 'owner',
        full_name: `Owner ${tag}`,
      },
      config: {
        id: `cfg-${tag}`,
        account_id: acct,
        user_id: user,
        phone_number_id: `pn-${tag}`,
        waba_id: `waba-${tag}`,
        access_token: encrypt(`token-${tag}`),
        verify_token: encrypt(`verify-${tag}`),
        status: 'connected',
        mirror_inbound_media: false,
        // Fase 4 §1: each account's only number is its default. Without
        // it the resolver falls to step 4 (oldest survivor), and B's row
        // is seeded first — so a missing account filter would land on B.
        is_default: true,
        created_at: created,
      },
      contact: {
        id: `contact-${tag}`,
        account_id: acct,
        user_id: user,
        phone: SHARED_PHONE,
        wa_user_id: SHARED_WA_USER_ID,
        wa_username: `cliente_${tag}`,
        name: `Customer ${tag}`,
        email: null,
        company: null,
        created_at: created,
        updated_at: created,
      },
      conversation: {
        id: `conv-${tag}`,
        account_id: acct,
        user_id: user,
        whatsapp_config_id: `cfg-${tag}`,
        contact_id: `contact-${tag}`,
        status: 'open',
        unread_count: 0,
        last_message_text: 'hi',
        last_message_at: created,
        assigned_agent_id: null,
        ai_autoreply_disabled: false,
        ai_reply_count: 0,
        created_at: created,
        updated_at: created,
      },
      message: {
        id: `msg-${tag}`,
        conversation_id: `conv-${tag}`,
        sender_type: 'customer',
        content_type: 'text',
        content_text: `hello from ${tag}`,
        message_id: `wamid.in-${tag}`,
        status: 'delivered',
        created_at: created,
      },
      apiKey: {
        id: `key-${tag}`,
        account_id: acct,
        created_by: user,
        name: `key ${tag}`,
        key_hash: hashApiKey(acct === A ? KEY_A : KEY_B),
        scopes: [...API_SCOPES],
        expires_at: null,
        revoked_at: null,
      },
      automation: {
        id: `auto-${tag}`,
        account_id: acct,
        user_id: user,
        name: `auto ${tag}`,
        description: null,
        trigger_type: 'new_message_received',
        trigger_config: {},
        is_active: true,
        execution_count: 0,
        created_at: created,
      },
      pending: {
        id: `pending-${tag}`,
        automation_id: `auto-${tag}`,
        account_id: acct,
        user_id: user,
        contact_id: `contact-${tag}`,
        log_id: null,
        parent_step_id: null,
        branch: null,
        next_step_position: 0,
        context: {},
        run_at: OLDER,
        status: 'pending',
      },
      flow: {
        id: `flow-${tag}`,
        account_id: acct,
        user_id: user,
        name: `flow ${tag}`,
        description: null,
        status: 'active',
        trigger_type: 'keyword',
        trigger_config: { keywords: ['hello'] },
        entry_node_id: 'start',
        fallback_policy: { on_timeout_hours: 24 },
        created_at: created,
      },
      flowNode: {
        id: `node-${tag}`,
        flow_id: `flow-${tag}`,
        node_key: 'start',
        node_type: 'end',
        config: {},
        created_at: created,
      },
      flowRun: {
        id: `run-${tag}`,
        flow_id: `flow-${tag}`,
        account_id: acct,
        user_id: user,
        contact_id: `contact-${tag}`,
        conversation_id: `conv-${tag}`,
        status: 'active',
        current_node_key: 'start',
        vars: {},
        reprompt_count: 0,
        started_at: OLDER,
        last_advanced_at: OLDER,
      },
      quickReply: {
        id: `qr-${tag}`,
        account_id: acct,
        user_id: user,
        title: `qr ${tag}`,
        kind: 'text',
        content_text: `snippet ${tag}`,
        interactive_payload: null,
        created_at: created,
      },
      broadcast: {
        id: `bc-${tag}`,
        account_id: acct,
        user_id: user,
        name: `bc ${tag}`,
        template_name: 'promo',
        template_language: 'en_US',
        status: 'sent',
        total_recipients: 1,
        sent_count: 0,
        delivered_count: 0,
        read_count: 0,
        replied_count: 0,
        failed_count: 1,
        delivery_locked_at: null,
        created_at: created,
        updated_at: created,
      },
      recipient: {
        id: `rcpt-${tag}`,
        broadcast_id: `bc-${tag}`,
        contact_id: `contact-${tag}`,
        status: 'failed',
        template_params: [],
        whatsapp_message_id: null,
        error_message: 'boom',
        created_at: created,
      },
      webhook: {
        id: `wh-${tag}`,
        account_id: acct,
        created_by: user,
        url: `https://hooks.${tag}.example/in`,
        secret: encrypt(`whsec-${tag}`),
        events: ['message.received'],
        is_active: true,
        failure_count: 0,
        created_at: created,
      },
      // Fase 7 §4: la bitácora de entregas es de la cuenta y su
      // `payload` lleva datos del cliente final.
      webhookDelivery: {
        id: `whd-${tag}`,
        account_id: acct,
        endpoint_id: `wh-${tag}`,
        event: 'message.received',
        payload: {
          id: `evt-${tag}`,
          event: 'message.received',
          occurred_at: created,
          account_id: acct,
          data: { text: `secreto de ${tag}` },
        },
        attempt: 1,
        status: 'failed',
        next_attempt_at: created,
        last_status_code: 500,
        last_error: 'endpoint responded 500',
        created_at: created,
        delivered_at: null,
      },
      // Fase 7 §5: un encargo de exportación terminado por cuenta. El de
      // B apunta a un objeto de su propio bucket: si una ruta firmara sin
      // filtrar, la firma saldría en la respuesta de A.
      exportJob: {
        id: `exp-${tag}`,
        account_id: acct,
        api_key_id: `key-${tag}`,
        kind: 'conversations',
        params: {},
        format: 'json',
        status: 'done',
        row_count: 1,
        file_path: `${acct}/exp-${tag}.json`,
        error: null,
        created_at: created,
        started_at: created,
        finished_at: created,
        expires_at: FUTURE,
      },
      aiConfig: {
        id: `ai-${tag}`,
        account_id: acct,
        provider: 'openai',
        model: `gpt-${tag}`,
        api_key: encrypt(`sk-${tag}`),
        system_prompt: null,
        is_active: true,
        auto_reply_enabled: false,
        auto_reply_max_per_conversation: 3,
        handoff_agent_id: null,
        embeddings_api_key: null,
      },
      knowledge: {
        id: `kb-${tag}`,
        account_id: acct,
        created_by: user,
        title: `doc ${tag}`,
        content: `content ${tag}`,
        updated_at: created,
      },
      template: {
        id: acct === A ? TPL_A : TPL_B,
        meta_template_id: `meta-tpl-${tag}`,
        account_id: acct,
        user_id: user,
        name: 'promo',
        language: 'en_US',
        status: 'APPROVED',
        category: 'MARKETING',
        header_type: null,
        header_content: null,
        header_media_url: null,
        body_text: `Hello {{1}} from ${tag}`,
        footer_text: null,
        buttons: [],
        created_at: created,
      },
      usage: {
        id: `usage-${tag}`,
        account_id: acct,
        conversation_id: `conv-${tag}`,
        mode: 'draft',
        provider: 'openai',
        model: `gpt-${tag}`,
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
        created_at: new Date().toISOString(),
      },
      // Fase 3: both accounts are on the same plan, ACTIVE, with room
      // to spare — the enforcement layer (`assertWritable`,
      // `assertPlanFeature`, `assertQuota`) now runs on nearly every
      // route here, and an account without these rows 500s before the
      // leak it is being tested for could ever happen. The point of the
      // suite is unchanged: what is audited is whether the billing
      // queries carry their own account scope.
      subscription: {
        id: `sub-${tag}`,
        account_id: acct,
        plan_id: 'pro',
        status: 'active',
        provider: 'paypal',
        provider_subscription_id: `paypal-${tag}`,
        cycle: 'month',
        trial_ends_at: null,
        grace_until: null,
        current_period_end: FUTURE,
        cancel_at_period_end: false,
        last_event_at: null,
        created_at: created,
        updated_at: created,
      },
      usageCounter: {
        id: `counter-${tag}`,
        account_id: acct,
        metric: 'messages_out',
        period_start: currentPeriodStart(),
        value: 1,
        updated_at: created,
      },
    };
  };

  const b = perAccount(B, USER_B, 'b');
  const a = perAccount(A, USER_A, 'a');
  const both = <K extends keyof typeof a>(k: K): Row[] => [b[k], a[k]];

  return new FakeDatabase(
    {
      accounts: both('account'),
      profiles: both('profile'),
      whatsapp_config: both('config'),
      contacts: both('contact'),
      conversations: both('conversation'),
      messages: both('message'),
      // #1651 (migración 089): lotes de coexistencia, vacíos de salida.
      whatsapp_coexistence_batches: [],
      api_keys: both('apiKey'),
      automations: both('automation'),
      automation_steps: [],
      automation_logs: [],
      automation_pending_executions: both('pending'),
      flows: both('flow'),
      flow_nodes: both('flowNode'),
      flow_runs: both('flowRun'),
      flow_run_events: [],
      quick_replies: both('quickReply'),
      broadcasts: both('broadcast'),
      broadcast_recipients: both('recipient'),
      webhook_endpoints: both('webhook'),
      webhook_deliveries: both('webhookDelivery'),
      export_jobs: both('exportJob'),
      ai_configs: both('aiConfig'),
      ai_knowledge_documents: both('knowledge'),
      ai_usage_log: both('usage'),
      message_templates: both('template'),
      subscriptions: both('subscription'),
      usage_counters: both('usageCounter'),
      // The price list is a global catalogue with no account_id: one
      // row shared by every tenant, seeded by migration 041.
      plans: [
        {
          id: 'pro',
          name: 'Pro',
          price_usd_month: 79,
          price_usd_year: 790,
          limits: {
            operators: 10,
            contacts: 10000,
            messages_out: 15000,
            ai_replies: 3000,
            broadcast_recipients: 10000,
            knowledge_documents: 50,
            numbers: 1,
            retention_months: 24,
          },
          features: [
            'ai_autoreply',
            'ai_knowledge',
            'auto_assign',
            'api',
            'webhooks',
          ],
          is_public: true,
          sort_order: 2,
        },
      ],
      // Migration 070: PayPal ids of the catalogue, no account_id either.
      plan_provider_history: [],
      tags: [],
      contact_tags: [],
      // Migration 055. Seeded empty: nobody operates the platform until a
      // row is put here by hand, and the tests that need one add it.
      platform_admins: [],
      impersonation_log: [],
      // Migration 072. Declared so that a support session's first trail
      // row does not show up as a new table in an account snapshot.
      impersonation_actions: [],
      // Migrations 048 and 041. Declared even though empty so that
      // merely READING them does not make the table appear and show up
      // as a difference in an account snapshot.
      checkout_intents: [],
      billing_events: [],
      // Migración 091 (n13.1): catálogo global de integraciones y su
      // activación por cuenta. Vacías de salida; el bloque de integraciones
      // las siembra.
      integrations: [],
      integration_operations: [],
      account_integrations: [],
      integration_calls: [],
    },
    {
      // Migration 037: one transaction for the broadcast + recipients.
      create_broadcast_with_recipients: (args, db) => {
        const broadcastId = db.nextId('broadcasts');
        db.rows('broadcasts').push({
          id: broadcastId,
          account_id: args.p_account_id,
          user_id: args.p_user_id,
          name: args.p_name,
          template_name: args.p_template_name,
          template_language: args.p_template_language,
          status: 'sending',
          total_recipients: args.p_total_recipients,
          delivery_locked_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        const contactIds = args.p_contact_ids as string[];
        return contactIds.map((contactId) => {
          const id = db.nextId('broadcast_recipients');
          db.rows('broadcast_recipients').push({
            id,
            broadcast_id: broadcastId,
            contact_id: contactId,
            status: 'pending',
            template_params: [],
          });
          return {
            broadcast_id: broadcastId,
            recipient_id: id,
            contact_id: contactId,
          };
        });
      },
      bump_conversation_on_inbound: (args, db) => {
        const conv = db
          .rows('conversations')
          .find((c) => c.id === args.p_conversation_id);
        if (conv) {
          conv.unread_count = ((conv.unread_count as number) ?? 0) + 1;
          conv.last_message_text = args.p_last_message_text;
        }
        return null;
      },
      claim_ai_reply_slot: () => true,
      // Migration 041: upsert keyed by (account_id, metric, period).
      // Modelled per account so a counter written against the wrong
      // tenant is visible in the snapshot of B.
      increment_usage: (args, db) => {
        const accountId = args.p_account_id as string;
        const metric = args.p_metric as string;
        const period = currentPeriodStart();
        const row = db
          .rows('usage_counters')
          .find(
            (c) =>
              c.account_id === accountId &&
              c.metric === metric &&
              c.period_start === period
          );
        const delta = Number(args.p_delta ?? 1);
        if (row) {
          row.value = Number(row.value ?? 0) + delta;
          return row.value;
        }
        db.rows('usage_counters').push({
          id: db.nextId('usage_counters'),
          account_id: accountId,
          metric,
          period_start: period,
          value: delta,
          updated_at: new Date().toISOString(),
        });
        return delta;
      },
      // Migration 058: the census of the platform panel. Cross-account by
      // definition — it is the list of every customer — and granted to
      // `service_role` alone. Modelled thinly: one row per account, with
      // the aggregates the panel reads.
      platform_account_list: (args, db) => {
        const search = ((args.p_search as string | null) ?? '')
          .trim()
          .toLowerCase();
        const all = db.rows('accounts').filter(
          (a) =>
            !search ||
            String(a.name ?? '')
              .toLowerCase()
              .includes(search) ||
            a.id === search
        );
        return all.map((a) => {
          const sub = db
            .rows('subscriptions')
            .find((r) => r.account_id === a.id);
          return {
            account_id: a.id,
            name: a.name,
            created_at: a.created_at ?? PAST,
            member_count: db
              .rows('profiles')
              .filter((pr) => pr.account_id === a.id).length,
            plan_id: sub?.plan_id ?? null,
            subscription_status: sub?.status ?? null,
            manual_hold_at: sub?.manual_hold_at ?? null,
            trial_ends_at: sub?.trial_ends_at ?? null,
            current_period_end: sub?.current_period_end ?? null,
            grace_until: sub?.grace_until ?? null,
            last_activity_at: null,
            usage: {},
            total_count: all.length,
          };
        });
      },
      // Migration 069: the Resumen of the platform panel. Aggregates of
      // the whole service, granted to `service_role` alone. Modelled
      // thinly: the counts the suite can check, no ids at all.
      platform_metrics: (_args, db) => {
        const accounts = db.rows('accounts');
        const subs = db.rows('subscriptions');
        const byStatus: Record<string, number> = {};
        for (const a of accounts) {
          const status =
            (subs.find((r) => r.account_id === a.id)?.status as string) ??
            'none';
          byStatus[status] = (byStatus[status] ?? 0) + 1;
        }
        return {
          generated_at: PAST,
          accounts: { total: accounts.length, by_status: byStatus },
          signups: { last_7_days: 0, last_30_days: 0, weekly: [] },
          revenue: { mrr_usd: 0, arr_usd: 0, paying_accounts: 0 },
          comped: 0,
          delinquent: { past_due: 0, suspended: 0, total: 0 },
          whatsapp: {
            connected: db
              .rows('whatsapp_config')
              .filter((r) => r.status === 'connected').length,
          },
          messages_month: { period_start: null, inbound: 0, outbound: 0 },
        };
      },
    }
  );
}

// ---- helpers ---------------------------------------------------------

function req(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Request {
  return new Request(`https://crm.test${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const asKeyA = { authorization: `Bearer ${KEY_A}` };
const params = <T extends Record<string, string>>(p: T) => ({
  params: Promise.resolve(p),
});

async function drainAfter(): Promise<void> {
  while (h.after.length > 0) {
    const cb = h.after.shift()!;
    await cb();
  }
}

/** Every id belonging to B, as a flat set — nothing in a response may hit it. */
function idsOfB(): Set<string> {
  return h.db.idsOf(B);
}

/** Recursively collect every string value in a JSON payload. */
function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => stringsIn(v, out));
  else if (value && typeof value === 'object') {
    Object.values(value).forEach((v) => stringsIn(v, out));
  }
  return out;
}

function expectNoBIds(payload: unknown): void {
  const b = idsOfB();
  const leaked = stringsIn(payload).filter((s) => b.has(s));
  expect(leaked, `response leaked ids belonging to account B`).toEqual([]);
}

function expectBUnchanged(before: ReturnType<FakeDatabase['snapshot']>): void {
  expect(h.db.snapshot(B)).toEqual(before);
}

function inboundWebhookBody(phoneNumberId: string, text = 'hello') {
  return {
    entry: [
      {
        id: 'waba',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '1',
                phone_number_id: phoneNumberId,
              },
              contacts: [
                { wa_id: '15551230000', profile: { name: 'Customer' } },
              ],
              messages: [
                {
                  id: `wamid.${Math.random().toString(36).slice(2)}`,
                  from: '15551230000',
                  timestamp: '1700000000',
                  type: 'text',
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

/**
 * Un entrante como los de abril de 2026: sin `from` ni `wa_id`, con el
 * BSUID en `from_user_id` / `contacts[].user_id`. Fase 6 §5.
 */
function inboundBsuidWebhookBody(phoneNumberId: string, text = 'hola') {
  return {
    entry: [
      {
        id: 'waba',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '1',
                phone_number_id: phoneNumberId,
              },
              contacts: [
                {
                  user_id: SHARED_WA_USER_ID,
                  profile: { name: 'Customer', username: 'cliente' },
                },
              ],
              messages: [
                {
                  id: `wamid.${Math.random().toString(36).slice(2)}`,
                  from_user_id: SHARED_WA_USER_ID,
                  timestamp: '1700000000',
                  type: 'text',
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

// ---- the per-query property ------------------------------------------
//
// Case-by-case leak tests answer "does this route leak today". They say
// nothing about the query a future patch adds. The audit below closes
// that: after EVERY test, each query the routes ran through the service
// role must carry its account scope — a filter on `account_id`, an
// `account_id` on the rows it writes, the parent key of a table that has
// no such column, or an account argument on an RPC.
//
// What is left is the handful of queries that genuinely cannot carry an
// account: they are the ones that RESOLVE the account, or the cron
// sweeps that run across all of them by design. Each is waived here by
// name, with the reason, and the waiver is as narrow as the query.

const GLOBAL_WAIVERS: ScopeWaiver[] = [
  {
    table: 'api_keys',
    op: 'select',
    by: ['key_hash'],
    reason:
      'This IS the tenant resolver: the presented key hash is what yields an ' +
      'account_id (src/lib/api-keys/store.ts). Nothing upstream of it knows ' +
      'the account yet.',
  },
  {
    table: 'api_keys',
    op: 'update',
    by: ['id'],
    reason:
      'Fire-and-forget last_used_at bump on the exact row the hash lookup ' +
      'above returned; the id never comes from the request.',
  },
  {
    table: 'whatsapp_config',
    op: 'select',
    by: ['phone_number_id'],
    reason:
      'Tenant resolver for inbound webhooks (the account is whatever owns ' +
      "Meta's phone_number_id) and, in /api/whatsapp/config POST, the " +
      "uniqueness guard that refuses to claim another account's number — " +
      'an account filter there would defeat the check.',
  },
  {
    table: 'contacts',
    op: 'update',
    by: ['id'],
    reason:
      'Reads as one route but covers ALL of them: waivers match on ' +
      'table + op + filtered columns, so this one blesses every write to a ' +
      "contact by bare row id — the webhook's profile-name refresh " +
      '(/api/whatsapp/webhook), the working-phone rewrite of both ' +
      'meta-send engines, and — since it already carries account_id and so ' +
      "doesn't need the waiver today — the PATCH of /api/v1/contacts/[id] " +
      'if that filter ever went away. Each of those updates a row read one ' +
      "query earlier with .eq('account_id', …), which is where the tenancy " +
      'is actually enforced; that previous read is what the audit still ' +
      'guards. Known limit, and the price of it is that a lost filter on ' +
      'a contacts UPDATE by id goes unnoticed. Adding the redundant ' +
      'account filter to those call sites would retire the waiver ' +
      '(implementation report, debt 2).',
  },
  {
    table: 'conversations',
    op: 'update',
    by: ['id'],
    reason:
      'Bumps a conversation the handler already loaded under its account.',
  },
  {
    table: 'rpc:bump_conversation_on_inbound',
    reason:
      'Takes the conversation id resolved under the account and touches the ' +
      'counters of that single row (migration 038).',
  },
  {
    table: 'broadcasts',
    op: 'update',
    by: ['id'],
    reason:
      'Progress and finalisation counters for the broadcast whose id came ' +
      'from the account-scoped create RPC or an account-scoped read (resume).',
  },
  {
    table: 'broadcast_recipients',
    op: 'update',
    by: ['id'],
    reason:
      'Per-recipient delivery result. The table has no account_id column and ' +
      'the row id comes from the delivery plan, built off an account-scoped ' +
      'broadcast_id.',
  },
  {
    table: 'flow_runs',
    op: 'update',
    by: ['id'],
    reason:
      "Advances or pauses the run loaded with .eq('account_id', …) (flows " +
      'engine, agent-stepped-in pause) or claimed by the cron sweep below.',
  },
  {
    table: 'flow_runs',
    op: 'select',
    by: ['status'],
    reason:
      'Cron sweep: timing out stale runs is a cross-account job by design ' +
      '(/api/flows/cron), and it writes back only to the runs it read.',
  },
  {
    table: 'automation_pending_executions',
    op: 'select',
    by: ['status'],
    reason:
      'Cron sweep across accounts, same shape as the flow_runs one above ' +
      '(/api/automations/cron).',
  },
  {
    table: 'automation_pending_executions',
    op: 'update',
    by: ['id'],
    reason: 'Claims / marks the queued row the sweep just read.',
  },
  {
    table: 'platform_admins',
    op: 'select',
    by: ['user_id'],
    reason:
      'The platform operator is not a tenant: `platform_admins` has no ' +
      'account_id and an account filter on it would be meaningless. The ' +
      "lookup is keyed by the CALLER'S OWN authenticated uid, which never " +
      'comes from the request body (src/lib/auth/platform-admins.ts), and ' +
      'the table is readable from the client only by platform admins ' +
      'themselves (migration 055).',
  },
  {
    table: 'impersonation_log',
    op: 'update',
    by: ['ended_at', 'expires_at'],
    reason:
      'The expiry sweep (sweepExpiredSupportSessions). Cross-account by ' +
      'design: it closes every support-session row whose deadline has ' +
      'passed, whoever opened it, and the bitácora belongs to the platform ' +
      'rather than to a tenant. It writes only `ended_at` / `ended_reason` ' +
      'on rows that were already past `expires_at`, reads nothing and ' +
      'moves no customer data. The OTHER update on this table — closing ' +
      'one named session — filters by `account_id` and is not waived.',
  },
  {
    table: 'impersonation_log',
    op: 'update',
    by: ['actor_user_id', 'action', 'ended_at'],
    reason:
      'supersedeOpenSupportSessions (s9.5): opening a support session ' +
      'closes every OTHER session the same operator still has open, in ' +
      'any browser, so there is never more than one (migration 072 ' +
      'enforces it with a UNIQUE partial index). Scoped by the actor — the ' +
      "caller's own authenticated uid, never the request body — and it " +
      'writes only `ended_at` / `ended_reason` on audit rows, moving no ' +
      'customer data.',
  },
  {
    table: 'rpc:platform_account_list',
    by: [],
    reason:
      'THE census. Listing every company of the service is the entire ' +
      'job of the platform panel (fase 4 §2), so there is no account to ' +
      'scope it by — an account filter here would make the feature ' +
      'impossible rather than safer. What bounds it instead: the ' +
      'function is granted to `service_role` and to NO client role ' +
      '(migration 058, asserted in verify-schema.sql), it is not ' +
      'SECURITY DEFINER so a mis-grant would still meet the RLS, and ' +
      'its only caller is GET /api/platform/accounts, which starts with ' +
      'requirePlatformAdmin(). A company owner gets 403 before it runs — ' +
      'and there is a test below that says so.',
  },
  {
    table: 'rpc:platform_metrics',
    by: [],
    reason:
      'The Resumen of the platform panel (s9.2): how many companies the ' +
      'service has, in which state, and what they pay. Cross-account by ' +
      'definition, like the census above, and bounded the same way: ' +
      'granted to `service_role` and to NO client role (migration 069, ' +
      'asserted in verify-schema.sql), not SECURITY DEFINER, and called ' +
      'only from GET /api/platform/metrics behind requirePlatformAdmin(). ' +
      'It returns counts and sums, never an account id or a name — the ' +
      'tests below check both halves.',
  },
  {
    table: 'billing_events',
    op: 'select',
    by: ['provider', 'event_type'],
    reason:
      'The gateway log has NO account_id column at all (migration 041 ' +
      'makes it the global record of what PayPal sent). The tenant ' +
      "filter is the list of THIS account's PayPal subscription ids, " +
      'collected one query earlier from `subscriptions` and ' +
      '`checkout_intents` — both scoped by account_id, both holding that ' +
      'id under a UNIQUE constraint, so an id in the list cannot belong ' +
      'to anyone else. Applied as a database filter (`.in(...)`), never ' +
      'as a scan filtered afterwards in our process, and skipped ' +
      'entirely when the list is empty.',
  },
  {
    table: 'plans',
    op: 'select',
    by: ['id'],
    reason:
      'The price list, not tenant data: `plans` has NO account_id column ' +
      '(migration 041 makes it a global catalogue keyed by a text id — ' +
      "'inicio' | 'pro' | 'negocio') and every account reads the same three " +
      'rows. There is no filter to add here; the tenancy of the billing ' +
      'layer lives one query earlier, in the `subscriptions` read that ' +
      "yields this plan id, and that one does carry .eq('account_id', …) — " +
      'audited, unwaived, on every route below. The only thing this read ' +
      'can leak is a public price. Waived by id so an unfiltered ' +
      '`select * from plans` on a covered route would still be reported.',
  },
];

// No waiver for `automations`: the two that used to live here rested on
// "user_id is narrower than the account", which is false — see the
// ex-member test below.

/** Extra waivers for the current test only; reset in `beforeEach`. */
let extraWaivers: ScopeWaiver[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  const violations = unscopedServiceRoleQueries(h.db.log, [
    ...GLOBAL_WAIVERS,
    ...extraWaivers,
  ]);
  expect(
    violations.map((v) => v.message),
    'service-role queries ran without an account scope; add the filter to ' +
      'the route, or a waiver with its reason if the query resolves the ' +
      'tenant'
  ).toEqual([]);
});

beforeEach(() => {
  h.db = seed();
  h.actor = { userId: USER_A, accountId: A };
  extraWaivers = [];
  h.invitedEmails = [];
  h.createdMembers = [];
  h.after = [];
  h.meta.sends = [];
  h.webhookEvents = [];
  h.platformSignatureOk = true;
  h.ingestedDocuments = [];
  h.validatedAiKeys = [];
  h.cookies = new Map();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fake.supabase.co');
  vi.stubEnv('AUTOMATION_CRON_SECRET', 'cron-secret');
  vi.stubEnv('META_APP_ID', 'app-1');
});

// ============================================================
// The mechanism itself — what makes a missing filter detectable.
// ============================================================

describe('fake database: leak detection mechanism', () => {
  it('an unscoped service-role query returns rows from both accounts, B first', async () => {
    extraWaivers.push({
      table: 'contacts',
      op: 'select',
      reason:
        'The unscoped query IS the subject of this test — it demonstrates ' +
        'what the audit catches everywhere else.',
    });
    const { data } = await h.db.admin
      .from('contacts')
      .select('*')
      .like('phone', '%1230000');
    expect((data as Row[]).map((r) => r.account_id)).toEqual([B, A]);
  });

  it('the same query scoped by account_id returns only that account', async () => {
    const { data } = await h.db.admin
      .from('contacts')
      .select('*')
      .eq('account_id', A)
      .like('phone', '%1230000');
    expect((data as Row[]).map((r) => r.id)).toEqual(['contact-a']);
  });

  it('the cookie-session client hides the other account even without a filter (RLS)', async () => {
    const { data } = await h.db.asUser(h.actor).from('messages').select('*');
    expect((data as Row[]).map((r) => r.id)).toEqual(['msg-a']);
    const insert = await h.db
      .asUser(h.actor)
      .from('quick_replies')
      .insert({ account_id: B, title: 'x', kind: 'text' });
    expect(insert.error?.code).toBe('42501');
  });
});

// ============================================================
// Public API — every /api/v1 route runs on the service role.
// ============================================================

describe('/api/v1 (service role via API key)', () => {
  it('GET /me resolves the key to its own account only', async () => {
    const res = await v1Me.GET(req('GET', '/api/v1/me', undefined, asKeyA));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.account.id).toBe(A);
    expectNoBIds(body);
  });

  it("GET /contacts lists A's contacts and never B's, even with a search that matches both", async () => {
    const res = await v1Contacts.GET(
      req('GET', '/api/v1/contacts?search=Customer', undefined, asKeyA)
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.map((c: Row) => c.id)).toEqual(['contact-a']);
    expectNoBIds(body);
  });

  it("POST /contacts with the phone both accounts know resolves A's contact, not B's", async () => {
    const before = h.db.snapshot(B);
    const res = await v1Contacts.POST(
      req(
        'POST',
        '/api/v1/contacts',
        { phone: SHARED_PHONE, name: 'Renamed' },
        asKeyA
      )
    );
    const body = await res.json();
    expect(res.status).toBe(200); // matched, not created
    expect(body.data.id).toBe('contact-a');
    expectBUnchanged(before);
  });

  it("GET/PATCH /contacts/{id} with B's id is a 404 and touches nothing", async () => {
    const before = h.db.snapshot(B);
    const got = await v1ContactById.GET(
      req('GET', '/api/v1/contacts/contact-b', undefined, asKeyA),
      params({ id: 'contact-b' })
    );
    expect(got.status).toBe(404);
    const patched = await v1ContactById.PATCH(
      req('PATCH', '/api/v1/contacts/contact-b', { name: 'pwned' }, asKeyA),
      params({ id: 'contact-b' })
    );
    expect(patched.status).toBe(404);
    expectBUnchanged(before);

    const own = await v1ContactById.GET(
      req('GET', '/api/v1/contacts/contact-a', undefined, asKeyA),
      params({ id: 'contact-a' })
    );
    expect(own.status).toBe(200);
  });

  it("GET /conversations lists only A's; B's id → 404 for the row and its messages", async () => {
    const list = await v1Conversations.GET(
      req('GET', '/api/v1/conversations', undefined, asKeyA)
    );
    const listBody = await list.json();
    expect(listBody.data.map((c: Row) => c.id)).toEqual(['conv-a']);
    expectNoBIds(listBody);

    const one = await v1ConversationById.GET(
      req('GET', '/api/v1/conversations/conv-b', undefined, asKeyA),
      params({ id: 'conv-b' })
    );
    expect(one.status).toBe(404);

    const msgs = await v1ConversationMessages.GET(
      req('GET', '/api/v1/conversations/conv-b/messages', undefined, asKeyA),
      params({ id: 'conv-b' })
    );
    expect(msgs.status).toBe(404);

    const ownMsgs = await v1ConversationMessages.GET(
      req('GET', '/api/v1/conversations/conv-a/messages', undefined, asKeyA),
      params({ id: 'conv-a' })
    );
    const ownBody = await ownMsgs.json();
    expect(ownBody.data.map((m: Row) => m.id)).toEqual(['msg-a']);
    expectNoBIds(ownBody);
  });

  it("POST /messages to the shared phone sends through A's number into A's conversation", async () => {
    const before = h.db.snapshot(B);
    const res = await v1Messages.POST(
      req(
        'POST',
        '/api/v1/messages',
        { to: SHARED_PHONE, type: 'text', text: 'hi' },
        asKeyA
      )
    );
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.data.contact_id).toBe('contact-a');
    expect(body.data.conversation_id).toBe('conv-a');
    expect(h.meta.sends.map((s) => s.args.phoneNumberId)).toEqual(['pn-a']);
    // The new message row hangs off A's conversation.
    const inserted = h.db
      .rows('messages')
      .find((m) => m.id === body.data.message_id);
    expect(inserted?.conversation_id).toBe('conv-a');
    // The "agent stepped in" flow pause ran on the service role — B's
    // active run must survive it.
    expect(h.db.rows('flow_runs').find((r) => r.id === 'run-b')?.status).toBe(
      'active'
    );
    expectBUnchanged(before);
  });

  it('la idempotencia de la fase 7 §1 no cruza cuentas: misma Idempotency-Key, dos mensajes', async () => {
    // Lo que de verdad afirma este test lo afirma la auditoría que corre
    // en cada `afterEach`: toda consulta que `withIdempotency` lanza por
    // el rol de servicio sobre `api_idempotency_keys` tiene que llevar su
    // `account_id`. Si alguien la quita, esto falla aunque las
    // aserciones de abajo sigan pasando.
    //
    // (La reproducción de respuestas la cubre
    // `src/lib/api/v1/idempotency.test.ts`, que emula el índice único;
    // esta base falsa no lo hace y aquí solo interesa el aislamiento.)
    const payload = { to: SHARED_PHONE, type: 'text', text: 'hola' };
    const header = { 'Idempotency-Key': 'la-misma-clave' };

    const asA = await v1Messages.POST(
      req('POST', '/api/v1/messages', payload, { ...asKeyA, ...header })
    );
    expect(asA.status).toBe(201);

    const asB = await v1Messages.POST(
      req('POST', '/api/v1/messages', payload, {
        authorization: `Bearer ${KEY_B}`,
        ...header,
      })
    );
    expect(asB.status).toBe(201);

    // Cada cuenta guarda su propia fila bajo su propia clave de API:
    // ninguna de las dos puede alcanzar la de la otra.
    const stored = h.db.rows('api_idempotency_keys');
    expect(stored.map((r) => r.account_id).sort()).toEqual([A, B].sort());
    expect(new Set(stored.map((r) => r.api_key_id)).size).toBe(2);

    // Y el mensaje de cada una cayó en su propia conversación.
    const bodyA = await asA.json();
    const bodyB = await asB.json();
    expect(bodyA.data.conversation_id).toBe('conv-a');
    expect(bodyB.data.conversation_id).toBe('conv-b');
    expect(bodyA.data.message_id).not.toBe(bodyB.data.message_id);
  });

  it('POST /messages con `to_user_id` escribe al contacto de A, no al de B (fase 6 §5)', async () => {
    const before = h.db.snapshot(B);
    const res = await v1Messages.POST(
      req(
        'POST',
        '/api/v1/messages',
        { to_user_id: SHARED_WA_USER_ID, type: 'text', text: 'hola' },
        asKeyA
      )
    );
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.data.contact_id).toBe('contact-a');
    expect(body.data.conversation_id).toBe('conv-a');
    expect(h.meta.sends.map((s) => s.args.phoneNumberId)).toEqual(['pn-a']);
    expectBUnchanged(before);
  });

  it("POST /messages refuses a media_url that names B's storage object", async () => {
    const before = h.db.snapshot(B);
    const res = await v1Messages.POST(
      req(
        'POST',
        '/api/v1/messages',
        {
          to: SHARED_PHONE,
          type: 'image',
          media_url:
            'https://fake.supabase.co/storage/v1/object/public/chat-media/account-acct-b/1-secret.png',
        },
        asKeyA
      )
    );
    expect(res.status).toBe(403);
    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);
  });

  it("POST /broadcasts creates under A, delivers through A's number; GET B's broadcast → 404", async () => {
    const before = h.db.snapshot(B);
    const res = await v1Broadcasts.POST(
      req(
        'POST',
        '/api/v1/broadcasts',
        {
          template_name: 'promo',
          recipients: [{ to: SHARED_PHONE, params: ['x'] }],
        },
        asKeyA
      )
    );
    const body = await res.json();
    expect(res.status).toBe(202);
    await drainAfter();

    const created = h.db
      .rows('broadcasts')
      .find((b) => b.id === body.data.broadcast_id);
    expect(created?.account_id).toBe(A);
    const recipients = h.db
      .rows('broadcast_recipients')
      .filter((r) => r.broadcast_id === body.data.broadcast_id);
    expect(recipients.map((r) => r.contact_id)).toEqual(['contact-a']);
    expect(h.meta.sends.map((s) => s.args.phoneNumberId)).toEqual(['pn-a']);
    // The template body persisted is A's template, not B's same-named one.
    expect(h.meta.sends[0].args.template).toMatchObject({ id: TPL_A });
    expectBUnchanged(before);

    const foreign = await v1BroadcastById.GET(
      req('GET', '/api/v1/broadcasts/bc-b', undefined, asKeyA),
      params({ id: 'bc-b' })
    );
    expect(foreign.status).toBe(404);
  });

  it("webhooks: list is A-only; B's id → 404 on GET/PATCH/DELETE; POST lands in A", async () => {
    const before = h.db.snapshot(B);
    const list = await v1Webhooks.GET(
      req('GET', '/api/v1/webhooks', undefined, asKeyA)
    );
    const listBody = await list.json();
    expect(listBody.data.map((w: Row) => w.id)).toEqual(['wh-a']);
    expectNoBIds(listBody);

    for (const [fn, request] of [
      [
        v1WebhookById.GET,
        req('GET', '/api/v1/webhooks/wh-b', undefined, asKeyA),
      ],
      [
        v1WebhookById.PATCH,
        req('PATCH', '/api/v1/webhooks/wh-b', { is_active: false }, asKeyA),
      ],
      [
        v1WebhookById.DELETE,
        req('DELETE', '/api/v1/webhooks/wh-b', undefined, asKeyA),
      ],
    ] as const) {
      const res = await fn(request, params({ id: 'wh-b' }));
      expect(res.status).toBe(404);
    }

    const created = await v1Webhooks.POST(
      req(
        'POST',
        '/api/v1/webhooks',
        { url: 'https://hooks.a.example/new', events: ['message.received'] },
        asKeyA
      )
    );
    const createdBody = await created.json();
    expect(created.status).toBe(201);
    expect(
      h.db.rows('webhook_endpoints').find((w) => w.id === createdBody.data.id)
        ?.account_id
    ).toBe(A);
    expectBUnchanged(before);
  });

  // ---- fase 7 §4: bitácora de entregas ----

  it('deliveries: solo las de A; el endpoint y la entrega de B → 404; el payload no sale', async () => {
    const before = h.db.snapshot(B);

    const list = await v1WebhookDeliveries.GET(
      req('GET', '/api/v1/webhooks/wh-a/deliveries', undefined, asKeyA),
      params({ id: 'wh-a' })
    );
    const listBody = await list.json();
    expect(list.status).toBe(200);
    expect(listBody.data.map((d: Row) => d.id)).toEqual(['whd-a']);
    // Ni el payload ni el account_id viajan en la vista pública.
    expect(listBody.data[0]).not.toHaveProperty('payload');
    expect(listBody.data[0]).not.toHaveProperty('account_id');
    expectNoBIds(listBody);

    // El endpoint de B no existe para A.
    const foreignList = await v1WebhookDeliveries.GET(
      req('GET', '/api/v1/webhooks/wh-b/deliveries', undefined, asKeyA),
      params({ id: 'wh-b' })
    );
    expect(foreignList.status).toBe(404);

    // Reintentar una entrega de B, nombrando su endpoint o el propio.
    for (const [endpointId, deliveryId] of [
      ['wh-b', 'whd-b'],
      ['wh-a', 'whd-b'],
    ]) {
      const res = await v1WebhookRetry.POST(
        req(
          'POST',
          `/api/v1/webhooks/${endpointId}/deliveries/${deliveryId}/retry`,
          undefined,
          asKeyA
        ),
        params({ id: endpointId, deliveryId })
      );
      expect(res.status).toBe(404);
    }

    // Probar y rotar el secreto del endpoint de B.
    const foreignTest = await v1WebhookTest.POST(
      req('POST', '/api/v1/webhooks/wh-b/test', undefined, asKeyA),
      params({ id: 'wh-b' })
    );
    expect(foreignTest.status).toBe(404);

    const foreignRotate = await v1WebhookRotate.POST(
      req('POST', '/api/v1/webhooks/wh-b/rotate-secret', undefined, asKeyA),
      params({ id: 'wh-b' })
    );
    expect(foreignRotate.status).toBe(404);

    expectBUnchanged(before);
  });

  // ---- fase 7 §5: exportaciones ----

  it('export síncrono: la conversación de B → 404; la propia baja con sus mensajes', async () => {
    const before = h.db.snapshot(B);

    const foreign = await v1ConversationExport.GET(
      req('GET', '/api/v1/conversations/conv-b/export', undefined, asKeyA),
      params({ id: 'conv-b' })
    );
    expect(foreign.status).toBe(404);
    expectNoBIds(await foreign.json());

    const own = await v1ConversationExport.GET(
      req(
        'GET',
        '/api/v1/conversations/conv-a/export?format=csv',
        undefined,
        asKeyA
      ),
      params({ id: 'conv-a' })
    );
    expect(own.status).toBe(200);
    const csv = await own.text();
    expect(csv).toContain('msg-a');
    // El archivo es la respuesta: aquí el aislamiento se mira sobre el
    // texto, no sobre un JSON.
    for (const id of idsOfB()) expect(csv).not.toContain(id);

    expectBUnchanged(before);
  });

  it('encargos: la lista es de A, el de B → 404 y el archivo se construye solo con datos de A', async () => {
    const before = h.db.snapshot(B);

    const list = await v1Exports.GET(
      req('GET', '/api/v1/exports', undefined, asKeyA)
    );
    const listBody = await list.json();
    expect(listBody.data.map((e: Row) => e.id)).toEqual(['exp-a']);
    // Ni la ruta del objeto en el bucket sale en la lista.
    expect(listBody.data[0]).not.toHaveProperty('file_path');
    expectNoBIds(listBody);

    const foreign = await v1ExportById.GET(
      req('GET', '/api/v1/exports/exp-b', undefined, asKeyA),
      params({ id: 'exp-b' })
    );
    expect(foreign.status).toBe(404);
    // Y nadie firmó nada del bucket de B por el camino.
    const foreignBody = await foreign.json();
    expect(JSON.stringify(foreignBody)).not.toContain('exp-b');
    expectNoBIds(foreignBody);

    const own = await v1ExportById.GET(
      req('GET', '/api/v1/exports/exp-a', undefined, asKeyA),
      params({ id: 'exp-a' })
    );
    const ownBody = await own.json();
    expect(own.status).toBe(200);
    expect(ownBody.data.download_url).toContain('/sign/exports/');
    expect(ownBody.data.download_url).not.toContain(B);

    // Un encargo nuevo: el 202 va primero y el archivo se construye en
    // `after()`. Lo que acabe en el bucket no puede tener nada de B.
    const created = await v1Exports.POST(
      req('POST', '/api/v1/exports', { format: 'json' }, asKeyA)
    );
    expect(created.status).toBe(202);
    const createdBody = await created.json();
    await drainAfter();

    const row = h.db
      .rows('export_jobs')
      .find((e) => e.id === createdBody.data.id);
    expect(row?.account_id).toBe(A);
    expect(row?.status).toBe('done');
    expect(String(row?.file_path).startsWith(`${A}/`)).toBe(true);

    expectBUnchanged(before);
  });

  it('el filtro de un encargo no puede ampliar el alcance a otra cuenta', async () => {
    const before = h.db.snapshot(B);

    const created = await v1Exports.POST(
      req(
        'POST',
        '/api/v1/exports',
        // `account_id` no es un filtro reconocido y `contact_id` apunta
        // al contacto de B: ni uno ni otro pueden sacar nada de B.
        { format: 'json', filters: { account_id: B, contact_id: 'contact-b' } },
        asKeyA
      )
    );
    expect(created.status).toBe(202);
    const createdBody = await created.json();
    expect(createdBody.data.filters).toEqual({ contact_id: 'contact-b' });

    await drainAfter();

    const row = h.db
      .rows('export_jobs')
      .find((e) => e.id === createdBody.data.id);
    expect(row?.status).toBe('done');
    // Cero conversaciones: el contacto de B no existe dentro de A.
    expect(row?.row_count).toBe(0);
    expectBUnchanged(before);
  });
});

// ============================================================
// Dashboard send paths.
// ============================================================

describe('/api/whatsapp/send and /broadcast', () => {
  it("send: B's conversation_id → 404; A's sends through A's number and only pauses A's runs", async () => {
    const before = h.db.snapshot(B);
    const foreign = await waSend.POST(
      req('POST', '/api/whatsapp/send', {
        conversation_id: 'conv-b',
        message_type: 'text',
        content_text: 'hi',
      })
    );
    expect(foreign.status).toBe(404);
    expect(h.meta.sends).toEqual([]);

    const own = await waSend.POST(
      req('POST', '/api/whatsapp/send', {
        conversation_id: 'conv-a',
        message_type: 'text',
        content_text: 'hi',
      })
    );
    expect(own.status).toBe(200);
    expect(h.meta.sends.map((s) => s.args.phoneNumberId)).toEqual(['pn-a']);
    expect(h.db.rows('flow_runs').find((r) => r.id === 'run-a')?.status).toBe(
      'paused_by_agent'
    );
    expect(h.db.rows('flow_runs').find((r) => r.id === 'run-b')?.status).toBe(
      'active'
    );
    expectBUnchanged(before);
  });

  it("send by contact_id: B's contact → 404, nothing created", async () => {
    const before = h.db.snapshot(B);
    const res = await waSend.POST(
      req('POST', '/api/whatsapp/send', {
        contact_id: 'contact-b',
        message_type: 'text',
        content_text: 'hi',
      })
    );
    expect(res.status).toBe(404);
    expectBUnchanged(before);
  });

  it("broadcast: uses A's config and A's template row", async () => {
    const before = h.db.snapshot(B);
    const res = await waBroadcast.POST(
      req('POST', '/api/whatsapp/broadcast', {
        template_name: 'promo',
        recipients: [{ phone: SHARED_PHONE, params: ['x'] }],
      })
    );
    expect(res.status).toBe(200);
    expect(h.meta.sends.map((s) => s.args.phoneNumberId)).toEqual(['pn-a']);
    expect(h.meta.sends[0].args.template).toMatchObject({ id: TPL_A });
    expectBUnchanged(before);
  });

  it("broadcast resume: B's broadcast cannot be claimed or delivered by A", async () => {
    const before = h.db.snapshot(B);
    const res = await waBroadcastResume.POST(
      req('POST', '/api/whatsapp/broadcast/bc-b/resume', { scope: 'failed' }),
      params({ id: 'bc-b' })
    );
    expect([404, 409]).toContain(res.status);
    await drainAfter();
    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);
  });

  it("broadcast resume: A's failed recipients go out through A's number only", async () => {
    const before = h.db.snapshot(B);
    const res = await waBroadcastResume.POST(
      req('POST', '/api/whatsapp/broadcast/bc-a/resume', { scope: 'failed' }),
      params({ id: 'bc-a' })
    );
    expect(res.status).toBe(202);
    await drainAfter();
    expect(h.meta.sends.map((s) => s.args.phoneNumberId)).toEqual(['pn-a']);
    expect(
      h.db.rows('broadcast_recipients').find((r) => r.id === 'rcpt-a')?.status
    ).toBe('sent');
    expectBUnchanged(before);
  });
});

// ============================================================
// Inbound webhook — the account is resolved from phone_number_id.
// ============================================================

describe('/api/whatsapp/webhook (service role, tenant from phone_number_id)', () => {
  it("an inbound on A's number lands in A's conversation and matches A's contact, not B's same-numbered one", async () => {
    const before = h.db.snapshot(B);
    const res = await waWebhook.POST(
      req(
        'POST',
        '/api/whatsapp/webhook',
        inboundWebhookBody('pn-a', 'just a note'),
        {
          'x-hub-signature-256': 'sha256=stub',
        }
      )
    );
    expect(res.status).toBe(200);
    await drainAfter();

    const newMessages = h.db
      .rows('messages')
      .filter((m) => m.id !== 'msg-a' && m.id !== 'msg-b');
    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].conversation_id).toBe('conv-a');
    // Fan-out (automations, flows, public webhooks) all ran for A.
    expect(h.webhookEvents.every((e) => e.accountId === A)).toBe(true);
    expect(h.db.rows('automation_logs').every((l) => l.account_id === A)).toBe(
      true
    );
    expect(
      h.db.rows('flow_run_events').every((e) => e.flow_run_id !== 'run-b')
    ).toBe(true);
    expectBUnchanged(before);
  });

  it("an inbound on B's number is B's business: nothing of A moves", async () => {
    const before = h.db.snapshot(A);
    await waWebhook.POST(
      req('POST', '/api/whatsapp/webhook', inboundWebhookBody('pn-b'), {
        'x-hub-signature-256': 'sha256=stub',
      })
    );
    await drainAfter();
    expect(h.db.snapshot(A)).toEqual(before);
    const newMessages = h.db
      .rows('messages')
      .filter((m) => m.id !== 'msg-a' && m.id !== 'msg-b');
    expect(newMessages.map((m) => m.conversation_id)).toEqual(['conv-b']);
  });

  it('un entrante por BSUID en el número de A casa con el contacto de A, no con el de B (mismo wa_user_id)', async () => {
    const before = h.db.snapshot(B);
    const res = await waWebhook.POST(
      req('POST', '/api/whatsapp/webhook', inboundBsuidWebhookBody('pn-a'), {
        'x-hub-signature-256': 'sha256=stub',
      })
    );
    expect(res.status).toBe(200);
    await drainAfter();

    // Ni un contacto nuevo: el de A ya tenía ese BSUID.
    expect(h.db.rows('contacts')).toHaveLength(2);
    const newMessages = h.db
      .rows('messages')
      .filter((m) => m.id !== 'msg-a' && m.id !== 'msg-b');
    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].conversation_id).toBe('conv-a');
    expectBUnchanged(before);
  });

  it('un estado de entrega del wamid compartido solo mueve la fila de A', async () => {
    // Las dos cuentas tienen una fila de difusión con el MISMO wamid:
    // Meta no garantiza que sea único entre números (migración 009).
    for (const row of h.db.rows('broadcast_recipients')) {
      row.whatsapp_message_id = 'wamid.SHARED';
      row.status = 'sent';
    }
    const before = h.db.snapshot(B);

    await waWebhook.POST(
      req(
        'POST',
        '/api/whatsapp/webhook',
        {
          entry: [
            {
              id: 'waba',
              changes: [
                {
                  field: 'messages',
                  value: {
                    messaging_product: 'whatsapp',
                    metadata: {
                      display_phone_number: '1',
                      phone_number_id: 'pn-a',
                    },
                    statuses: [
                      {
                        id: 'wamid.SHARED',
                        status: 'delivered',
                        timestamp: '1700000000',
                        recipient_user_id: SHARED_WA_USER_ID,
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
        { 'x-hub-signature-256': 'sha256=stub' }
      )
    );
    await drainAfter();

    expect(
      h.db.rows('broadcast_recipients').find((r) => r.id === 'rcpt-a')?.status
    ).toBe('delivered');
    expectBUnchanged(before);
  });

  it('s10.1: el cobro de Meta de un wamid compartido se registra solo con las filas de la cuenta del número', async () => {
    // Mismo wamid en un mensaje y en un destinatario de difusión de CADA
    // cuenta. El estado llega por el número de A: el cobro sale con la
    // cuenta, el número y las referencias de A, y nada de B.
    for (const row of h.db.rows('broadcast_recipients')) {
      row.whatsapp_message_id = 'wamid.CHARGED';
      row.status = 'sent';
    }
    for (const row of h.db.rows('messages')) {
      if (row.id === 'msg-a' || row.id === 'msg-b') {
        row.message_id = 'wamid.CHARGED';
      }
    }
    const before = h.db.snapshot(B);

    await waWebhook.POST(
      req(
        'POST',
        '/api/whatsapp/webhook',
        {
          entry: [
            {
              id: 'waba',
              changes: [
                {
                  field: 'messages',
                  value: {
                    messaging_product: 'whatsapp',
                    metadata: {
                      display_phone_number: '1',
                      phone_number_id: 'pn-a',
                    },
                    statuses: [
                      {
                        id: 'wamid.CHARGED',
                        status: 'delivered',
                        timestamp: '1700000000',
                        recipient_user_id: SHARED_WA_USER_ID,
                        pricing: {
                          billable: true,
                          pricing_model: 'PMP',
                          category: 'marketing',
                          type: 'regular',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
        { 'x-hub-signature-256': 'sha256=stub' }
      )
    );
    await drainAfter();

    const charges = h.db.log.filter(
      (l) => l.table === 'rpc:record_message_charge'
    );
    expect(charges).toHaveLength(1);
    expect(charges[0].args).toMatchObject({
      p_account_id: A,
      p_whatsapp_config_id: 'cfg-a',
      p_message_id: 'msg-a',
      p_broadcast_recipient_id: 'rcpt-a',
      p_pricing_category: 'marketing',
    });
    expect(JSON.stringify(charges[0].args)).not.toMatch(
      /-b"|"cfg-b|"rcpt-b|"msg-b/
    );
    expectBUnchanged(before);
  });

  it('p11.6: un entrante con referral de anuncio por el número de A guarda el punto de entrada en A y no toca la conversación de B (mismo teléfono)', async () => {
    const before = h.db.snapshot(B);
    const ts = Math.floor(Date.now() / 1000) - 60;
    const body = inboundWebhookBody('pn-a', 'vengo del anuncio');
    const msg = body.entry[0].changes[0].value.messages[0] as Record<
      string,
      unknown
    >;
    msg.timestamp = String(ts);
    msg.referral = {
      source_type: 'ad',
      source_id: '123',
      headline: 'Promo',
      ctwa_clid: 'x',
    };

    const res = await waWebhook.POST(
      req('POST', '/api/whatsapp/webhook', body, {
        'x-hub-signature-256': 'sha256=stub',
      })
    );
    expect(res.status).toBe(200);
    await drainAfter();

    const convA = h.db.rows('conversations').find((c) => c.id === 'conv-a');
    expect(convA?.entry_point_source).toBe('ctwa_ad');
    expect(convA?.entry_point_at).toBe(new Date(ts * 1000).toISOString());
    expect(convA?.free_window_until).toBe(
      new Date(ts * 1000 + 72 * 3600 * 1000).toISOString()
    );
    const convB = h.db.rows('conversations').find((c) => c.id === 'conv-b');
    expect(convB?.entry_point_source ?? null).toBeNull();
    expect(convB?.free_window_until ?? null).toBeNull();
    // El UPDATE nuevo lleva el filtro de cuenta (lo exige además el
    // audit de unscopedServiceRoleQueries del afterEach).
    const epUpdates = h.db.log.filter(
      (l) =>
        l.table === 'conversations' &&
        l.op === 'update' &&
        JSON.stringify(l).includes('entry_point_source')
    );
    expect(epUpdates).toHaveLength(1);
    expect(epUpdates[0].filters).toContainEqual({
      column: 'account_id',
      op: 'eq',
      value: A,
    });
    expect(epUpdates[0].filters).toContainEqual({
      column: 'id',
      op: 'eq',
      value: 'conv-a',
    });
    expectBUnchanged(before);
  });

  it('an inbound for an unknown number is dropped without touching either account', async () => {
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    await waWebhook.POST(
      req('POST', '/api/whatsapp/webhook', inboundWebhookBody('pn-nobody'), {
        'x-hub-signature-256': 'sha256=stub',
      })
    );
    await drainAfter();
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expect(h.db.snapshot(B)).toEqual(beforeB);
  });
});

// ============================================================
// #1651 — coexistence: echoes, history, address book, cron drain and
// PARTNER_REMOVED. Same phone, same wamid and same WABA in both
// accounts; everything arrives on A's number and B must not move.
// ============================================================

describe('/api/whatsapp/webhook coexistence (#1651, R18/R20/R25/R44)', () => {
  const COEX_WAIVERS: ScopeWaiver[] = [
    {
      table: 'whatsapp_coexistence_batches',
      op: 'select',
      by: ['id'],
      reason:
        'The webhook drains the batch ids its own inserts returned in the ' +
        'same after(); those inserts carried the account of the config the ' +
        'phone_number_id resolved to. The read only yields id/account_id/' +
        'attempts, and every write after it filters by that account_id.',
    },
    {
      table: 'whatsapp_coexistence_batches',
      op: 'select',
      by: ['status'],
      reason:
        'Cron sweep across accounts (/api/whatsapp/coexistence/cron), like ' +
        'the automations and flows sweeps: it reads id/account_id/attempts ' +
        'and each claim and write is scoped by the batch account_id.',
    },
    {
      table: 'whatsapp_config',
      op: 'select',
      by: ['waba_id'],
      reason:
        'Account-level events (PARTNER_REMOVED) name the WABA, never an ' +
        'account: this lookup resolves which rows the signer of the delivery ' +
        'owns (its own app secret, or no secret for the platform), same as ' +
        'loadWabaSecrets. The UPDATE that follows filters by id + account_id.',
    },
  ];
  beforeEach(() => {
    extraWaivers = [...COEX_WAIVERS];
  });

  const PHONE_DIGITS = SHARED_PHONE.replace(/\D/g, '');
  const coexBody = (field: string, value: Record<string, unknown>) => ({
    entry: [
      {
        id: 'waba-a',
        changes: [
          {
            field,
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '18290000000',
                phone_number_id: 'pn-a',
              },
              ...value,
            },
          },
        ],
      },
    ],
  });
  async function post(body: unknown, headers: Record<string, string> = {}) {
    const res = await waWebhook.POST(
      req('POST', '/api/whatsapp/webhook', body, {
        'x-hub-signature-256': 'sha256=stub',
        ...headers,
      })
    );
    await drainAfter();
    return res;
  }
  const newMessagesOfA = () =>
    h.db.rows('messages').filter((m) => m.conversation_id === 'conv-a');

  it('echoes (message, revoke and edit of a wamid that exists in B) land only in A', async () => {
    for (const row of h.db.rows('messages')) row.message_id = 'wamid.SHARED';
    const before = h.db.snapshot(B);
    await post(
      coexBody('smb_message_echoes', {
        message_echoes: [
          {
            from: '18290000000',
            to: PHONE_DIGITS,
            id: 'wamid.ECHO-A',
            timestamp: '1762100000',
            type: 'text',
            text: { body: 'eco' },
          },
          {
            to: PHONE_DIGITS,
            id: 'wamid.EDIT',
            type: 'edit',
            edit: {
              original_message_id: 'wamid.SHARED',
              message: { type: 'text', text: { body: 'editado' } },
            },
          },
          {
            to: PHONE_DIGITS,
            id: 'wamid.REV',
            type: 'revoke',
            revoke: { original_message_id: 'wamid.in-b' },
          },
        ],
      })
    );
    expect(h.db.rows('contacts')).toHaveLength(2);
    expect(h.db.rows('conversations')).toHaveLength(2);
    const a = newMessagesOfA();
    expect(a.map((m) => m.message_id).sort()).toEqual([
      'wamid.ECHO-A',
      'wamid.SHARED',
    ]);
    expect(a.find((m) => m.message_id === 'wamid.SHARED')?.content_text).toBe(
      'editado'
    );
    expect(h.webhookEvents).toEqual([]);
    expectBUnchanged(before);
  });

  it('history with the same phone and a wamid of B is queued and drained into A only', async () => {
    const before = h.db.snapshot(B);
    await post(
      coexBody('history', {
        history: [
          {
            metadata: { phase: 0, chunk_order: 1, progress: 100 },
            threads: [
              {
                id: PHONE_DIGITS,
                messages: [
                  {
                    from: PHONE_DIGITS,
                    id: 'wamid.in-b',
                    timestamp: '1760000000',
                    type: 'text',
                    text: { body: 'viejo' },
                  },
                  {
                    from: '18290000000',
                    to: PHONE_DIGITS,
                    id: 'wamid.H2',
                    timestamp: '1760000100',
                    type: 'text',
                    text: { body: 'resp' },
                  },
                ],
              },
            ],
          },
        ],
      })
    );
    const batches = h.db.rows('whatsapp_coexistence_batches');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      account_id: A,
      whatsapp_config_id: 'cfg-a',
      status: 'done',
    });
    expect(
      newMessagesOfA()
        .map((m) => m.message_id)
        .sort()
    ).toEqual(['wamid.H2', 'wamid.in-a', 'wamid.in-b']);
    expect(h.db.rows('contacts')).toHaveLength(2);
    expectBUnchanged(before);
  });

  it("the address book renames A's contact with B's phone, never B's", async () => {
    const before = h.db.snapshot(B);
    await post(
      coexBody('smb_app_state_sync', {
        state_sync: [
          {
            type: 'contact',
            action: 'add',
            contact: { full_name: 'Libreta A', phone_number: PHONE_DIGITS },
          },
          {
            type: 'contact',
            action: 'remove',
            contact: { phone_number: PHONE_DIGITS },
          },
        ],
      })
    );
    expect(h.db.rows('contacts')).toHaveLength(2);
    expect(h.db.rows('contacts').find((c) => c.id === 'contact-a')?.name).toBe(
      'Libreta A'
    );
    expectBUnchanged(before);
  });

  it("the cron draining A's batch does not touch B", async () => {
    h.db.rows('whatsapp_coexistence_batches').push({
      id: 'batch-a',
      account_id: A,
      whatsapp_config_id: 'cfg-a',
      field: 'smb_app_state_sync',
      payload: {
        state_sync: [
          {
            type: 'contact',
            action: 'add',
            contact: { full_name: 'Cron A', phone_number: PHONE_DIGITS },
          },
          {
            type: 'contact',
            action: 'add',
            contact: { full_name: 'Nuevo', phone_number: '18095550000' },
          },
        ],
      },
      item_count: 2,
      cursor: 0,
      status: 'pending',
      attempts: 0,
      locked_until: null,
      created_at: PAST,
    });
    const before = h.db.snapshot(B);
    const res = await waCoexistenceCron.GET(
      req('GET', '/api/whatsapp/coexistence/cron', undefined, {
        'x-cron-secret': 'cron-secret',
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ processed: 1, completed: 1 });
    expect(h.db.rows('contacts').find((c) => c.id === 'contact-a')?.name).toBe(
      'Cron A'
    );
    const created = h.db
      .rows('contacts')
      .filter((c) => c.phone === '18095550000');
    expect(created.map((c) => c.account_id)).toEqual([A]);
    expectBUnchanged(before);
  });

  it("PARTNER_REMOVED signed with A's app secret disconnects only A's row and resets its coexistence columns", async () => {
    const smb = {
      coexistence_onboarded_at: PAST,
      smb_state_sync_requested_at: PAST,
      smb_state_sync_request_id: 'req-s',
      smb_history_sync_requested_at: PAST,
      smb_history_sync_request_id: 'req-h',
      smb_sync_error: null,
    };
    for (const cfg of h.db.rows('whatsapp_config')) {
      Object.assign(cfg, smb, {
        waba_id: 'waba-shared',
        app_secret: encrypt(cfg.account_id === A ? 'secret-a' : 'secret-b'),
      });
    }
    const before = h.db.snapshot(B);
    const body = {
      entry: [
        {
          id: 'waba-shared',
          changes: [
            {
              field: 'account_update',
              value: {
                event: 'PARTNER_REMOVED',
                waba_id: 'waba-shared',
                reason: 'PRIMARY_INACTIVITY',
                initiated_by: 'SYSTEM',
              },
            },
          ],
        },
      ],
    };
    const raw = JSON.stringify(body);
    const signature =
      'sha256=' +
      (await import('node:crypto'))
        .createHmac('sha256', 'secret-a')
        .update(raw)
        .digest('hex');
    h.platformSignatureOk = false;
    const res = await post(body, { 'x-hub-signature-256': signature });
    expect(res.status).toBe(200);
    const cfgA = h.db.rows('whatsapp_config').find((c) => c.id === 'cfg-a')!;
    expect(cfgA.status).toBe('disconnected');
    for (const col of Object.keys(smb)) expect(cfgA[col]).toBeNull();
    const cfgB = h.db.rows('whatsapp_config').find((c) => c.id === 'cfg-b')!;
    expect(cfgB.status).toBe('connected');
    expect(cfgB.coexistence_onboarded_at).toBe(PAST);
    expect(cfgB.smb_state_sync_request_id).toBe('req-s');
    expect(cfgB.smb_history_sync_request_id).toBe('req-h');
    expectBUnchanged(before);
  });
});

// ============================================================
// Scheduled tasks — no actor; each row must be processed under its own
// account.
// ============================================================

describe('scheduled tasks (service role, no actor)', () => {
  it('automations cron: each pending execution runs against its own automation and logs under its own account', async () => {
    const res = await automationsCron.GET(
      req('GET', '/api/automations/cron', undefined, {
        'x-cron-secret': 'cron-secret',
      })
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.processed).toBe(2);
    // Both rows were processed, and the pass never crossed streams: every
    // log row's account is the account of the automation it ran.
    for (const log of h.db.rows('automation_logs')) {
      const automation = h.db
        .rows('automations')
        .find((a) => a.id === log.automation_id);
      expect(log.account_id).toBe(automation?.account_id);
    }
    expect(
      h.db
        .rows('automation_pending_executions')
        .map((p) => p.status)
        .sort()
    ).toEqual(['done', 'done']);
  });

  it("flows cron: sweeps stale runs of every account but writes only to each run's own rows", async () => {
    const res = await flowsCron.GET(
      req('GET', '/api/flows/cron', undefined, {
        'x-cron-secret': 'cron-secret',
      })
    );
    const body = await res.json();
    expect(body.swept).toBe(2);
    const events = h.db.rows('flow_run_events');
    expect(events.map((e) => e.flow_run_id).sort()).toEqual(['run-a', 'run-b']);
    for (const run of h.db.rows('flow_runs')) {
      expect(run.status).toBe('timed_out');
    }
    // Nothing but flow_runs / flow_run_events changed.
    const touched = new Set(
      h.db.log.filter((l) => l.op !== 'select').map((l) => l.table)
    );
    expect([...touched].sort()).toEqual(['flow_run_events', 'flow_runs']);
  });

  it('both crons refuse without the shared secret', async () => {
    const a = await automationsCron.GET(req('GET', '/api/automations/cron'));
    const f = await flowsCron.GET(req('GET', '/api/flows/cron'));
    expect(a.status).toBe(401);
    expect(f.status).toBe(401);
    expect(h.db.log).toEqual([]);
  });
});

// ============================================================
// AI routes.
// ============================================================

describe('/api/ai', () => {
  it("draft: B's conversation → 404; A's conversation logs usage under A via the service role", async () => {
    const before = h.db.snapshot(B);
    const foreign = await aiDraft.POST(
      req('POST', '/api/ai/draft', { conversation_id: 'conv-b' })
    );
    expect(foreign.status).toBe(404);

    const own = await aiDraft.POST(
      req('POST', '/api/ai/draft', { conversation_id: 'conv-a' })
    );
    expect(own.status).toBe(200);
    // logAiUsage is fire-and-forget; let the microtask settle.
    await new Promise((r) => setTimeout(r, 0));
    const newUsage = h.db
      .rows('ai_usage_log')
      .filter((u) => !String(u.id).startsWith('usage-'));
    expect(newUsage).toHaveLength(1);
    expect(newUsage[0]).toMatchObject({
      account_id: A,
      conversation_id: 'conv-a',
      model: 'gpt-a',
    });
    expectBUnchanged(before);
  });

  it("config GET returns A's config, never B's model", async () => {
    const res = await aiConfig.GET();
    const body = await res.json();
    expect(body.model).toBe('gpt-a');
    expectNoBIds(body);
  });

  it("config POST/DELETE affect only A's configuration", async () => {
    const before = h.db.snapshot(B);
    const saved = await aiConfig.POST(
      req('POST', '/api/ai/config', {
        provider: 'openai',
        model: 'gpt-a',
        is_active: true,
        auto_reply_enabled: false,
        auto_reply_max_per_conversation: 3,
      })
    );
    expect(saved.status).toBe(200);
    expect(h.validatedAiKeys).toEqual([]); // unchanged credentials skip provider I/O
    expect(
      h.db.rows('ai_configs').find((c) => c.id === 'ai-a')?.is_active
    ).toBe(true);

    const removed = await aiConfig.DELETE();
    expect(removed.status).toBe(200);
    expect(
      h.db.rows('ai_configs').find((c) => c.id === 'ai-a')
    ).toBeUndefined();
    expectBUnchanged(before);
  });

  it("usage GET aggregates A's rows only", async () => {
    const res = await aiUsage.GET(req('GET', '/api/ai/usage?days=30'));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(stringsIn(body)).not.toContain('gpt-b');
    expectNoBIds(body);
  });

  it("autoreply toggle on B's conversation → 404 and B untouched", async () => {
    const before = h.db.snapshot(B);
    const res = await aiAutoreply.POST(
      req('POST', '/api/ai/autoreply/conv-b', { paused: true }),
      params({ conversationId: 'conv-b' })
    );
    expect(res.status).toBe(404);
    expectBUnchanged(before);
  });

  it("knowledge GET lists A's documents only", async () => {
    const res = await aiKnowledge.GET();
    const body = await res.json();
    expect(body.documents.map((d: Row) => d.id)).toEqual(['kb-a']);
    expectNoBIds(body);
  });

  it("knowledge POST creates for A, while B's document cannot be read, changed, or deleted", async () => {
    const before = h.db.snapshot(B);
    const created = await aiKnowledge.POST(
      req('POST', '/api/ai/knowledge', {
        title: 'A only',
        content: 'private A content',
      })
    );
    const createdBody = await created.json();
    expect(created.status).toBe(200);
    expect(
      h.db.rows('ai_knowledge_documents').find((d) => d.id === createdBody.id)
        ?.account_id
    ).toBe(A);

    const foreignGet = await aiKnowledgeById.GET(
      req('GET', '/api/ai/knowledge/kb-b'),
      params({ id: 'kb-b' })
    );
    const foreignPatch = await aiKnowledgeById.PATCH(
      req('PATCH', '/api/ai/knowledge/kb-b', { title: 'pwned' }),
      params({ id: 'kb-b' })
    );
    const foreignDelete = await aiKnowledgeById.DELETE(
      req('DELETE', '/api/ai/knowledge/kb-b'),
      params({ id: 'kb-b' })
    );
    expect(foreignGet.status).toBe(404);
    expect(foreignPatch.status).toBe(404);
    expect(foreignDelete.status).toBe(200); // idempotent delete, but no foreign row is matched
    expectBUnchanged(before);
  });

  it("knowledge reindex loads and processes A's documents only", async () => {
    const before = h.db.snapshot(B);
    const res = await aiKnowledgeReindex.POST();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ success: true, reindexed: 1 });
    expect(h.ingestedDocuments).toEqual(['kb-a']);
    expectBUnchanged(before);
  });

  it("playground uses A's configuration and knowledge, never B's", async () => {
    const res = await aiPlayground.POST(
      req('POST', '/api/ai/playground', {
        messages: [{ role: 'user', content: 'hello' }],
      })
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ reply: 'AI says hi', handoff: false });
    expectNoBIds(body);
  });

  it("test key falls back to A's stored key, not B's", async () => {
    const res = await aiTest.POST(
      req('POST', '/api/ai/test', { provider: 'openai', model: 'gpt-a' })
    );
    expect(res.status).toBe(200);
    expect(h.validatedAiKeys).toEqual(['sk-a']);
  });
});

// ============================================================
// Builder routes that write through the service role.
// ============================================================

describe('/api/automations (service-role writes)', () => {
  it('POST creates under A', async () => {
    const res = await automations.POST(
      req('POST', '/api/automations', {
        name: 'x',
        trigger_type: 'keyword_match',
      })
    );
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.automation.account_id).toBe(A);
  });

  it("GET/PATCH/DELETE/duplicate on B's automation → 404, B unchanged", async () => {
    const before = h.db.snapshot(B);
    const got = await automationById.GET(
      req('GET', '/api/automations/auto-b'),
      params({ id: 'auto-b' })
    );
    expect(got.status).toBe(404);
    const patched = await automationById.PATCH(
      req('PATCH', '/api/automations/auto-b', { name: 'pwned' }),
      params({ id: 'auto-b' })
    );
    expect(patched.status).toBe(404);
    const deleted = await automationById.DELETE(
      req('DELETE', '/api/automations/auto-b'),
      params({ id: 'auto-b' })
    );
    expect(deleted.status).toBe(404);
    expect(
      h.db.rows('automations').find((a) => a.id === 'auto-b')
    ).toBeDefined();
    const dup = await automationDuplicate.POST(
      req('POST', '/api/automations/auto-b/duplicate'),
      params({ id: 'auto-b' })
    );
    expect(dup.status).toBe(404);
    expectBUnchanged(before);
  });

  // The PATCH above 404s at the ownership guard, so it never reaches
  // the service-role UPDATE underneath. This one does: it patches A's
  // own automation, the write executes, and the audit in `afterEach`
  // requires it to carry `account_id` — the same treatment flows got.
  // `is_active: false` keeps the activation validator out of the way so
  // the request gets all the way to the UPDATE.

  it("PATCH edits A's own automation and leaves B's alone", async () => {
    const before = h.db.snapshot(B);
    const res = await automationById.PATCH(
      req('PATCH', '/api/automations/auto-a', {
        name: 'renamed by A',
        is_active: false,
      }),
      params({ id: 'auto-a' })
    );
    expect(res.status).toBe(200);
    expect(
      h.db.rows('automations').find((a) => a.id === 'auto-a')
    ).toMatchObject({ name: 'renamed by A', is_active: false, account_id: A });
    expect(
      h.db.rows('automations').find((a) => a.id === 'auto-b')
    ).toMatchObject({ name: 'auto b', is_active: true });
    expectBUnchanged(before);
  });

  // Positive paths for the other two service-role writes of this route.
  // Without them the DELETE and the duplicate INSERT never execute, and
  // the filters they carry are asserted by nobody: the 404 tests above
  // stop at the ownership gate.

  it("DELETE removes A's own automation and leaves B's alone", async () => {
    const before = h.db.snapshot(B);
    const res = await automationById.DELETE(
      req('DELETE', '/api/automations/auto-a'),
      params({ id: 'auto-a' })
    );
    expect(res.status).toBe(200);
    expect(h.db.rows('automations').map((a) => a.id)).toEqual(['auto-b']);
    expectBUnchanged(before);
  });

  it("duplicate clones A's automation into A", async () => {
    const before = h.db.snapshot(B);
    const res = await automationDuplicate.POST(
      req('POST', '/api/automations/auto-a/duplicate'),
      params({ id: 'auto-a' })
    );
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.automation).toMatchObject({
      account_id: A,
      user_id: USER_A,
      name: 'auto a (Copy)',
      is_active: false,
    });
    expect(
      h.db.rows('automations').filter((a) => a.account_id === B)
    ).toHaveLength(1);
    expectBUnchanged(before);
  });

  // The case that makes `user_id` useless as a tenant boundary, and the
  // reason these routes carry `account_id` instead of a waiver.
  //
  // `remove_account_member` (migration 018) drops the expelled member
  // into a fresh personal account, and `redeem_invitation` (019) moves a
  // profile into the inviting one. Either way `profiles.account_id`
  // changes while the rows the user authored stay behind with
  // `account_id = A, user_id = U`. The session cookie is still valid and
  // `getCurrentAccount` reads the profile live, so the caller passes the
  // role check as owner of their NEW account — and a query filtered only
  // by `id + user_id` would still match A's automation.
  it("an ex-member of A cannot read, delete or clone A's automation from their new account", async () => {
    const C = 'acct-c';
    h.db.rows('accounts').push({
      id: C,
      name: 'Company C',
      owner_user_id: USER_A,
    });
    const movedProfile = h.db
      .rows('profiles')
      .find((p) => p.user_id === USER_A)!;
    movedProfile.account_id = C;
    movedProfile.account_role = 'owner';
    // s9.6: an account without a paid (or manual) subscription is
    // `incomplete` and read-only, which would 403 before the ownership
    // check this test is about. C pays, so the 404 is the tenant filter.
    h.db.rows('subscriptions').push(paidSubscription(C));
    // Same user id, same session — only the profile moved. `auto-a`
    // still reads `account_id: A, user_id: USER_A`.
    h.actor = { userId: USER_A, accountId: C };
    // Snapshot after the move: the profile row left A with the user.
    const beforeA = h.db.snapshot(A);

    const got = await automationById.GET(
      req('GET', '/api/automations/auto-a'),
      params({ id: 'auto-a' })
    );
    expect(got.status).toBe(404);

    const deleted = await automationById.DELETE(
      req('DELETE', '/api/automations/auto-a'),
      params({ id: 'auto-a' })
    );
    expect(deleted.status).toBe(404);

    const patched = await automationById.PATCH(
      req('PATCH', '/api/automations/auto-a', {
        name: 'pwned',
        is_active: false,
      }),
      params({ id: 'auto-a' })
    );
    expect(patched.status).toBe(404);

    const dup = await automationDuplicate.POST(
      req('POST', '/api/automations/auto-a/duplicate'),
      params({ id: 'auto-a' })
    );
    expect(dup.status).toBe(404);

    // A's automation is still there, untouched, and nothing new was
    // written into A.
    expect(
      h.db.rows('automations').find((a) => a.id === 'auto-a')
    ).toMatchObject({ name: 'auto a', is_active: true, account_id: A });
    expect(
      h.db.rows('automations').filter((a) => a.account_id === A)
    ).toHaveLength(1);
    expect(h.db.snapshot(A)).toEqual(beforeA);
  });
});

describe('/api/flows (service-role writes)', () => {
  it('POST creates under A', async () => {
    const res = await flows.POST(req('POST', '/api/flows', { name: 'f' }));
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.flow.account_id).toBe(A);
  });

  it("GET/PUT/DELETE/activate on B's flow → 404, B unchanged", async () => {
    const before = h.db.snapshot(B);
    const got = await flowById.GET(
      req('GET', '/api/flows/flow-b'),
      params({ id: 'flow-b' })
    );
    expect(got.status).toBe(404);
    const put = await flowById.PUT(
      req('PUT', '/api/flows/flow-b', { name: 'pwned' }),
      params({ id: 'flow-b' })
    );
    expect(put.status).toBe(404);
    const del = await flowById.DELETE(
      req('DELETE', '/api/flows/flow-b'),
      params({ id: 'flow-b' })
    );
    expect(del.status).toBe(404);
    const act = await flowActivate.POST(
      req('POST', '/api/flows/flow-b/activate', { status: 'archived' }),
      params({ id: 'flow-b' })
    );
    expect(act.status).toBe(404);
    expectBUnchanged(before);
  });

  // The 404s above stop at the ownership guard, so they never reach the
  // service-role writes underneath. These run them for real: every
  // admin query in PUT / DELETE / activate executes, and the audit in
  // `afterEach` requires each one to carry its account scope.

  it("PUT rewrites A's flow and its node graph, leaving B's alone", async () => {
    const before = h.db.snapshot(B);
    const res = await flowById.PUT(
      req('PUT', '/api/flows/flow-a', {
        name: 'renamed by A',
        nodes: [
          { node_key: 'start', node_type: 'send_message', config: {} },
          { node_key: 'bye', node_type: 'end', config: {} },
        ],
      }),
      params({ id: 'flow-a' })
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.flow.id).toBe('flow-a');
    expect(body.flow.name).toBe('renamed by A');
    // The response is the re-read: only A's flow and only A's nodes.
    expect(body.nodes.map((n: Row) => n.flow_id)).toEqual(['flow-a', 'flow-a']);
    expectNoBIds(body);
    // Delete-then-insert on flow_nodes is filtered by flow_id: B's node
    // is still there, unedited.
    expect(
      h.db.rows('flow_nodes').find((n) => n.id === 'node-b')
    ).toBeDefined();
    expect(h.db.rows('flows').find((f) => f.id === 'flow-b')?.name).toBe(
      'flow b'
    );
    expectBUnchanged(before);
  });

  it("DELETE removes A's flow and no other account's", async () => {
    const before = h.db.snapshot(B);
    const res = await flowById.DELETE(
      req('DELETE', '/api/flows/flow-a'),
      params({ id: 'flow-a' })
    );
    expect(res.status).toBe(200);
    expect(h.db.rows('flows').map((f) => f.id)).toEqual(['flow-b']);
    expectBUnchanged(before);
  });

  it("activate validates and flips A's flow; B's stays active", async () => {
    const before = h.db.snapshot(B);
    const res = await flowActivate.POST(
      req('POST', '/api/flows/flow-a/activate', { status: 'active' }),
      params({ id: 'flow-a' })
    );
    const body = await res.json();
    // Both accounts have a node keyed 'start': had the node read not
    // been scoped to this flow, the validator would have seen a
    // duplicate node_key and refused with 422.
    expect(res.status).toBe(200);
    expect(body.flow.id).toBe('flow-a');
    expect(body.flow.status).toBe('active');
    expectNoBIds(body);

    const archived = await flowActivate.POST(
      req('POST', '/api/flows/flow-a/activate', { status: 'archived' }),
      params({ id: 'flow-a' })
    );
    expect(archived.status).toBe(200);
    expect(h.db.rows('flows').find((f) => f.id === 'flow-a')?.status).toBe(
      'archived'
    );
    expect(h.db.rows('flows').find((f) => f.id === 'flow-b')?.status).toBe(
      'active'
    );
    expectBUnchanged(before);
  });
});

describe('/api/quick-replies (service-role writes)', () => {
  it("POST creates under A; PATCH/DELETE on B's row change nothing", async () => {
    const created = await quickReplies.POST(
      req('POST', '/api/quick-replies', { title: 't', content_text: 'c' })
    );
    const body = await created.json();
    expect(created.status).toBe(201);
    expect(body.quick_reply.account_id).toBe(A);

    const before = h.db.snapshot(B);
    await quickReplyById.PATCH(
      req('PATCH', '/api/quick-replies/qr-b', { title: 'pwned' }),
      params({ id: 'qr-b' })
    );
    await quickReplyById.DELETE(
      req('DELETE', '/api/quick-replies/qr-b'),
      params({ id: 'qr-b' })
    );
    expectBUnchanged(before);
    expect(h.db.rows('quick_replies').find((q) => q.id === 'qr-b')?.title).toBe(
      'qr b'
    );
  });
});

describe('/api/whatsapp/config', () => {
  it("GET verifies A's number with A's token, never B's", async () => {
    const res = await waConfig.GET(req('GET', '/api/whatsapp/config'));
    const body = await res.json();
    expect(body.connected).toBe(true);
    expect(h.meta.sends).toEqual([
      {
        fn: 'verifyPhoneNumber',
        args: { phoneNumberId: 'pn-a', accessToken: 'token-a' },
      },
    ]);
    expectNoBIds(body);
  });

  it("POST refuses to claim B's phone number and leaves B's config alone", async () => {
    const before = h.db.snapshot(B);
    const res = await waConfig.POST(
      req('POST', '/api/whatsapp/config', {
        phone_number_id: 'pn-b',
        access_token: 'tok',
      })
    );
    expect(res.status).toBe(409);
    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);
  });

  // Fase 4 §1: the per-number route. Its id comes straight out of the
  // URL, so it is the easiest place in the codebase to read or write
  // another tenant's row by guessing a UUID.
  it("GET lists only A's numbers", async () => {
    const res = await waConfig.GET(req('GET', '/api/whatsapp/config'));
    const body = await res.json();
    expect(body.numbers.map((n: { id: string }) => n.id)).toEqual(['cfg-a']);
    expectNoBIds(body);
  });

  it("PATCH on B's number → 404 and B is untouched", async () => {
    const before = h.db.snapshot(B);
    const res = await waConfigById.PATCH(
      req('PATCH', '/api/whatsapp/config/cfg-b', { label: 'stolen' }),
      params({ id: 'cfg-b' })
    );
    expect(res.status).toBe(404);
    expectBUnchanged(before);
  });

  it("DELETE on B's number → 404 and B still has it", async () => {
    const before = h.db.snapshot(B);
    const res = await waConfigById.DELETE(
      req('DELETE', '/api/whatsapp/config/cfg-b'),
      params({ id: 'cfg-b' })
    );
    expect(res.status).toBe(404);
    expectBUnchanged(before);
  });

  it("PATCH renames A's own number and leaves B's default alone", async () => {
    const before = h.db.snapshot(B);
    const res = await waConfigById.PATCH(
      req('PATCH', '/api/whatsapp/config/cfg-a', {
        label: 'Sales',
        is_default: true,
      }),
      params({ id: 'cfg-a' })
    );
    expect(res.status).toBe(200);
    const a = h.db.rows('whatsapp_config').find((r) => r.id === 'cfg-a');
    expect(a?.label).toBe('Sales');
    expect(a?.is_default).toBe(true);
    // The "clear the old default" half of the promotion is scoped by
    // account: B's number must still be B's default.
    expectBUnchanged(before);
  });

  it("DELETE ?id= on the collection route only removes A's row", async () => {
    const before = h.db.snapshot(B);
    const res = await waConfig.DELETE(
      req('DELETE', '/api/whatsapp/config?id=cfg-b')
    );
    expect(res.status).toBe(404);
    expectBUnchanged(before);
  });

  it('DELETE without an id refuses rather than wiping every number', async () => {
    const res = await waConfig.DELETE(req('DELETE', '/api/whatsapp/config'));
    expect(res.status).toBe(400);
    expect(h.db.rows('whatsapp_config')).toHaveLength(2);
  });

  // p11.1: «Comprobar de nuevo». The id comes from the body and the
  // write is service-role, so the account filter is all there is.
  it("payment-status on B's number → 404 and B is untouched", async () => {
    const before = h.db.snapshot(B);
    const res = await waPaymentStatus.POST(
      req('POST', '/api/whatsapp/config/payment-status', {
        config_id: 'cfg-b',
      })
    );
    expect(res.status).toBe(404);
    expectBUnchanged(before);
  });

  it("payment-status on A's own number writes only A's row", async () => {
    const before = h.db.snapshot(B);
    const res = await waPaymentStatus.POST(
      req('POST', '/api/whatsapp/config/payment-status', {
        config_id: 'cfg-a',
      })
    );
    expect(res.status).toBe(200);
    const a = h.db.rows('whatsapp_config').find((r) => r.id === 'cfg-a');
    expect(a?.meta_payment_status).toBe('ok');
    expectBUnchanged(before);
  });
});

// p11.3: the free service quota. The count runs with the service role
// (message_charges is admin-only under RLS and the inbox banner is for
// every member), so the session account in the RPC is all there is.
describe('/api/whatsapp/service-cap', () => {
  beforeEach(() => {
    h.db.rpcHandlers.service_quota_usage = (args) =>
      args.p_account_id === B
        ? [{ whatsapp_config_id: 'cfg-b', used: 4000, billable: 3000 }]
        : [];
  });

  it("A sees only its own number at 0 — never B's exhausted one", async () => {
    const res = await waServiceCap.GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.numbers).toEqual([
      expect.objectContaining({ id: 'cfg-a', used: 0, exhausted: false }),
    ]);
    expect(JSON.stringify(body)).not.toContain('cfg-b');
    const calls = h.db.log.filter((e) => e.table === 'rpc:service_quota_usage');
    expect(calls).toHaveLength(1);
    expect(calls[0].args?.p_account_id).toBe(A);
  });

  it("PATCH writes A's setting and leaves B untouched", async () => {
    const before = h.db.snapshot(B);
    const res = await waServiceCap.PATCH(
      req('PATCH', '/api/whatsapp/service-cap', { action: 'pause_ai' })
    );
    expect(res.status).toBe(200);
    const a = h.db.rows('accounts').find((r) => r.id === A);
    expect(a?.service_cap_action).toBe('pause_ai');
    expectBUnchanged(before);
  });
});

// ============================================================
// Registro integrado (fase 4 §1). Two reasons it belongs here: the
// ownership check runs with the service role (it HAS to — under RLS the
// caller cannot see another tenant's row), and everything the request
// names — the phone number, the WABA — is attacker-controlled.
// ============================================================

describe('/api/whatsapp/embedded-signup', () => {
  const ENV = ['META_APP_ID', 'META_CONFIG_ID'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env.META_APP_ID = 'app-123';
    process.env.META_CONFIG_ID = 'cfgid-456';
    // The code exchange is the one Meta call that goes through global
    // fetch instead of `meta-api.ts`.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: true,
            status: 200,
            json: async () => ({ access_token: 'fresh-token' }),
          }) as unknown as Response
      )
    );
  });

  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.unstubAllGlobals();
  });

  const signup = (body: Record<string, unknown>) =>
    waEmbeddedSignup.POST(req('POST', '/api/whatsapp/embedded-signup', body));

  it("refuses to claim B's number and leaves B's row untouched", async () => {
    const before = h.db.snapshot(B);
    const res = await signup({
      code: 'the-code',
      phone_number_id: 'pn-b',
      waba_id: 'waba-b',
    });

    expect(res.status).toBe(409);
    // The code is single use: it must not be spent on a request that
    // cannot succeed.
    expect(fetch).not.toHaveBeenCalled();
    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);
  });

  it("reconnects A's own number and writes only inside A", async () => {
    // A's seeded plan leaves no room for a SECOND number, so the shape
    // that exercises the write path end to end is a reconnection — which
    // is also the one the upsert of §1.7 exists for. What matters here
    // is where the write lands: the upsert keys on
    // (account_id, phone_number_id), and B's row carries the same
    // columns one account over.
    const before = h.db.snapshot(B);
    const res = await signup({
      code: 'the-code',
      phone_number_id: 'pn-a',
      waba_id: 'waba-a',
    });

    expect(res.status).toBe(200);
    const rows = h.db.rows('whatsapp_config');
    expect(rows.filter((r) => r.phone_number_id === 'pn-a')).toHaveLength(1);
    const updated = rows.find((r) => r.phone_number_id === 'pn-a');
    expect(updated?.account_id).toBe(A);
    expect(updated?.provisioned_via).toBe('embedded_signup');
    expectBUnchanged(before);
  });

  it("402s rather than letting A exceed its plan on B's back", async () => {
    const before = h.db.snapshot(B);
    const res = await signup({
      code: 'the-code',
      phone_number_id: 'pn-a-second',
      waba_id: 'waba-a',
    });

    // The count of "numbers already bound" must be A's own, not the
    // whole table: if it leaked B's row the number would be 2, and if it
    // ignored A's it would be 0 and the limit would never bite.
    expect(res.status).toBe(402);
    expect((await res.json()).metric).toBe('numbers');
    expectBUnchanged(before);
  });

  it('GET exposes the public ids and never the app secret', async () => {
    const res = await waEmbeddedSignup.GET();
    const body = await res.json();
    expect(body.enabled).toBe(true);
    expect(JSON.stringify(body)).not.toContain(
      process.env.META_APP_SECRET as string
    );
    expectNoBIds(body);
  });
});

// ============================================================
// Template lifecycle. The rows go through the cookie-session client,
// but both routes hand `supabaseAdmin()` (storage + db) to
// `ensureImageHeaderHandle`, which reads the sample image straight out
// of the bucket. That is a service-role read of another tenant's
// attachment unless the ownership check holds.
// ============================================================

const storageUrl = (path: string, bucket = 'chat-media') =>
  `https://fake.supabase.co/storage/v1/object/public/${bucket}/${path}`;

/** Minimal valid payload; overrides carry whatever the test is about. */
function templatePayload(overrides: Record<string, unknown> = {}) {
  return {
    name: 'promo',
    category: 'Marketing',
    language: 'en_US',
    body_text: 'Hello there',
    ...overrides,
  };
}

describe('/api/whatsapp/templates (service role in the header-handle path)', () => {
  it("PATCH on B's template → 404, nothing sent to Meta", async () => {
    const before = h.db.snapshot(B);
    const res = await waTemplateById.PATCH(
      req('PATCH', `/api/whatsapp/templates/${TPL_B}`, templatePayload()),
      params({ id: TPL_B })
    );
    expect(res.status).toBe(404);
    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);
  });

  it('PATCH refuses a header image that belongs to B, before calling Meta', async () => {
    const before = h.db.snapshot(B);
    // A legacy `<uid>/…` object of B's: proving it is not A's takes a
    // service-role read of `profiles`, which must be account-scoped.
    h.db.storageObjects.push({
      bucket: 'chat-media',
      path: `${USER_B}/secret.png`,
    });
    const res = await waTemplateById.PATCH(
      req(
        'PATCH',
        `/api/whatsapp/templates/${TPL_A}`,
        templatePayload({
          header_type: 'image',
          header_media_url: storageUrl(`${USER_B}/secret.png`),
        })
      ),
      params({ id: TPL_A })
    );
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.error).toMatch(/another account/);
    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);
  });

  it("PATCH accepts A's own attachment and edits only A's row", async () => {
    const before = h.db.snapshot(B);
    h.db.storageObjects.push({
      bucket: 'chat-media',
      path: `${USER_A}/header.png`,
    });
    const res = await waTemplateById.PATCH(
      req(
        'PATCH',
        `/api/whatsapp/templates/${TPL_A}`,
        templatePayload({
          header_type: 'image',
          header_media_url: storageUrl(`${USER_A}/header.png`),
        })
      ),
      params({ id: TPL_A })
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.template.id).toBe(TPL_A);
    expect(h.meta.sends.map((s) => s.fn)).toEqual([
      'uploadResumableMedia',
      'editMessageTemplate',
    ]);
    // Meta was told to edit A's template, not B's same-named one.
    expect(h.meta.sends[1].args.metaTemplateId).toBe('meta-tpl-a');
    const rows = h.db.rows('message_templates');
    expect(rows.find((t) => t.id === TPL_A)?.status).toBe('PENDING');
    expect(rows.find((t) => t.id === TPL_B)?.status).toBe('APPROVED');
    expectNoBIds(body);
    expectBUnchanged(before);
  });

  it("DELETE leaves B's template alone and removes A's", async () => {
    const before = h.db.snapshot(B);
    const foreign = await waTemplateById.DELETE(
      req('DELETE', `/api/whatsapp/templates/${TPL_B}`),
      params({ id: TPL_B })
    );
    expect(foreign.status).toBe(404);
    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);

    const own = await waTemplateById.DELETE(
      req('DELETE', `/api/whatsapp/templates/${TPL_A}`),
      params({ id: TPL_A })
    );
    expect(own.status).toBe(200);
    expect(h.meta.sends.map((s) => s.args.metaTemplateId)).toEqual([
      'meta-tpl-a',
    ]);
    expect(h.db.rows('message_templates').map((t) => t.id)).toEqual([TPL_B]);
    expectBUnchanged(before);
  });

  it('PATCH and DELETE write message_templates only with account_id = A (p16.7)', async () => {
    await waTemplateById.PATCH(
      req('PATCH', `/api/whatsapp/templates/${TPL_A}`, templatePayload()),
      params({ id: TPL_A })
    );
    await waTemplateById.DELETE(
      req('DELETE', `/api/whatsapp/templates/${TPL_A}`),
      params({ id: TPL_A })
    );
    const writes = h.db.log.filter(
      (l) =>
        l.table === 'message_templates' &&
        (l.op === 'update' || l.op === 'delete')
    );
    expect(writes.map((l) => l.op)).toEqual(['update', 'delete']);
    for (const w of writes) {
      expect(w.filters).toContainEqual({
        column: 'account_id',
        op: 'eq',
        value: A,
      });
    }
  });

  it("submit refuses B's attachment and, with A's, submits under A", async () => {
    const before = h.db.snapshot(B);
    h.db.storageObjects.push({
      bucket: 'chat-media',
      path: `${USER_B}/secret.png`,
    });
    h.db.storageObjects.push({
      bucket: 'chat-media',
      path: `${USER_A}/header.png`,
    });

    const stolen = await waTemplateSubmit.POST(
      req(
        'POST',
        '/api/whatsapp/templates/submit',
        templatePayload({
          name: 'new_promo',
          header_type: 'image',
          header_media_url: storageUrl(`${USER_B}/secret.png`),
        })
      )
    );
    expect(stolen.status).toBe(400);
    expect((await stolen.json()).error).toMatch(/another account/);
    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);

    const own = await waTemplateSubmit.POST(
      req(
        'POST',
        '/api/whatsapp/templates/submit',
        templatePayload({
          name: 'new_promo',
          header_type: 'image',
          header_media_url: storageUrl(`${USER_A}/header.png`),
        })
      )
    );
    const body = await own.json();
    expect(own.status).toBe(200);
    expect(body.template.account_id).toBe(A);
    expect(body.template.header_handle).toBe('HANDLE-1');
    expectNoBIds(body);
    expectBUnchanged(before);
  });
});

// ============================================================
// /api/platform — the operator's prefix and its support sessions.
//
// The actor here is USER_A, owner of account A. That is the shape the
// spec's criterion cares about: owning a company must buy you nothing at
// the platform level, and once an operator IS impersonating another
// company, nothing they do may land on account A by accident.
//
// The impersonated account is a third one, seeded here with a real uuid:
// `/api/platform/impersonate` validates `account_id` as a UUID before it
// goes near the database (a non-uuid against a `uuid` column is a cast
// error, not an empty result), and the suite's A/B fixtures predate that.
// ============================================================

const REASON = 'ticket 4321: the customer cannot see their broadcasts';
const TARGET = '33333333-3333-4333-8333-333333333333';
const USER_TARGET = '44444444-4444-4444-8444-444444444444';

function makePlatformAdmin(userId: string): void {
  h.db.rows('platform_admins').push({
    user_id: userId,
    granted_by: userId,
    granted_at: PAST,
    note: 'test',
  });
}

/** A third company for the operator to look at. */
/** An active, manually assigned subscription (s9.4) for a test account. */
function paidSubscription(accountId: string): Record<string, unknown> {
  return {
    id: `sub-${accountId}`,
    account_id: accountId,
    plan_id: 'pro',
    status: 'active',
    provider: 'manual',
    provider_subscription_id: null,
    cycle: null,
    trial_ends_at: null,
    grace_until: null,
    current_period_end: null,
    cancel_at_period_end: false,
    last_event_at: null,
    manual_hold_at: null,
  };
}

function seedTargetAccount(): void {
  h.db.rows('accounts').push({
    id: TARGET,
    name: 'Company T',
    owner_user_id: USER_TARGET,
  });
  h.db.rows('profiles').push({
    id: 'profile-t',
    user_id: USER_TARGET,
    account_id: TARGET,
    account_role: 'owner',
    full_name: 'Owner T',
  });
}

describe('/api/platform (support sessions, service role)', () => {
  it('403s the owner of account A, who is not in platform_admins', async () => {
    // Nothing about account B — not its name, not its id — comes back,
    // and no bitácora row appears.
    const before = h.db.snapshot(B);

    const res = await platformImpersonate.POST(
      req('POST', '/api/platform/impersonate', {
        account_id: B,
        reason: REASON,
      })
    );

    expect(res.status).toBe(403);
    expectNoBIds(await res.json());
    expect(h.db.rows('impersonation_log')).toEqual([]);
    expectBUnchanged(before);
  });

  it('403s on GET and on stop as well — the whole prefix is closed', async () => {
    expect((await platformImpersonate.GET()).status).toBe(403);
    expect((await platformImpersonateStop.POST()).status).toBe(403);
  });

  it("records the session under the impersonated account, never the actor's own", async () => {
    makePlatformAdmin(USER_A);
    seedTargetAccount();

    const res = await platformImpersonate.POST(
      req('POST', '/api/platform/impersonate', {
        account_id: TARGET,
        reason: REASON,
      })
    );
    expect(res.status).toBe(200);

    const rows = h.db.rows('impersonation_log');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_user_id: USER_A,
      account_id: TARGET,
      reason: REASON,
    });
    // If the route had written the row under the actor's own account, the
    // audit would point at the wrong company for the rest of time.
    expect(rows[0].account_id).not.toBe(A);
  });

  it('moves nothing of either seeded company while opening and closing a session', async () => {
    makePlatformAdmin(USER_A);
    seedTargetAccount();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    await platformImpersonate.POST(
      req('POST', '/api/platform/impersonate', {
        account_id: TARGET,
        reason: REASON,
      })
    );
    await platformImpersonateStop.POST();

    expect(h.db.snapshot(A)).toEqual(beforeA);
    expect(h.db.snapshot(B)).toEqual(beforeB);
    expect(h.db.rows('impersonation_log')[0].ended_reason).toBe('manual');
  });

  it('404s an account that does not exist, without opening a session', async () => {
    makePlatformAdmin(USER_A);
    const res = await platformImpersonate.POST(
      req('POST', '/api/platform/impersonate', {
        account_id: 'dddddddd-0000-4000-8000-00000000dead',
        reason: REASON,
      })
    );
    expect(res.status).toBe(404);
    expect(h.db.rows('impersonation_log')).toEqual([]);
  });

  it('resolves the account context to the impersonated company, acting as admin (s9.5)', async () => {
    makePlatformAdmin(USER_A);
    seedTargetAccount();
    // s9.6: a company that never paid is read-only for its own admins and
    // for support alike; this one is on a manual plan, so it writes.
    h.db.rows('subscriptions').push(paidSubscription(TARGET));
    const beforeA = h.db.snapshot(A);

    await platformImpersonate.POST(
      req('POST', '/api/platform/impersonate', {
        account_id: TARGET,
        reason: REASON,
      })
    );

    // Every route in the app resolves its account through this. During a
    // support session it names the company being looked at — and hands
    // out `admin`, whatever the operator is in their own company (owner).
    const ctx = await getCurrentAccount();
    expect(ctx.accountId).toBe(TARGET);
    expect(ctx.account.name).toBe('Company T');
    expect(ctx.role).toBe('admin');
    expect(ctx.impersonation?.accountId).toBe(TARGET);

    // So a write-level route now writes — into the CUSTOMER'S company…
    const write = await quickReplies.POST(
      req('POST', '/api/quick-replies', {
        title: 'from a support session',
        content_text: 'stored for the customer',
      })
    );
    expect(write.status).toBeLessThan(300);
    expect(
      h.db.rows('quick_replies').filter((r) => r.account_id === TARGET)
    ).toHaveLength(1);

    // …and in particular NOT into the operator's own, which is the
    // failure mode that makes impersonation dangerous.
    expect(h.db.snapshot(A)).toEqual(beforeA);
  });

  it('reports the open session, and reports none once it is stopped', async () => {
    makePlatformAdmin(USER_A);
    seedTargetAccount();
    await platformImpersonate.POST(
      req('POST', '/api/platform/impersonate', {
        account_id: TARGET,
        reason: REASON,
      })
    );

    const open = await (await platformImpersonate.GET()).json();
    expect(open.session).toMatchObject({ account_id: TARGET });

    await platformImpersonateStop.POST();
    const closed = await (await platformImpersonate.GET()).json();
    expect(closed.session).toBeNull();
  });
});

// ============================================================
// /api/platform/accounts — the panel of fase 4 §2, against the same two
// seeded companies.
//
// This is where the acceptance criterion is graded: «un administrador de
// plataforma ve todas las cuentas; un `owner` normal no ve más que la
// suya». The actor is USER_A, owner of A, and the answer has to be that
// he sees none of this at all — not a filtered view, not his own row.
// ============================================================

describe('/api/platform/accounts (the panel, service role)', () => {
  const HOLD_REASON = 'chargebacks on three invoices, ticket 88';

  function holdReq(accountId: string, body: unknown) {
    return platformAccountHold.POST(
      req('POST', `/api/platform/accounts/${accountId}/hold`, body),
      { params: Promise.resolve({ id: accountId }) }
    );
  }

  function detailReq(accountId: string) {
    return platformAccountById.GET(
      req('GET', `/api/platform/accounts/${accountId}`),
      { params: Promise.resolve({ id: accountId }) }
    );
  }

  /**
   * The company the operator acts ON, with a subscription of its own.
   *
   * It is `TARGET` rather than B for the same reason the impersonation
   * block uses it: `/api/platform/accounts/[id]` validates the id as a
   * UUID before going near the database (a non-uuid against a `uuid`
   * column is a cast error, not an empty result) and the suite's A/B
   * fixtures are `acct-a` / `acct-b`. What the isolation tests need from
   * the second company is that it is NOT A — and A keeps all its
   * fixtures, which is the side that has to survive untouched.
   */
  function seedTargetWithSubscription() {
    seedTargetAccount();
    h.db.rows('subscriptions').push({
      account_id: TARGET,
      plan_id: 'pro',
      status: 'active',
      provider: 'paypal',
      provider_subscription_id: null,
      current_period_end: null,
      grace_until: null,
      trial_ends_at: null,
      cancel_at_period_end: false,
      cycle: 'month',
      manual_hold_at: null,
      manual_hold_by: null,
      manual_hold_reason: null,
    });
  }

  it('403s the owner of A on the census, and tells him nothing about B', async () => {
    const before = h.db.snapshot(B);

    const res = await platformAccounts.GET(
      req('GET', '/api/platform/accounts')
    );

    expect(res.status).toBe(403);
    expectNoBIds(await res.json());
    expectBUnchanged(before);
  });

  it("403s the owner of A on B's file — and on his OWN account's file too", async () => {
    expect((await detailReq(B)).status).toBe(403);
    // The panel is not a second door into your own data either: a tenant
    // reads their own subscription through /api/billing/*, with a role
    // check and without the gateway payloads.
    expect((await detailReq(A)).status).toBe(403);
  });

  it('403s the owner of A trying to suspend anybody, including himself', async () => {
    const before = h.db.snapshot(B);

    expect(
      (await holdReq(B, { action: 'suspend', reason: HOLD_REASON })).status
    ).toBe(403);
    expect(
      (await holdReq(A, { action: 'suspend', reason: HOLD_REASON })).status
    ).toBe(403);

    // Neither company moved, and nothing was written to the bitácora.
    expectBUnchanged(before);
    expect(h.db.rows('impersonation_log')).toEqual([]);
    for (const row of h.db.rows('subscriptions')) {
      expect(row.manual_hold_at ?? null).toBeNull();
    }
  });

  it('gives a platform admin every account, and the owner of A none', async () => {
    makePlatformAdmin(USER_A);

    const res = await platformAccounts.GET(
      req('GET', '/api/platform/accounts')
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    const ids = body.accounts.map((row: Row) => row.accountId);
    // Both halves of the criterion in one assertion: the operator sees
    // A and B, and the test above showed the same user, without the
    // platform_admins row, saw neither.
    expect(new Set(ids)).toEqual(new Set([A, B]));
  });

  it("lets a platform admin read another company's file without touching A's", async () => {
    makePlatformAdmin(USER_A);
    seedTargetWithSubscription();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await detailReq(TARGET);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.accountId).toBe(TARGET);
    expect(body.name).toBe('Company T');
    // The members are the target's, and neither of the other two
    // companies appears anywhere in the body.
    expect(body.members.map((m: Row) => m.userId)).toEqual([USER_TARGET]);
    expect(stringsIn(body).filter((value) => h.db.idsOf(A).has(value))).toEqual(
      []
    );
    expectNoBIds(body);
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });

  it('suspends one company by hand: A and B do not move, and it is on the record', async () => {
    makePlatformAdmin(USER_A);
    seedTargetWithSubscription();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await holdReq(TARGET, {
      action: 'suspend',
      reason: HOLD_REASON,
    });
    expect(res.status).toBe(200);

    const held = h.db
      .rows('subscriptions')
      .find((row) => row.account_id === TARGET)!;
    expect(held.manual_hold_at).toBeTruthy();
    expect(held.manual_hold_reason).toBe(HOLD_REASON);
    expect(held.manual_hold_by).toBe(USER_A);
    // `status` is untouched: it belongs to the PayPal webhook, and a hold
    // stored there would be lifted by the next payment event.
    expect(held.status).toBe('active');

    // The other two are exactly as they were — this is the write that
    // could most easily land on the wrong company.
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    for (const row of h.db.rows('subscriptions')) {
      if (row.account_id === TARGET) continue;
      expect(row.manual_hold_at ?? null).toBeNull();
    }

    // And the bitácora of f4.4 has the four things the spec names.
    const trail = h.db.rows('impersonation_log');
    expect(trail).toHaveLength(1);
    expect(trail[0]).toMatchObject({
      action: 'suspend',
      actor_user_id: USER_A,
      account_id: TARGET,
      reason: HOLD_REASON,
    });
  });

  it('reactivating clears the hold, and only on the company it names', async () => {
    makePlatformAdmin(USER_A);
    seedTargetWithSubscription();
    await holdReq(TARGET, { action: 'suspend', reason: HOLD_REASON });
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await holdReq(TARGET, {
      action: 'reactivate',
      reason: 'refunded, ticket 88 closed',
    });
    expect(res.status).toBe(200);

    const freed = h.db
      .rows('subscriptions')
      .find((row) => row.account_id === TARGET)!;
    expect(freed.manual_hold_at).toBeNull();
    expect(freed.manual_hold_by).toBeNull();
    expect(freed.manual_hold_reason).toBeNull();
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    // Two lines in the trail: suspending and lifting are both acts.
    expect(h.db.rows('impersonation_log')).toHaveLength(2);
  });
});

describe('/api/platform/metrics (the Resumen, service role)', () => {
  it('403s the owner of A, and tells him nothing about the service', async () => {
    const before = h.db.snapshot(B);

    const res = await platformMetrics.GET();

    expect(res.status).toBe(403);
    const body = await res.json();
    expectNoBIds(body);
    expect(JSON.stringify(body)).not.toMatch(/mrr|revenue|accounts/i);
    expectBUnchanged(before);
  });

  it('gives a platform admin the whole service in aggregate, with no ids', async () => {
    makePlatformAdmin(USER_A);
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await platformMetrics.GET();

    expect(res.status).toBe(200);
    const body = await res.json();
    // Both companies are counted…
    expect(body.accounts.total).toBe(h.db.rows('accounts').length);
    // …and neither is named: counts and sums only.
    expectNoBIds(body);
    expect(JSON.stringify(body)).not.toContain(A);
    // Read-only: nothing moved on either side.
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });
});

// ============================================================
// s9.4 — what the panel CREATES: companies, manual plans, members and
// operators. Same two seeded companies, same actor (USER_A, owner of A).
//
// Without a platform_admins row he must get 403 on every one of these
// routes and move nothing. With one, each write must land on the company
// it names — a third one — and leave A and B byte-for-byte alone.
//
// The waivers below are per test (`extraWaivers`) and each says why the
// query cannot carry an account filter: they are the lookups that
// RESOLVE a person, not a company.
// ============================================================

describe('/api/platform provisioning (s9.4, service role)', () => {
  const REASON_S94 = 'comped: partner agreement 2026';

  const EMAIL_LOOKUP: ScopeWaiver = {
    table: 'profiles',
    op: 'select',
    by: ['email'],
    reason:
      'Resolves a PERSON by email (findProfileByEmail): "which company is ' +
      'this address in" is the question, so there is no account to filter ' +
      'by yet. Behind requirePlatformAdmin(); returns one profile, and the ' +
      'routes only use it to refuse (409), to decide whether to email, or ' +
      'to name the user a grant is for.',
  };
  const OWNER_ACCOUNT: ScopeWaiver = {
    table: 'accounts',
    op: 'select',
    by: ['owner_user_id'],
    reason:
      'Resolves the company handle_new_user() (017) just made for the ' +
      "invited owner. The uid comes from Supabase's invite response, never " +
      'from the request, and idx_accounts_one_per_owner makes it one row.',
  };
  const ACCOUNTLESS_LOG: ScopeWaiver = {
    table: 'impersonation_log',
    op: 'insert',
    reason:
      'The account_create line is written BEFORE the company exists (the ' +
      'audit comes first), so it has no account_id yet — migration 071 ' +
      'allows exactly that for this act and refuses it for every other. ' +
      'The route fills it in right after (attachAccountToAuditRow).',
  };

  function seedTarget(sub: Partial<Row> = {}) {
    seedTargetAccount();
    h.db.rows('subscriptions').push({
      id: 'sub-target',
      account_id: TARGET,
      plan_id: 'pro',
      provider: 'paypal',
      status: 'trialing',
      provider_subscription_id: null,
      cycle: null,
      trial_ends_at: FUTURE,
      grace_until: null,
      cancel_at_period_end: false,
      manual_hold_at: null,
      manual_hold_by: null,
      manual_hold_reason: null,
      ...sub,
    });
    h.db.rows('plans').push({
      id: 'negocio',
      name: 'Negocio',
      limits: {},
      features: [],
      is_public: true,
      sort_order: 3,
    });
  }

  function planReq(accountId: string, body: unknown) {
    return platformAccountPlan.POST(
      req('POST', `/api/platform/accounts/${accountId}/plan`, body),
      { params: Promise.resolve({ id: accountId }) }
    );
  }

  function memberReq(accountId: string, body: unknown) {
    return platformAccountMembers.POST(
      req('POST', `/api/platform/accounts/${accountId}/members`, body),
      { params: Promise.resolve({ id: accountId }) }
    );
  }

  function memberCreateReq(accountId: string, body: unknown) {
    return platformAccountMemberCreate.POST(
      req('POST', `/api/platform/accounts/${accountId}/members/create`, body),
      { params: Promise.resolve({ id: accountId }) }
    );
  }

  it('403s the owner of A on every s9.4 route, and moves nothing', async () => {
    seedTarget();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const beforeT = h.db.snapshot(TARGET);

    const responses = [
      await platformAccounts.POST(
        req('POST', '/api/platform/accounts', {
          name: 'Evil Corp',
          ownerEmail: 'evil@x.test',
          reason: REASON_S94,
        })
      ),
      await planReq(A, { planId: 'negocio', reason: REASON_S94 }),
      await planReq(TARGET, { planId: 'negocio', reason: REASON_S94 }),
      await memberReq(TARGET, { email: 'spy@x.test', role: 'admin' }),
      await platformOperators.GET(),
      await platformOperators.POST(
        req('POST', '/api/platform/operators', {
          email: 'a@x.test',
          note: REASON_S94,
        })
      ),
      await platformOperatorById.DELETE(
        req('DELETE', `/api/platform/operators/${USER_TARGET}`, {
          reason: REASON_S94,
        }),
        { params: Promise.resolve({ userId: USER_TARGET }) }
      ),
    ];
    for (const res of responses) {
      expect(res.status).toBe(403);
      expectNoBIds(await res.json());
    }

    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    expect(h.db.snapshot(TARGET)).toEqual(beforeT);
    expect(h.db.rows('impersonation_log')).toEqual([]);
    expect(h.db.rows('platform_admins')).toEqual([]);
    expect(h.invitedEmails).toEqual([]);
  });

  it('creates a company: a new account, renamed and on a manual plan — A and B untouched', async () => {
    makePlatformAdmin(USER_A);
    seedTarget();
    extraWaivers = [EMAIL_LOOKUP, OWNER_ACCOUNT, ACCOUNTLESS_LOG];
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await platformAccounts.POST(
      req('POST', '/api/platform/accounts', {
        name: 'Acme SRL',
        ownerEmail: 'owner@acme.test',
        planId: 'negocio',
        reason: REASON_S94,
      })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expectNoBIds(body);
    expect(body.accountId).not.toBe(A);

    const created = h.db
      .rows('accounts')
      .find((row) => row.id === body.accountId)!;
    expect(created.name).toBe('Acme SRL');
    expect(
      h.db.rows('subscriptions').find((r) => r.account_id === body.accountId)
    ).toMatchObject({
      plan_id: 'negocio',
      provider: 'manual',
      status: 'active',
    });

    // Both lines of the trail point at the NEW company — the account_create
    // one was written without it and filled in afterwards.
    const trail = h.db.rows('impersonation_log');
    expect(trail.map((r) => r.action)).toEqual([
      'account_create',
      'plan_override',
    ]);
    for (const line of trail) expect(line.account_id).toBe(body.accountId);

    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });

  it('409s an email that already has a user, and creates nothing', async () => {
    makePlatformAdmin(USER_A);
    extraWaivers = [EMAIL_LOOKUP];
    h.db.rows('profiles').find((p) => p.user_id === USER_B)!.email =
      'owner-b@x.test';
    const accounts = h.db.rows('accounts').length;

    const res = await platformAccounts.POST(
      req('POST', '/api/platform/accounts', {
        name: 'Duplicate',
        ownerEmail: 'owner-b@x.test',
        reason: REASON_S94,
      })
    );
    expect(res.status).toBe(409);
    expectNoBIds(await res.json());
    expect(h.db.rows('accounts')).toHaveLength(accounts);
    expect(h.invitedEmails).toEqual([]);
  });

  it('assigns a plan by hand to ONE company: only its subscription moves', async () => {
    makePlatformAdmin(USER_A);
    seedTarget();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await planReq(TARGET, {
      planId: 'negocio',
      reason: REASON_S94,
    });
    expect(res.status).toBe(200);
    expectNoBIds(await res.json());

    expect(
      h.db.rows('subscriptions').find((r) => r.account_id === TARGET)
    ).toMatchObject({
      plan_id: 'negocio',
      provider: 'manual',
      status: 'active',
      provider_subscription_id: null,
      trial_ends_at: null,
    });
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    expect(h.db.rows('impersonation_log')).toHaveLength(1);
    expect(h.db.rows('impersonation_log')[0]).toMatchObject({
      action: 'plan_override',
      account_id: TARGET,
      details: {
        from_plan: 'pro',
        to_plan: 'negocio',
        from_provider: 'paypal',
      },
    });
  });

  it('409s a company PayPal is still billing, and moves nothing at all', async () => {
    makePlatformAdmin(USER_A);
    seedTarget({ status: 'active', provider_subscription_id: 'I-LIVE' });
    const beforeT = h.db.snapshot(TARGET);

    const res = await planReq(TARGET, {
      planId: 'negocio',
      reason: REASON_S94,
    });
    expect(res.status).toBe(409);
    expect(h.db.snapshot(TARGET)).toEqual(beforeT);
    expect(h.db.rows('impersonation_log')).toEqual([]);
  });

  // s10.3: the managed plan by hand, and its later price edit. The PayPal
  // branch (plan sync + subscription) is covered A↔B in
  // `accounts/[id]/plan/managed.test.ts` with PayPal's fetch mocked.
  const MANAGED_PRICING = {
    included_messages: 7000,
    fee_usd: 1036,
    overage: {
      service: { multiplier: 2.5 },
      utility: { multiplier: 2.5 },
      marketing: { multiplier: 2.5 },
      authentication: { multiplier: 2.5 },
      authentication_international: { multiplier: 2.5 },
    },
  };

  function seedManagedPlan() {
    h.db.rows('plans').push({
      id: 'gestionado',
      name: 'Gestionado',
      limits: {},
      features: [],
      is_public: false,
      sort_order: 90,
      price_usd_month: 1036,
      provider_plan_id_month: null,
      meta_pricing: MANAGED_PRICING,
    });
  }

  function metaPricingReq(accountId: string, body: unknown) {
    return platformAccountMetaPricing.PATCH(
      req('PATCH', `/api/platform/accounts/${accountId}/meta-pricing`, body),
      { params: Promise.resolve({ id: accountId }) }
    );
  }

  it('s10.3: 403s the owner of A on the managed plan and its price, and moves nothing', async () => {
    seedTarget({ meta_billing: 'managed', meta_pricing: MANAGED_PRICING });
    seedManagedPlan();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const beforeT = h.db.snapshot(TARGET);

    const responses = [
      await planReq(A, {
        planId: 'gestionado',
        reason: REASON_S94,
        paymentMethod: 'manual',
      }),
      await planReq(TARGET, {
        planId: 'gestionado',
        reason: REASON_S94,
        paymentMethod: 'paypal',
      }),
      await metaPricingReq(A, {
        reason: REASON_S94,
        metaPricing: { ...MANAGED_PRICING, fee_usd: 1 },
      }),
      await metaPricingReq(TARGET, {
        reason: REASON_S94,
        paymentMethod: 'manual',
      }),
    ];
    for (const res of responses) {
      expect(res.status).toBe(403);
      expectNoBIds(await res.json());
    }
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    expect(h.db.snapshot(TARGET)).toEqual(beforeT);
    expect(h.db.rows('impersonation_log')).toEqual([]);
  });

  it('s10.3: gives ONE company the managed plan by hand — price and method on its row only', async () => {
    makePlatformAdmin(USER_A);
    seedTarget();
    seedManagedPlan();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await planReq(TARGET, {
      planId: 'gestionado',
      reason: REASON_S94,
      paymentMethod: 'manual',
    });
    expect(res.status).toBe(200);
    expectNoBIds(await res.json());

    expect(
      h.db.rows('subscriptions').find((r) => r.account_id === TARGET)
    ).toMatchObject({
      plan_id: 'gestionado',
      provider: 'manual',
      status: 'active',
      cycle: 'month',
      payment_method: 'manual',
      meta_billing: 'managed',
      meta_pricing: MANAGED_PRICING,
    });
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    expect(h.db.rows('impersonation_log')).toHaveLength(1);
    expect(h.db.rows('impersonation_log')[0]).toMatchObject({
      action: 'plan_override',
      account_id: TARGET,
      details: { payment_method: 'manual', meta_billing: 'managed' },
    });
  });

  it('s10.3: changes the Meta price of ONE managed company — A and B untouched', async () => {
    makePlatformAdmin(USER_A);
    seedTarget({
      plan_id: 'gestionado',
      provider: 'manual',
      status: 'active',
      meta_billing: 'managed',
      meta_pricing: MANAGED_PRICING,
      payment_method: 'manual',
    });
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const next = { ...MANAGED_PRICING, fee_usd: 900 };

    const res = await metaPricingReq(TARGET, {
      reason: REASON_S94,
      metaPricing: next,
    });
    expect(res.status).toBe(200);
    expectNoBIds(await res.json());
    expect(
      h.db.rows('subscriptions').find((r) => r.account_id === TARGET)
        ?.meta_pricing
    ).toEqual(next);
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    expect(h.db.rows('impersonation_log')[0]).toMatchObject({
      account_id: TARGET,
      details: { kind: 'meta_pricing' },
    });
  });

  it('invites a member to ONE company: the invitation is its, A and B untouched', async () => {
    makePlatformAdmin(USER_A);
    seedTarget();
    extraWaivers = [EMAIL_LOOKUP];
    // Declared before the snapshots, so the table merely appearing is not
    // read as a difference in A's.
    h.db.rows('account_invitations');
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await memberReq(TARGET, {
      email: 'new.agent@acme.test',
      role: 'agent',
    });
    expect(res.status).toBe(201);
    expectNoBIds(await res.json());

    const invitations = h.db.rows('account_invitations');
    expect(invitations).toHaveLength(1);
    expect(invitations[0]).toMatchObject({
      account_id: TARGET,
      role: 'agent',
      created_by_user_id: USER_A,
    });
    expect(h.db.rows('impersonation_log')[0]).toMatchObject({
      action: 'member_invite',
      account_id: TARGET,
    });
    // The Supabase invite made the new person their own (empty) company,
    // which redeem_invitation() dissolves on accept. A and B did not move.
    expect(h.invitedEmails).toEqual(['new.agent@acme.test']);
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });

  it('i12.2: 403s the owner of A on «Crear miembro», and moves nothing', async () => {
    seedTarget();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const beforeT = h.db.snapshot(TARGET);

    const res = await memberCreateReq(TARGET, {
      email: 'spy@x.test',
      fullName: 'Spy',
      role: 'admin',
      password: 'Clave-Secreta-2026',
      reason: REASON_S94,
    });
    expect(res.status).toBe(403);
    expectNoBIds(await res.json());
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    expect(h.db.snapshot(TARGET)).toEqual(beforeT);
    expect(h.db.rows('impersonation_log')).toEqual([]);
    expect(h.createdMembers).toEqual([]);
  });

  it('i12.2: creates a member in ONE company: profile in T with its role, A and B untouched (R25)', async () => {
    makePlatformAdmin(USER_A);
    seedTarget();
    extraWaivers = [EMAIL_LOOKUP];
    // Declared before the snapshots, so the table merely appearing is not
    // read as a difference in A's.
    h.db.rows('account_invitations');
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const accountsBefore = h.db.rows('accounts').length;

    const res = await memberCreateReq(TARGET, {
      email: 'new.viewer@acme.test',
      fullName: 'Nueva Viewer',
      role: 'viewer',
      password: 'Clave-Secreta-2026',
      reason: REASON_S94,
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expectNoBIds(body);

    const created = h.db
      .rows('profiles')
      .filter((p) => p.email === 'new.viewer@acme.test');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      user_id: body.member.userId,
      account_id: TARGET,
      account_role: 'viewer',
      full_name: 'Nueva Viewer',
    });
    // No company of their own.
    expect(h.db.rows('accounts')).toHaveLength(accountsBefore);
    const invitations = h.db.rows('account_invitations');
    expect(invitations).toHaveLength(1);
    expect(invitations[0]).toMatchObject({
      account_id: TARGET,
      role: 'viewer',
      created_by_user_id: USER_A,
      accepted_by_user_id: body.member.userId,
    });
    expect(invitations[0].accepted_at).toBeTruthy();
    expect(h.db.rows('impersonation_log')[0]).toMatchObject({
      action: 'member_create',
      account_id: TARGET,
    });
    expect(JSON.stringify(h.db.rows('impersonation_log'))).not.toContain(
      'Clave-Secreta-2026'
    );
    expect(h.createdMembers).toEqual(['new.viewer@acme.test']);
    expect(h.invitedEmails).toEqual([]);
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });

  it('grants and revokes an operator: platform_admins moves, no company does', async () => {
    makePlatformAdmin(USER_A);
    seedTarget();
    h.db.rows('profiles').find((p) => p.user_id === USER_TARGET)!.email =
      'owner-t@x.test';
    // The 071 functions, as the fake sees them: the log line and the row.
    h.db.rpcHandlers.platform_grant_operator = (args, db) => {
      db.rows('impersonation_log').push({
        id: `log-${db.rows('impersonation_log').length}`,
        action: 'operator_grant',
        account_id: null,
        actor_user_id: args.p_by,
        details: { target_user_id: args.p_user },
      });
      db.rows('platform_admins').push({
        user_id: args.p_user,
        granted_by: args.p_by,
        granted_at: PAST,
        note: args.p_reason,
      });
      return null;
    };
    h.db.rpcHandlers.platform_revoke_operator = (args, db) => {
      db.tables.platform_admins = db
        .rows('platform_admins')
        .filter((r) => r.user_id !== args.p_user);
      return null;
    };
    extraWaivers = [
      EMAIL_LOOKUP,
      {
        table: 'rpc:platform_grant_operator',
        reason:
          'The operator role is above every company (055): there is no ' +
          'account to pass. Granted to service_role only (071), behind ' +
          'requirePlatformAdmin().',
      },
      {
        table: 'rpc:platform_revoke_operator',
        reason: 'Same as platform_grant_operator.',
      },
      {
        table: 'platform_admins',
        op: 'select',
        by: [],
        reason:
          'The list of operators: platform_admins has no account_id; the ' +
          'whole table IS the answer, behind requirePlatformAdmin().',
      },
      {
        table: 'profiles',
        op: 'select',
        by: ['user_id'],
        reason:
          'Names and emails of the operators just listed, by their own ' +
          'user ids (from platform_admins, not from the request).',
      },
    ];
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const beforeT = h.db.snapshot(TARGET);

    const granted = await platformOperators.POST(
      req('POST', '/api/platform/operators', {
        email: 'owner-t@x.test',
        note: REASON_S94,
      })
    );
    expect(granted.status).toBe(201);
    expect(h.db.rows('platform_admins').map((r) => r.user_id)).toEqual([
      USER_A,
      USER_TARGET,
    ]);

    const list = await (await platformOperators.GET()).json();
    expect(list.operators.map((o: Row) => o.userId)).toEqual([
      USER_A,
      USER_TARGET,
    ]);
    expect(
      list.operators.find((o: Row) => o.userId === USER_TARGET).email
    ).toBe('owner-t@x.test');
    expectNoBIds(list);

    const revoked = await platformOperatorById.DELETE(
      req('DELETE', `/api/platform/operators/${USER_TARGET}`, {
        reason: REASON_S94,
      }),
      { params: Promise.resolve({ userId: USER_TARGET }) }
    );
    expect(revoked.status).toBe(200);
    expect(h.db.rows('platform_admins').map((r) => r.user_id)).toEqual([
      USER_A,
    ]);

    // Operators are not tenants: no company moved, not even the one whose
    // owner was promoted and demoted.
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
    expect(h.db.snapshot(TARGET)).toEqual(beforeT);
  });
});

// ============================================================
// Etiquetas de la API pública (fase 7 §2). Al final del archivo a
// propósito: `api/templates` crece en paralelo por el mismo sitio.
//
// La semilla global deja `tags` y `contact_tags` vacías, así que cada
// prueba pone las suyas — con el MISMO nombre en las dos cuentas, para
// que una búsqueda o un find-or-create sin acotar caiga sobre la de B.
// ============================================================

describe('/api/v1/tags (service role via API key)', () => {
  /** Una etiqueta homónima por cuenta; la de B primero. */
  function seedTags(): void {
    h.db.rows('tags').push(
      {
        id: 'tag-b',
        account_id: B,
        user_id: USER_B,
        name: 'VIP',
        color: '#111111',
        created_at: PAST,
      },
      {
        id: 'tag-a',
        account_id: A,
        user_id: USER_A,
        name: 'VIP',
        color: '#222222',
        created_at: PAST,
      }
    );
  }

  it('GET /tags lista la etiqueta de A y nunca la homónima de B, ni con ?search=', async () => {
    seedTags();

    const all = await v1Tags.GET(req('GET', '/api/v1/tags', undefined, asKeyA));
    const allBody = await all.json();
    expect(all.status).toBe(200);
    expect(allBody.data.map((t: Row) => t.id)).toEqual(['tag-a']);
    expectNoBIds(allBody);

    const searched = await v1Tags.GET(
      req('GET', '/api/v1/tags?search=vip', undefined, asKeyA)
    );
    const searchedBody = await searched.json();
    expect(searchedBody.data.map((t: Row) => t.id)).toEqual(['tag-a']);
    expectNoBIds(searchedBody);
  });

  it('POST /tags con un nombre que solo tiene B crea la etiqueta de A, no reutiliza la de B', async () => {
    h.db.rows('tags').push({
      id: 'tag-b',
      account_id: B,
      user_id: USER_B,
      name: 'VIP',
      color: '#111111',
      created_at: PAST,
    });
    const before = h.db.snapshot(B);

    const res = await v1Tags.POST(
      req('POST', '/api/v1/tags', { name: 'VIP' }, asKeyA)
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.data.id).not.toBe('tag-b');
    expect(
      h.db.rows('tags').find((t) => t.id === body.data.id)?.account_id
    ).toBe(A);
    expectNoBIds(body);
    expectBUnchanged(before);
  });

  it('GET/PATCH/DELETE /tags/{id} con el id de B son 404 y no tocan nada suyo', async () => {
    seedTags();
    const before = h.db.snapshot(B);

    const got = await v1TagById.GET(
      req('GET', '/api/v1/tags/tag-b', undefined, asKeyA),
      params({ id: 'tag-b' })
    );
    expect(got.status).toBe(404);

    const patched = await v1TagById.PATCH(
      req('PATCH', '/api/v1/tags/tag-b', { name: 'pwned' }, asKeyA),
      params({ id: 'tag-b' })
    );
    expect(patched.status).toBe(404);

    const deleted = await v1TagById.DELETE(
      req('DELETE', '/api/v1/tags/tag-b', undefined, asKeyA),
      params({ id: 'tag-b' })
    );
    expect(deleted.status).toBe(404);

    expectBUnchanged(before);

    // Y la propia sí responde: el 404 es de propiedad, no de ruta rota.
    const own = await v1TagById.GET(
      req('GET', '/api/v1/tags/tag-a', undefined, asKeyA),
      params({ id: 'tag-a' })
    );
    expect(own.status).toBe(200);
  });

  it('POST /contacts/{id}/tags rechaza con 404 la etiqueta de B y el contacto de B', async () => {
    seedTags();
    const before = h.db.snapshot(B);

    // Etiqueta ajena sobre contacto propio.
    const foreignTag = await v1ContactTags.POST(
      req(
        'POST',
        '/api/v1/contacts/contact-a/tags',
        { tag_ids: ['tag-b'] },
        asKeyA
      ),
      params({ id: 'contact-a' })
    );
    expect(foreignTag.status).toBe(404);

    // Etiqueta propia sobre contacto ajeno.
    const foreignContact = await v1ContactTags.POST(
      req(
        'POST',
        '/api/v1/contacts/contact-b/tags',
        { tag_ids: ['tag-a'] },
        asKeyA
      ),
      params({ id: 'contact-b' })
    );
    expect(foreignContact.status).toBe(404);

    expect(h.db.rows('contact_tags')).toHaveLength(0);
    expect(h.webhookEvents).toEqual([]);
    expectBUnchanged(before);
  });

  it('POST /contacts/{id}/tags ata la etiqueta propia y emite el evento de la cuenta', async () => {
    seedTags();

    const res = await v1ContactTags.POST(
      req(
        'POST',
        '/api/v1/contacts/contact-a/tags',
        { tag_ids: ['tag-a'] },
        asKeyA
      ),
      params({ id: 'contact-a' })
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.tags.map((t: Row) => t.id)).toEqual(['tag-a']);
    expectNoBIds(body);
    expect(h.webhookEvents).toEqual([
      { accountId: A, event: 'contact.tag_added' },
    ]);
  });

  it('DELETE /contacts/{id}/tags/{tagId} no desetiqueta a un contacto de B', async () => {
    seedTags();
    h.db.rows('contact_tags').push({
      id: 'join-b',
      contact_id: 'contact-b',
      tag_id: 'tag-b',
    });
    const before = h.db.snapshot(B);

    const foreignBoth = await v1ContactTagById.DELETE(
      req('DELETE', '/api/v1/contacts/contact-b/tags/tag-b', undefined, asKeyA),
      params({ id: 'contact-b', tagId: 'tag-b' })
    );
    expect(foreignBoth.status).toBe(404);

    const foreignTag = await v1ContactTagById.DELETE(
      req('DELETE', '/api/v1/contacts/contact-a/tags/tag-b', undefined, asKeyA),
      params({ id: 'contact-a', tagId: 'tag-b' })
    );
    expect(foreignTag.status).toBe(404);

    expect(h.db.rows('contact_tags')).toHaveLength(1);
    expect(h.webhookEvents).toEqual([]);
    expectBUnchanged(before);
  });
});

// ============================================================
// Plantillas por la API pública (fase 7 §3). Bloque al final del archivo
// a propósito: la otra mitad de la fase edita este mismo test en
// paralelo y así los dos añadidos no se pisan.
//
// Las dos cuentas tienen una plantilla que se llama `promo` en `en_US`,
// que es justo el par que la tabla hace único POR CUENTA: cualquier
// consulta a la que se le caiga el `account_id` casa con la de B, que
// está sembrada primero.
// ============================================================

describe('/api/v1/templates (service role via API key)', () => {
  /** El catálogo que devolvería Meta, por `global.fetch`. */
  function metaCatalog(templates: Record<string, unknown>[]) {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({
            ok: true,
            status: 200,
            json: async () => ({ data: templates }),
          }) as unknown as Response
      )
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("GET /templates lists A's and never B's same-named one", async () => {
    const res = await v1Templates.GET(
      req('GET', '/api/v1/templates?search=promo', undefined, asKeyA)
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.map((t: Row) => t.id)).toEqual([TPL_A]);
    expectNoBIds(body);
    // Ni el cuerpo de B, que lleva su etiqueta dentro del texto.
    expect(JSON.stringify(body)).not.toContain('from b');
  });

  it("GET/PATCH/DELETE on B's template id are 404 and touch neither B nor Meta", async () => {
    const before = h.db.snapshot(B);

    const got = await v1TemplateById.GET(
      req('GET', `/api/v1/templates/${TPL_B}`, undefined, asKeyA),
      params({ id: TPL_B })
    );
    expect(got.status).toBe(404);

    const patched = await v1TemplateById.PATCH(
      req(
        'PATCH',
        `/api/v1/templates/${TPL_B}`,
        { body_text: 'pwned {{1}}', sample_values: { body: ['x'] } },
        asKeyA
      ),
      params({ id: TPL_B })
    );
    expect(patched.status).toBe(404);

    const deleted = await v1TemplateById.DELETE(
      req('DELETE', `/api/v1/templates/${TPL_B}`, undefined, asKeyA),
      params({ id: TPL_B })
    );
    expect(deleted.status).toBe(404);

    expect(h.meta.sends).toEqual([]);
    expectBUnchanged(before);

    // Y la propia sí se lee, para que el 404 anterior no sea un falso
    // verde de una ruta rota.
    const own = await v1TemplateById.GET(
      req('GET', `/api/v1/templates/${TPL_A}`, undefined, asKeyA),
      params({ id: TPL_A })
    );
    expect(own.status).toBe(200);
  });

  it("POST /templates submits under A's WABA even when B has the same name", async () => {
    const before = h.db.snapshot(B);
    const res = await v1Templates.POST(
      req(
        'POST',
        '/api/v1/templates',
        {
          name: 'welcome_back',
          language: 'en_US',
          category: 'Marketing',
          body_text: 'Welcome {{1}}',
          sample_values: { body: ['Ada'] },
        },
        asKeyA
      )
    );
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(h.meta.sends.map((s) => s.fn)).toEqual(['submitMessageTemplate']);
    expect(h.meta.sends[0].args.wabaId).toBe('waba-a');

    const row = h.db
      .rows('message_templates')
      .find((t) => t.name === 'welcome_back')!;
    expect(row.account_id).toBe(A);
    expectNoBIds(body);
    expectBUnchanged(before);
  });

  it("POST /templates/sync rewrites A's catalogue only", async () => {
    const before = h.db.snapshot(B);
    // Meta devuelve la MISMA (name, language) que las dos cuentas tienen.
    metaCatalog([
      {
        id: 'meta-tpl-a',
        name: 'promo',
        language: 'en_US',
        status: 'PAUSED',
        category: 'MARKETING',
        components: [{ type: 'BODY', text: 'Hello {{1}} from meta' }],
      },
    ]);

    const res = await v1TemplatesSync.POST(
      req('POST', '/api/v1/templates/sync', undefined, asKeyA)
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ synced: 1, created: 0, updated: 1 });
    // El cambio de estado se emitió, y bajo la cuenta de la clave.
    expect(h.webhookEvents).toEqual([
      { accountId: A, event: 'template.status_updated' },
    ]);
    expect(body.data.status_changes[0].template_id).toBe(TPL_A);
    expectNoBIds(body);
    expectBUnchanged(before);
  });
});

// ============================================================
// /api/platform/plans (s9.3) — the price list is global, so the leak to
// guard against is not A↔B but tenant → catalogue: an owner must not be
// able to write `plans` (nor read the PayPal history) through the
// operator's routes. And an operator's writes must not move any
// company's rows.
// ============================================================

const NEW_PLAN = {
  id: 'plus',
  name: 'Plus',
  price_usd_month: 49,
  price_usd_year: null,
  limits: {
    operators: 5,
    contacts: 5000,
    messages_out: 5000,
    ai_replies: 1000,
    broadcast_recipients: 5000,
    knowledge_documents: 20,
    numbers: 1,
    retention_months: null,
  },
  features: ['ai_autoreply'],
};

describe('/api/platform/plans (catalogue writes, service role)', () => {
  it('403s the owner of account A on every plan route, and writes nothing', async () => {
    const plansBefore = JSON.stringify(h.db.rows('plans'));
    const params = { params: Promise.resolve({ id: 'pro' }) };

    const responses = [
      await platformPlans.GET(),
      await platformPlans.POST(req('POST', '/api/platform/plans', NEW_PLAN)),
      await platformPlanById.PATCH(
        req('PATCH', '/api/platform/plans/pro', { price_usd_month: 1 }),
        params
      ),
      await platformPlanSync.POST(
        req('POST', '/api/platform/plans/pro/sync', { cycle: 'month' }),
        params
      ),
    ];

    expect(responses.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    expect(JSON.stringify(h.db.rows('plans'))).toBe(plansBefore);
    expect(h.db.rows('plan_provider_history')).toEqual([]);
    // The guard ran first: nothing but the caller's own platform_admins
    // lookup reached the service role.
    expect(
      h.db.log
        .filter((e) => e.rls === null)
        .every((e) => e.table === 'platform_admins')
    ).toBe(true);
  });

  it("an operator's catalogue edits move nothing of either company", async () => {
    makePlatformAdmin(USER_A);
    extraWaivers.push(
      {
        table: 'plans',
        op: 'insert',
        reason:
          'Creating a plan from the operator panel (s9.3): `plans` is the ' +
          'global catalogue with no account_id; the route is behind ' +
          'requirePlatformAdmin().',
      },
      {
        table: 'plans',
        op: 'update',
        by: ['id'],
        reason: 'Editing one plan by its id from the operator panel (s9.3).',
      },
      {
        table: 'plan_provider_history',
        op: 'select',
        by: ['plan_id'],
        reason:
          'PayPal ids of one plan (070): catalogue data, no account_id, ' +
          'keyed by the plan id.',
      }
    );
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const created = await platformPlans.POST(
      req('POST', '/api/platform/plans', NEW_PLAN)
    );
    expect(created.status).toBe(201);
    const edited = await platformPlanById.PATCH(
      req('PATCH', '/api/platform/plans/plus', { is_public: false }),
      { params: Promise.resolve({ id: 'plus' }) }
    );
    expect(edited.status).toBe(200);

    expect(h.db.snapshot(A)).toEqual(beforeA);
    expect(h.db.snapshot(B)).toEqual(beforeB);
    const body = JSON.stringify(await edited.json());
    expectNoBIds(JSON.parse(body));
  });
});

// ---------------------------------------------------------------------------
// /api/onboarding/company (s9.6) — the owner writes their OWN company
// profile with the session client, and the service-role reads and the
// onboarding stamp of `loadOnboardingState` are scoped by the account id.
// ---------------------------------------------------------------------------
describe('/api/onboarding/company (s9.6)', () => {
  const PROFILE = {
    name: 'Company A, renamed',
    country: 'DO',
    phone: '+1 809 555 0101',
    industry: 'retail',
    teamSize: '6-20',
  };

  it('saves the profile of A and stamps A only — B untouched, even when the body names B', async () => {
    const beforeB = h.db.snapshot(B);

    const res = await onboardingCompany.POST(
      req('POST', '/api/onboarding/company', {
        ...PROFILE,
        accountId: B,
        id: B,
      })
    );
    expect(res.status).toBe(200);
    // A pays (the fixture's active PayPal row): step 1 was all it lacked.
    expect(await res.json()).toEqual({ step: 'done' });

    const a = h.db.rows('accounts').find((r) => r.id === A)!;
    expect(a).toMatchObject({
      name: 'Company A, renamed',
      country: 'DO',
      phone: '+1 809 555 0101',
      industry: 'retail',
      team_size: '6-20',
    });
    expect(a.onboarding_completed_at).toEqual(expect.any(String));
    expectBUnchanged(beforeB);
  });

  it('lets an INCOMPLETE A save its profile, without stamping it and without touching B', async () => {
    const subA = h.db.rows('subscriptions').find((r) => r.account_id === A)!;
    subA.status = 'incomplete';
    subA.provider_subscription_id = null;
    const beforeB = h.db.snapshot(B);

    const res = await onboardingCompany.POST(
      req('POST', '/api/onboarding/company', PROFILE)
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ step: 'plan' });
    const a = h.db.rows('accounts').find((r) => r.id === A)!;
    expect(a.country).toBe('DO');
    expect(a.onboarding_completed_at ?? null).toBeNull();
    expectBUnchanged(beforeB);
  });

  it('403s an agent of A and writes nothing anywhere', async () => {
    const profileA = h.db.rows('profiles').find((p) => p.user_id === USER_A)!;
    profileA.account_role = 'agent';
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);

    const res = await onboardingCompany.POST(
      req('POST', '/api/onboarding/company', PROFILE)
    );
    expect(res.status).toBe(403);
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });
});

// ============================================================
// s10.4 — statements at the cut-off (migration 078). B's statement is
// seeded FIRST, with the same period as A's, so an unscoped lookup by
// period or a `.single()` lands on B.
// ============================================================

describe('statements (s10.4, service role)', () => {
  const ST_A = 'aaaaaaaa-5555-4000-8000-000000000001';
  const ST_B = 'bbbbbbbb-5555-4000-8000-000000000002';
  const PERIOD_END = '2026-11-01T00:00:00.000Z';
  const PRICING = {
    included_messages: 7000,
    fee_usd: 1036,
    overage: {
      service: { multiplier: 2.5 },
      utility: { multiplier: 2.5 },
      marketing: { multiplier: 2.5 },
      authentication: { multiplier: 2.5 },
      authentication_international: { multiplier: 2.5 },
    },
  };

  function statementRow(id: string, accountId: string, tag: string) {
    return {
      id,
      account_id: accountId,
      period_start: '2026-10-01T00:00:00.000Z',
      period_end: PERIOD_END,
      plan_fee_usd: 1036,
      usage_charge_usd: 33.9,
      total_usd: 1069.9,
      meta_cost_usd: 520.26,
      included_messages: 7000,
      messages_total: 8200,
      overage_messages: 1200,
      usage: {
        version: 1,
        lines: [
          {
            whatsapp_config_id: `cfg-${tag}`,
            number: `+1 809 ${tag}`,
            category: 'service',
            market: 'rest_of_latam',
            meta_rate_usd: 0.0113,
            unit_price_usd: 0.02825,
            delivered: 1200,
            billable: 200,
            included: 0,
            overage: 1200,
            meta_cost_usd: 2.26,
            charge_usd: 33.9,
          },
        ],
        uncategorized: { total: 0, by_category: {} },
      },
      status: 'issued',
      issued_at: PERIOD_END,
      due_at: '2026-11-04T00:00:00.000Z',
      paid_at: null,
      paid_reference: `ref-${tag}`,
      paid_note: null,
    };
  }

  function seedStatements() {
    h.db.rows('statements').push(statementRow(ST_B, B, 'B'));
    h.db.rows('statements').push(statementRow(ST_A, A, 'A'));
  }

  function claim(sid: string, body: unknown = { note: 'transferí ayer' }) {
    return billingStatementClaim.POST(
      req('POST', `/api/billing/statements/${sid}/claim-paid`, body),
      params({ sid })
    );
  }

  it("GET /api/billing/statements: A's statements only, without what is internal", async () => {
    seedStatements();
    const beforeB = h.db.snapshot(B);
    const res = await billingStatements.GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expectNoBIds(body);
    expect(body.statements.map((s: { id: string }) => s.id)).toEqual([ST_A]);
    const text = JSON.stringify(body);
    for (const secret of ['billable', 'meta_rate', 'meta_cost', 'ref-A']) {
      expect(text).not.toContain(secret);
    }
    expectBUnchanged(beforeB);
  });

  it("«Ya pagué» on B's statement as A is a 404, and B is untouched", async () => {
    seedStatements();
    const beforeB = h.db.snapshot(B);
    const res = await claim(ST_B);
    expect(res.status).toBe(404);
    expectNoBIds(await res.json());
    expectBUnchanged(beforeB);
  });

  it("«Ya pagué» on A's statement leaves the note and changes nothing else", async () => {
    seedStatements();
    const beforeB = h.db.snapshot(B);
    const res = await claim(ST_A);
    expect(res.status).toBe(200);
    const st = h.db.rows('statements').find((r) => r.id === ST_A)!;
    expect(st).toMatchObject({
      status: 'issued',
      claimed_by: USER_A,
      claim_note: 'transferí ayer',
      paid_at: null,
    });
    expect(typeof st.claimed_paid_at).toBe('string');
    expect(
      h.db.rows('subscriptions').find((r) => r.account_id === A)
    ).toMatchObject({ status: 'active' });
    expectBUnchanged(beforeB);
  });

  it('403s an agent of A on both, and writes nothing', async () => {
    seedStatements();
    const profileA = h.db.rows('profiles').find((p) => p.user_id === USER_A)!;
    profileA.account_role = 'agent';
    const beforeA = h.db.snapshot(A);
    expect((await billingStatements.GET()).status).toBe(403);
    expect((await claim(ST_A)).status).toBe(403);
    expect(h.db.snapshot(A)).toEqual(beforeA);
  });

  it('403s the owner of A on the operator routes, and moves nothing', async () => {
    seedStatements();
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const list = await platformStatements.GET(
      req('GET', `/api/platform/accounts/${TPL_A}/statements`),
      params({ id: TPL_A })
    );
    expect(list.status).toBe(403);
    const confirm = await platformStatementConfirm.POST(
      req(
        'POST',
        `/api/platform/accounts/${TPL_A}/statements/${ST_A}/confirm`,
        {}
      ),
      params({ id: TPL_A, sid: ST_A })
    );
    expect(confirm.status).toBe(403);
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });

  it('the cron bills the managed company it is due for — A — and leaves B as it was', async () => {
    vi.stubEnv('BILLING_CRON_SECRET', 'billing-secret');
    extraWaivers = [
      {
        table: 'subscriptions',
        op: 'select',
        by: ['meta_billing', 'statement_period_end'],
        reason:
          'The cut-off sweep (GET /api/billing/cron) lists every managed ' +
          'subscription whose period ended, across accounts by design; ' +
          'every read and write after it is filtered by the account of ' +
          'the row.',
      },
      {
        table: 'meta_rates',
        op: 'select',
        by: [],
        reason: "Meta's rate card is global (076): no account_id column.",
      },
      {
        table: 'meta_market_countries',
        op: 'select',
        by: [],
        reason: 'The country → market table is global (076).',
      },
      {
        table: 'subscriptions',
        op: 'select',
        by: ['meta_billing'],
        reason:
          'The reconciliation sweep of the same cron (s10.7) lists the ' +
          'managed subscriptions across accounts by design; the numbers ' +
          'it reads next are filtered by those account ids and every ' +
          'snapshot read and write by the account being processed.',
      },
    ];
    // s10.7: the same run asks Graph for A's pricing_analytics. Mocked:
    // no test reaches the network.
    const graph = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ pricing_analytics: { data: [{ data_points: [] }] } })
        )
    );
    vi.stubGlobal('fetch', graph);
    try {
      h.db.rows('meta_spend_snapshots');
      const subA = h.db.rows('subscriptions').find((r) => r.account_id === A)!;
      Object.assign(subA, {
        plan_id: 'gestionado',
        provider: 'manual',
        payment_method: 'manual',
        meta_billing: 'managed',
        meta_pricing: PRICING,
        current_period_end: '2026-01-01T00:00:00.000Z',
        statement_period_end: '2026-01-01T00:00:00.000Z',
      });
      // B delivered too — none of it may end up on A's statement.
      h.db.rows('message_charges').push(
        {
          id: 'mc-b',
          account_id: B,
          wamid: 'wamid.b',
          whatsapp_config_id: 'cfg-B',
          recipient_phone: '18095550000',
          pricing_category: 'marketing',
          pricing_billable: true,
          status: 'delivered',
          delivered_at: '2025-12-15T00:00:00.000Z',
        },
        {
          id: 'mc-a',
          account_id: A,
          wamid: 'wamid.a',
          whatsapp_config_id: 'cfg-A',
          recipient_phone: '18095550000',
          pricing_category: 'marketing',
          pricing_billable: true,
          status: 'delivered',
          delivered_at: '2025-12-16T00:00:00.000Z',
        }
      );
      h.db.rows('meta_rates').push({
        market: 'rest_of_latam',
        category: 'marketing',
        usd_per_message: '0.07400',
        effective_from: '2025-01-01',
      });
      h.db.rows('meta_market_countries').push({
        country_code: 'DO',
        market: 'rest_of_latam',
      });
      h.db.rows('statements');
      const beforeB = h.db.snapshot(B);

      const res = await billingCron.GET(
        req('GET', '/api/billing/cron', undefined, {
          'x-cron-secret': 'billing-secret',
        })
      );
      expect(res.status).toBe(200);
      expectNoBIds(await res.json());
      const issued = h.db.rows('statements');
      expect(issued).toHaveLength(1);
      expect(issued[0]).toMatchObject({ account_id: A, messages_total: 1 });
      expect(subA).toMatchObject({ status: 'past_due' });
      // Only A's WABA was asked, and only A got a snapshot.
      expect(graph).toHaveBeenCalledTimes(1);
      for (const [url] of graph.mock.calls as unknown as [string][]) {
        expect(url).not.toContain('waba-b');
      }
      for (const row of h.db.rows('meta_spend_snapshots')) {
        expect(row.account_id).toBe(A);
      }
      expectBUnchanged(beforeB);
    } finally {
      // Even if an assertion above fails, the mock does not leak.
      vi.unstubAllGlobals();
    }
  });
});

// ============================================================
// p11.7 — billing emails from GET /api/billing/cron (migration 083). A
// and B sit on the same quota threshold and each has a statement issued
// an hour ago; B's rows are seeded first, so an unscoped recipient or
// log lookup would land on B.
// ============================================================

describe('billing emails (p11.7, service role, cron)', () => {
  const ST_A = 'aaaaaaaa-7777-4000-8000-000000000001';
  const ST_B = 'bbbbbbbb-7777-4000-8000-000000000002';

  it("every email carries only its own account's addresses and data, and every log row its account_id", async () => {
    vi.stubEnv('BILLING_CRON_SECRET', 'billing-secret');
    vi.stubEnv('EMAIL_API_URL', '');
    vi.stubEnv('EMAIL_API_KEY', '');
    vi.stubEnv('EMAIL_FROM', '');
    vi.stubEnv('EMAIL_PROVIDER', 'console');
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', 'es');
    extraWaivers = [
      {
        table: 'subscriptions',
        op: 'select',
        by: ['meta_billing', 'statement_period_end'],
        reason:
          'The cut-off sweep (GET /api/billing/cron) lists every managed ' +
          'subscription whose period ended, across accounts by design.',
      },
      {
        table: 'whatsapp_config',
        op: 'select',
        by: ['status'],
        reason:
          'The billing-email sweep (p11.7) lists the connected numbers of ' +
          'every account: it is where each account of the pass comes from. ' +
          'Read-only; every query after it is filtered by the account of ' +
          'the row.',
      },
      {
        table: 'statements',
        op: 'select',
        by: ['status', 'issued_at'],
        reason:
          'The billing-email sweep (p11.7) lists the statements issued in ' +
          'the last days across accounts. Read-only; each event carries ' +
          'the account_id of its row and everything after it is scoped.',
      },
      {
        table: 'subscriptions',
        op: 'select',
        by: ['meta_billing'],
        reason:
          'The reconciliation sweep of the same cron (s10.7) lists the ' +
          'managed subscriptions across accounts by design; everything ' +
          'it reads next is filtered by the account being processed.',
      },
    ];
    // s10.7: the same run asks Graph for pricing_analytics. Mocked: no
    // test reaches the network.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              pricing_analytics: { data: [{ data_points: [] }] },
            })
          )
      )
    );

    const now = Date.now();
    const hourAgo = new Date(now - 3600_000).toISOString();
    for (const [acc, tag, total] of [
      [B, 'b', 222.22],
      [A, 'a', 111.11],
    ] as const) {
      const p = h.db.rows('profiles').find((r) => r.account_id === acc)!;
      p.email = `owner-${tag}@${tag}.test`;
      h.db.rows('statements').push({
        id: acc === A ? ST_A : ST_B,
        account_id: acc,
        period_start: new Date(now - 31 * 86400_000).toISOString(),
        period_end: new Date(now - 2 * 3600_000).toISOString(),
        total_usd: total,
        status: 'issued',
        issued_at: hourAgo,
        due_at: new Date(now + 3 * 86400_000).toISOString(),
        paid_at: null,
      });
    }
    // Both numbers on the same threshold.
    h.db.rpcHandlers.service_quota_usage = (args) => [
      {
        whatsapp_config_id: args.p_account_id === A ? 'cfg-a' : 'cfg-b',
        used: 850,
        billable: 0,
      },
    ];
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const beforeB = h.db.snapshot(B);

    const res = await billingCron.GET(
      req('GET', '/api/billing/cron', undefined, {
        'x-cron-secret': 'billing-secret',
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.emails).toMatchObject({ enabled: true, sent: 4, errors: 0 });

    const log = h.db.rows('notification_emails');
    expect(log.map((r) => `${r.account_id}|${r.kind}|${r.ref}`).sort()).toEqual(
      [
        `${A}|service_quota_80|cfg-a:${new Date(now).toISOString().slice(0, 7)}`,
        `${A}|statement_issued|${ST_A}`,
        `${B}|service_quota_80|cfg-b:${new Date(now).toISOString().slice(0, 7)}`,
        `${B}|statement_issued|${ST_B}`,
      ].sort()
    );
    expect(info).toHaveBeenCalledTimes(4);

    // What each provider call carried: the console provider logs no
    // addresses, so the recipients and the text are checked on the
    // rendered emails through the log rows and the subjects.
    const lines = info.mock.calls.map((c) => String(c[0]));
    const quotaLines = lines.filter((l) => l.includes('service_quota_80'));
    expect(quotaLines).toHaveLength(2);
    for (const l of lines) expect(l).toContain('1 recipient');

    // No row of A points at B's number or statement, and the other way.
    for (const r of log) {
      const ref = String(r.ref);
      if (r.account_id === A) {
        expect(ref.includes('cfg-b') || ref === ST_B).toBe(false);
      } else {
        expect(ref.includes('cfg-a') || ref === ST_A).toBe(false);
      }
    }
    // Writes by the email sweep are scoped like every other write.
    const emailWrites = h.db.log.filter(
      (e) => e.table === 'notification_emails' && e.op !== 'select'
    );
    for (const w of emailWrites) {
      if (w.op === 'update') {
        expect(w.filters.some((f) => f.column === 'account_id')).toBe(true);
      } else {
        for (const row of w.payload ?? []) {
          expect([A, B]).toContain(row.account_id);
        }
      }
    }
    // Only notification_emails was written for B: its snapshot is the
    // same once those rows are left out.
    const afterB = h.db.snapshot(B);
    delete (afterB as Record<string, unknown>).notification_emails;
    delete (beforeB as Record<string, unknown>).notification_emails;
    expect(afterB).toEqual(beforeB);
  });

  it("A's email goes to A's owner only and names A's data (rendered, not the console line)", async () => {
    const { sweepBillingEmails } = await import('@/lib/billing/billing-emails');
    extraWaivers = [
      {
        table: 'whatsapp_config',
        op: 'select',
        by: ['status'],
        reason:
          'Billing-email sweep (p11.7): connected numbers of every account.',
      },
      {
        table: 'statements',
        op: 'select',
        by: ['status', 'issued_at'],
        reason:
          'Billing-email sweep (p11.7): recent statements of every account.',
      },
    ];
    const now = Date.parse('2026-10-20T12:00:00.000Z');
    for (const [acc, tag, total] of [
      [B, 'b', 222.22],
      [A, 'a', 111.11],
    ] as const) {
      const p = h.db.rows('profiles').find((r) => r.account_id === acc)!;
      p.email = `owner-${tag}@${tag}.test`;
      h.db.rows('statements').push({
        id: acc === A ? ST_A : ST_B,
        account_id: acc,
        period_start: '2026-09-01T00:00:00.000Z',
        period_end:
          acc === A ? '2026-10-01T00:00:00.000Z' : '2026-10-02T00:00:00.000Z',
        total_usd: total,
        status: 'issued',
        issued_at: new Date(now - 3600_000).toISOString(),
        due_at: '2026-10-23T00:00:00.000Z',
        paid_at: null,
      });
    }
    h.db.rpcHandlers.service_quota_usage = (args) => [
      {
        whatsapp_config_id: args.p_account_id === A ? 'cfg-a' : 'cfg-b',
        used: 900,
        billable: 0,
      },
    ];
    const sent: {
      to: string[];
      subject: string;
      text: string;
      kind: string;
    }[] = [];
    await sweepBillingEmails(h.db.admin as never, {
      nowMs: now,
      locale: 'es',
      siteUrl: null,
      resolution: {
        reason: null,
        provider: {
          name: 'console',
          send: async (m) => {
            sent.push(m);
            return { ok: true };
          },
        },
      },
    });
    expect(sent).toHaveLength(4);
    for (const m of sent) {
      const isA = m.to.includes('owner-a@a.test');
      expect(m.to).toEqual([isA ? 'owner-a@a.test' : 'owner-b@b.test']);
      const all = `${m.subject}\n${m.text}`;
      if (isA) {
        expect(all).not.toMatch(/222,22|pn-b|owner-b|2 de octubre/);
      } else {
        expect(all).not.toMatch(
          /111,11|pn-a|owner-a|1 de octubre de 2026 está/
        );
      }
    }
    const aStatement = sent.find(
      (m) => m.kind === 'statement_issued' && m.to.includes('owner-a@a.test')
    )!;
    expect(aStatement.text).toContain('US$ 111,11');
    const aQuota = sent.find(
      (m) => m.kind === 'service_quota_80' && m.to.includes('owner-a@a.test')
    )!;
    expect(aQuota.subject).toContain('pn-a');
  });
});

describe('Meta usage (s10.5, service role)', () => {
  const PRICING = {
    included_messages: 7000,
    fee_usd: 1036,
    overage: {
      service: { multiplier: 2.5 },
      utility: { multiplier: 2.5 },
      marketing: { multiplier: 2.5 },
      authentication: { multiplier: 2.5 },
      authentication_international: { multiplier: 2.5 },
    },
  };
  const RATE_WAIVERS: ScopeWaiver[] = [
    {
      table: 'meta_rates',
      op: 'select',
      by: [],
      reason: "Meta's rate card is global (076): no account_id column.",
    },
    {
      table: 'meta_market_countries',
      op: 'select',
      by: [],
      reason: 'The country → market table is global (076).',
    },
  ];

  function charge(id: string, accountId: string, cfg: string, n: number) {
    return Array.from({ length: n }, (_, i) => ({
      id: `${id}-${i}`,
      account_id: accountId,
      wamid: `wamid.${id}.${i}`,
      whatsapp_config_id: cfg,
      recipient_phone: '18095550000',
      pricing_category: 'marketing',
      pricing_billable: true,
      status: 'delivered',
      delivered_at: new Date(Date.now() - 60_000 - i * 1000).toISOString(),
    }));
  }

  beforeEach(() => {
    extraWaivers = [...RATE_WAIVERS];
    h.db.rows('meta_rates').push({
      market: 'rest_of_latam',
      category: 'marketing',
      usd_per_message: '0.07400',
      effective_from: '2025-01-01',
    });
    h.db.rows('meta_market_countries').push({
      country_code: 'DO',
      market: 'rest_of_latam',
    });
    h.db.rows('statements');
    // B is busy: its deliveries and its quota must never reach A.
    h.db.rows('message_charges').push(...charge('mc-b', B, 'cfg-b', 50));
    h.db.rpcHandlers.service_quota_usage = (args) =>
      args.p_account_id === B
        ? [{ whatsapp_config_id: 'cfg-b', used: 990, billable: 5 }]
        : [];
  });

  it("direct: A sees its own number and cost, never B's quota or charges", async () => {
    h.db.rows('message_charges').push(...charge('mc-a', A, 'cfg-a', 2));
    const beforeB = h.db.snapshot(B);
    const res = await billingMetaUsage.GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expectNoBIds(body);
    expect(body.numbers).toEqual([
      expect.objectContaining({ id: 'cfg-a', used: 0, alert: null }),
    ]);
    expect(body.metaCost).toMatchObject({ totalUsd: 0.15 });
    const calls = h.db.log.filter((e) => e.table === 'rpc:service_quota_usage');
    expect(calls.map((c) => c.args?.p_account_id)).toEqual([A]);
    expectBUnchanged(beforeB);
  });

  it("managed: A's cycle counts A's deliveries only", async () => {
    Object.assign(
      h.db.rows('subscriptions').find((r) => r.account_id === A)!,
      {
        plan_id: 'gestionado',
        provider: 'manual',
        payment_method: 'manual',
        meta_billing: 'managed',
        meta_pricing: PRICING,
        statement_period_end: new Date(Date.now() + 86_400_000).toISOString(),
      }
    );
    h.db.rows('message_charges').push(...charge('mc-a', A, 'cfg-a', 3));
    const beforeB = h.db.snapshot(B);
    const res = await billingMetaUsage.GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expectNoBIds(body);
    expect(body).toMatchObject({ metaBilling: 'managed', packageUsed: 3 });
    expectBUnchanged(beforeB);
  });

  it("broadcast estimate: B's number as A is a 404; A's package ignores B", async () => {
    const beforeB = h.db.snapshot(B);
    const foreign = await billingBroadcastEstimate.GET(
      req(
        'GET',
        '/api/billing/broadcast-estimate?recipients=5&whatsappConfigId=cfg-b'
      )
    );
    expect(foreign.status).toBe(404);
    expectNoBIds(await foreign.json());

    Object.assign(
      h.db.rows('subscriptions').find((r) => r.account_id === A)!,
      {
        meta_billing: 'managed',
        meta_pricing: { ...PRICING, included_messages: 10 },
        payment_method: 'manual',
        provider: 'manual',
        statement_period_end: new Date(Date.now() + 86_400_000).toISOString(),
      }
    );
    const own = await billingBroadcastEstimate.GET(
      req('GET', '/api/billing/broadcast-estimate?recipients=5')
    );
    expect(own.status).toBe(200);
    const body = await own.json();
    expectNoBIds(body);
    // B's 50 deliveries would have spent A's 10 included.
    expect(body).toMatchObject({ remaining: 10, inPackage: 5, overage: 0 });
    expectBUnchanged(beforeB);
  });
});

// ---------------------------------------------------------------------------
// Integraciones (n13.1, R31). El catálogo (`integrations`,
// `integration_operations`) es global; `account_integrations` e
// `integration_calls` son de la cuenta. B activa `health` ANTES que A y con
// otra credencial: una lectura de la activación sin `account_id` caería en
// la fila de B.
// ---------------------------------------------------------------------------
describe('integrations (n13.1, service role)', () => {
  const HEALTH = '9a000000-0000-4000-8000-0000000000aa';
  const OP_LIST = '9b000000-0000-4000-8000-0000000000aa';
  const CRED_A = 'integration-credential-of-A-1111';
  const CRED_B = 'integration-credential-of-B-2222';

  function seedIntegrations(): void {
    // `pro` trae la feature para que activar y probar pasen el plan.
    (h.db.rows('plans')[0].features as string[]).push('integrations');
    h.db.rows('integrations').push({
      id: HEALTH,
      slug: 'health',
      name: 'Cabbity Health',
      description: null,
      logo_url: null,
      // TEST-NET-3: literal público para `isDeliverableUrl` sin DNS; el
      // `fetch` está simulado, no sale nada a la red.
      base_url: 'https://203.0.113.10/api/v1',
      auth_scheme: 'bearer',
      auth_header_name: null,
      credential_help: null,
      test_path: '/me',
      is_active: true,
      sort_order: 1,
    });
    h.db.rows('integration_operations').push({
      id: OP_LIST,
      integration_id: HEALTH,
      key: 'list_doctors',
      name: 'Listar doctores',
      description: 'Lista',
      method: 'GET',
      path: '/doctors',
      params: [],
      outputs: [],
      response_description: null,
      is_active: true,
      sort_order: 1,
    });
    h.db.rows('account_integrations').push(
      {
        id: 'ai-b',
        account_id: B,
        integration_id: HEALTH,
        is_enabled: true,
        credential: encrypt(CRED_B),
        credential_last4: '2222',
        enabled_by: USER_B,
        enabled_at: OLDER,
        last_tested_at: null,
        last_test_status: null,
      },
      {
        id: 'ai-a',
        account_id: A,
        integration_id: HEALTH,
        is_enabled: true,
        credential: encrypt(CRED_A),
        credential_last4: '1111',
        enabled_by: USER_A,
        enabled_at: PAST,
        last_tested_at: null,
        last_test_status: null,
      }
    );
    h.db.rows('integration_calls').push({
      id: 'call-b',
      account_id: B,
      integration_id: HEALTH,
      operation_key: null,
      source: 'test',
      outcome: 'ok',
      status_code: 200,
      latency_ms: 10,
    });
  }

  const remote = () =>
    vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );

  beforeEach(() => {
    seedIntegrations();
    extraWaivers.push(
      {
        table: 'integrations',
        op: 'select',
        reason:
          'Catálogo global de integraciones (091): sin account_id. Se lee ' +
          'por id, por slug o entero (el listado de Ajustes filtra en ' +
          'proceso por activo / activado por ESTA cuenta, cuya activación ' +
          'sí se lee con account_id).',
      },
      {
        table: 'integrations',
        op: 'insert',
        reason:
          'Alta en el catálogo desde el panel, detrás de requirePlatformAdmin().',
      },
      {
        table: 'integrations',
        op: 'update',
        by: ['id'],
        reason:
          'Edición de una integración del catálogo por id, desde el panel.',
      },
      {
        table: 'integration_operations',
        op: 'select',
        by: ['integration_id'],
        reason:
          'Operaciones de una integración del catálogo: hija de `integrations`, ' +
          'sin account_id.',
      },
      {
        table: 'integration_operations',
        op: 'insert',
        reason: 'Alta de una operación del catálogo desde el panel.',
      },
      {
        table: 'integration_operations',
        op: 'update',
        by: ['integration_id', 'id'],
        reason: 'Edición de una operación del catálogo, desde el panel.',
      },
      {
        table: 'account_integrations',
        op: 'select',
        by: ['is_enabled'],
        reason:
          'Solo GET /api/platform/integrations: recuento de cuentas por ' +
          'integración para el operador; devuelve ids de integración, ningún ' +
          'dato de cuenta.',
      },
      {
        table: 'account_integrations',
        op: 'select',
        by: ['integration_id', 'is_enabled'],
        reason:
          'PATCH de plataforma que cambia a dónde viaja la credencial: ' +
          'recuento (head) de cuentas con la integración activada, para ' +
          'pedir confirmación. No devuelve filas.',
      },
      {
        table: 'account_integrations',
        op: 'update',
        by: ['integration_id', 'is_enabled'],
        reason:
          'Confirmado por el operador (reset_activations): desactiva la ' +
          'integración en TODAS las cuentas y borra sus credenciales antes ' +
          'de mandarlas a otro origen. Cruza cuentas a propósito y solo ' +
          'apaga y borra, nunca escribe un secreto.',
      }
    );
  });

  it('(1) GET as A shows A state only: last4 of A, nothing of B', async () => {
    const res = await accountIntegrations.GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expectNoBIds(body);
    const raw = JSON.stringify(body);
    expect(raw).toContain('"credentialLast4":"1111"');
    expect(raw).not.toContain('2222');
    expect(raw).not.toContain(CRED_A);
    expect(raw).not.toContain('"credential"');
  });

  it('(2) PUT as A changes only the row of A', async () => {
    const beforeB = h.db.snapshot(B);
    const res = await accountIntegrationById.PUT(
      req('PUT', `/api/account/integrations/${HEALTH}`, {
        credential: 'new-credential-of-A-3333',
      }),
      params({ integrationId: HEALTH })
    );
    expect(res.status).toBe(200);
    expectNoBIds(await res.json());
    expectBUnchanged(beforeB);
    const rows = h.db.rows('account_integrations');
    expect(rows.filter((r) => r.account_id === A)).toHaveLength(1);
    expect(rows.find((r) => r.account_id === A)!.credential_last4).toBe('3333');
  });

  it('(3) DELETE as A deactivates A only', async () => {
    const beforeB = h.db.snapshot(B);
    const res = await accountIntegrationById.DELETE(
      req('DELETE', `/api/account/integrations/${HEALTH}`),
      params({ integrationId: HEALTH })
    );
    expect(res.status).toBe(200);
    expectBUnchanged(beforeB);
    expect(
      h.db.rows('account_integrations').find((r) => r.id === 'ai-a')
    ).toMatchObject({
      is_enabled: false,
      credential: null,
    });
  });

  it('(4) POST test as A sends the credential of A and logs for A', async () => {
    const beforeB = h.db.snapshot(B);
    const fetchSpy = remote();
    vi.stubGlobal('fetch', fetchSpy);
    const res = await accountIntegrationTest.POST(
      req('POST', `/api/account/integrations/${HEALTH}/test`),
      params({ integrationId: HEALTH })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: 'ok' });
    const init = (fetchSpy.mock.calls[0] as unknown[])[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${CRED_A}`
    );
    expectBUnchanged(beforeB);
    const mine = h.db
      .rows('integration_calls')
      .filter((r) => r.account_id === A);
    expect(mine).toHaveLength(1);
  });

  it('(5) executeIntegrationOperation for A uses the credential of A', async () => {
    const beforeB = h.db.snapshot(B);
    const fetchSpy = remote();
    const result = await executeIntegrationOperation(
      h.db.admin as never,
      {
        accountId: A,
        integrationSlug: 'health',
        operationKey: 'list_doctors',
        params: {},
        source: 'flow',
      },
      { fetch: fetchSpy as unknown as typeof fetch }
    );
    expect(result).toMatchObject({ ok: true, status: 200 });
    const init = (fetchSpy.mock.calls[0] as unknown[])[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${CRED_A}`
    );
    expectBUnchanged(beforeB);
    expect(
      h.db.rows('integration_calls').filter((r) => r.account_id === A)
    ).toMatchObject([{ operation_key: 'list_doctors', outcome: 'ok' }]);
  });

  it('(6) the platform routes 403 the owner of A and write nothing', async () => {
    const tables = () =>
      JSON.stringify([
        h.db.rows('integrations'),
        h.db.rows('integration_operations'),
        h.db.rows('account_integrations'),
      ]);
    const before = tables();
    const byId = params({ id: HEALTH });
    const responses = [
      await platformIntegrations.GET(),
      await platformIntegrations.POST(
        req('POST', '/api/platform/integrations', {
          slug: 'evil',
          name: 'Evil',
          base_url: 'https://203.0.113.11',
          auth_scheme: 'bearer',
          test_path: '/',
        })
      ),
      await platformIntegrationById.GET(req('GET', '/x'), byId),
      await platformIntegrationById.PATCH(
        req('PATCH', '/x', { is_active: false }),
        byId
      ),
      await platformIntegrationOps.POST(
        req('POST', '/x', {
          key: 'x_op',
          name: 'X',
          description: 'X',
          method: 'GET',
          path: '/x',
        }),
        byId
      ),
      await platformIntegrationOpById.PATCH(
        req('PATCH', '/x', { is_active: false }),
        params({ id: HEALTH, opId: OP_LIST })
      ),
    ];
    expect(responses.map((r) => r.status)).toEqual([
      403, 403, 403, 403, 403, 403,
    ]);
    expect(tables()).toBe(before);
    expect(
      h.db.log
        .filter((e) => e.rls === null)
        .every((e) => e.table === 'platform_admins')
    ).toBe(true);
  });

  // n13.3 (R28–R30, design §11): las herramientas de IA. B tiene la misma
  // integración activada, con otra credencial, y también «usar en IA».
  const aiRow = (id: string) =>
    h.db.rows('account_integrations').find((r) => r.id === id)!;

  it('(7, n13.3 a) the toolset of each account comes from its own activation only', async () => {
    aiRow('ai-a').ai_enabled = true;
    aiRow('ai-a').ai_instructions = 'Instrucciones de A';
    aiRow('ai-b').ai_enabled = false;
    aiRow('ai-b').ai_instructions = 'Instrucciones de B';
    const beforeB = h.db.snapshot(B);

    const forB = await loadAiToolset(h.db.admin as never, B, {
      mode: 'auto_reply',
    });
    expect(forB.tools).toEqual([]);

    const forA = await loadAiToolset(h.db.admin as never, A, {
      mode: 'auto_reply',
    });
    expect(forA.tools.map((t) => t.name)).toEqual(['health__list_doctors']);
    expect(JSON.stringify(forA)).not.toContain('Instrucciones de B');
    expect(forA.integrations[0].instructions).toBe('Instrucciones de A');
    expectBUnchanged(beforeB);
    expect(
      h.db.log.filter(
        (e) => e.table === 'account_integrations' && e.op === 'select'
      ).length
    ).toBeGreaterThan(0);
  });

  it('(8, n13.3 b) a tool call of A runs with the credential of A, logs for A, and keeps logs clean', async () => {
    aiRow('ai-a').ai_enabled = true;
    aiRow('ai-b').ai_enabled = true;
    const ARG = 'cedula-00112345678';
    const DATA = 'Doctora Ana Pérez';
    h.db.rows('integration_operations')[0].params = [
      {
        name: 'specialty',
        in: 'query',
        type: 'string',
        required: false,
        description: 'Especialidad',
      },
    ];
    const beforeB = h.db.snapshot(B);
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify([{ name: DATA }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );
    vi.stubGlobal('fetch', fetchSpy);
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    );

    const toolset = await loadAiToolset(h.db.admin as never, A, {
      mode: 'auto_reply',
    });
    const rounds = [
      {
        text: '',
        toolCalls: [
          { id: 'c1', name: 'health__list_doctors', args: { specialty: ARG } },
        ],
        usage: null,
        assistant: [],
      },
      { text: 'Hay una doctora.', toolCalls: [], usage: null, assistant: [] },
    ];
    const result = await runToolLoop(
      {
        config: {
          provider: 'anthropic',
          model: 'm',
          apiKey: 'sk-provider-key',
          keySource: 'account',
          systemPrompt: null,
          isActive: true,
          autoReplyEnabled: true,
          autoReplyMaxPerConversation: 3,
          handoffMode: 'queue',
          handoffAgentId: null,
          handoffMessage: null,
          embeddingsApiKey: null,
          embeddingsProvider: 'openai',
        },
        systemPrompt: 'SYS',
        messages: [{ role: 'user', content: 'doctores' }],
        toolset,
        db: h.db.admin as never,
        accountId: A,
      },
      { callProvider: async () => rounds.shift()! }
    );
    expect(result.toolsUsed).toEqual([
      { integration: 'Cabbity Health', operation: 'list_doctors', ok: true },
    ]);
    const init = (fetchSpy.mock.calls[0] as unknown[])[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${CRED_A}`
    );
    expect(JSON.stringify(fetchSpy.mock.calls)).not.toContain(CRED_B);
    expectBUnchanged(beforeB);
    expect(
      h.db.rows('integration_calls').filter((r) => r.account_id === A)
    ).toMatchObject([
      { source: 'ai', operation_key: 'list_doctors', outcome: 'ok' },
    ]);

    const logged = JSON.stringify(spies.map((sp) => sp.mock.calls));
    for (const secret of [CRED_A, CRED_B, ARG, DATA, 'sk-provider-key']) {
      expect(logged).not.toContain(secret);
    }
    spies.forEach((sp) => sp.mockRestore());
  });

  it('(9, n13.3 c) PATCH of the AI settings as A changes only the row of A', async () => {
    const beforeB = h.db.snapshot(B);
    const res = await accountIntegrationById.PATCH(
      req('PATCH', `/api/account/integrations/${HEALTH}`, {
        aiEnabled: true,
        aiInstructions: 'Solo A',
        aiTimezone: 'America/Santo_Domingo',
      }),
      params({ integrationId: HEALTH })
    );
    expect(res.status).toBe(200);
    expectNoBIds(await res.json());
    expectBUnchanged(beforeB);
    expect(aiRow('ai-a')).toMatchObject({
      ai_enabled: true,
      ai_instructions: 'Solo A',
      ai_timezone: 'America/Santo_Domingo',
    });
    expect(aiRow('ai-b').ai_enabled).toBeUndefined();
  });

  // n13.6 (A3): D3 revertida. El operador es el owner de B (su propia
  // empresa), en sesión de soporte sobre A. Todo lo que escribe cae en la
  // fila de A —la cuenta impersonada—, nada en la de B (la suya), y la
  // traza va a A sin credencial.
  it('(10, n13.6) a support session over A manages the integration of A and never touches the row of B', async () => {
    const LOG = '5e000000-0000-4000-8000-0000000000aa';
    const expiresAt = Date.now() + 30 * 60_000;
    makePlatformAdmin(USER_B);
    h.db.rows('impersonation_log').push({
      id: LOG,
      action: 'impersonation',
      account_id: A,
      actor_user_id: USER_B,
      reason: 'ticket 77: configurar Cabbity Health',
      started_at: PAST,
      expires_at: new Date(expiresAt).toISOString(),
      ended_at: null,
      ended_reason: null,
    });
    h.cookies.set(
      SUPPORT_COOKIE,
      signSupportSession({
        logId: LOG,
        actorUserId: USER_B,
        accountId: A,
        expiresAt,
      })
    );
    h.actor = { userId: USER_B, accountId: B };
    const beforeB = h.db.snapshot(B);
    const rowB = JSON.stringify(aiRow('ai-b'));
    const NEW_CRED = 'support-pasted-credential-5555';

    const list = await accountIntegrations.GET();
    expect(list.status).toBe(200);
    const listed = await list.json();
    expect(listed).toMatchObject({ canManage: true, supportSession: true });
    expectNoBIds(listed);
    expect(JSON.stringify(listed)).not.toContain('2222');

    const byId = params({ integrationId: HEALTH });
    const path = `/api/account/integrations/${HEALTH}`;
    const put = await accountIntegrationById.PUT(
      req('PUT', path, { credential: NEW_CRED }),
      byId
    );
    expect(put.status).toBe(200);
    expectNoBIds(await put.json());
    const patch = await accountIntegrationById.PATCH(
      req('PATCH', path, { aiEnabled: true, aiInstructions: 'Para A' }),
      byId
    );
    expect(patch.status).toBe(200);
    vi.stubGlobal('fetch', remote());
    const tested = await accountIntegrationTest.POST(
      req('POST', `${path}/test`),
      byId
    );
    expect(tested.status).toBe(200);
    expect(aiRow('ai-a')).toMatchObject({
      credential_last4: '5555',
      ai_enabled: true,
      ai_instructions: 'Para A',
      last_test_status: 'ok',
    });
    const del = await accountIntegrationById.DELETE(req('DELETE', path), byId);
    expect(del.status).toBe(200);
    expect(aiRow('ai-a')).toMatchObject({
      is_enabled: false,
      credential: null,
    });

    // B — the operator's own company — is exactly as it was.
    expect(JSON.stringify(aiRow('ai-b'))).toBe(rowB);
    expectBUnchanged(beforeB);
    expect(
      h.db.rows('integration_calls').filter((r) => r.account_id === B)
    ).toHaveLength(1);

    // One trail row per write, all filed under A, never a credential.
    const trail = h.db.rows('impersonation_actions');
    expect(trail.map((r) => [r.account_id, r.log_id, r.method])).toEqual([
      [A, LOG, 'PUT'],
      [A, LOG, 'PATCH'],
      [A, LOG, 'POST'],
      [A, LOG, 'DELETE'],
    ]);
    expect(trail.map((r) => String(r.path).split(' · ')[1])).toEqual([
      'integration.enable',
      'integration.ai_settings',
      'integration.test',
      'integration.disable',
    ]);
    expect(trail.every((r) => String(r.path).endsWith(' · health'))).toBe(true);
    const raw = JSON.stringify(trail);
    expect(raw).not.toContain(NEW_CRED);
    expect(raw).not.toContain('5555');
  });

  it('an operator moving the origin needs confirmation, then wipes every credential', async () => {
    makePlatformAdmin(USER_A);
    const before = JSON.stringify(h.db.rows('account_integrations'));
    const refused = await platformIntegrationById.PATCH(
      req('PATCH', '/x', { base_url: 'https://203.0.113.99/api/v1' }),
      params({ id: HEALTH })
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ accountsEnabled: 2 });
    expect(JSON.stringify(h.db.rows('account_integrations'))).toBe(before);

    const confirmed = await platformIntegrationById.PATCH(
      req('PATCH', '/x', {
        base_url: 'https://203.0.113.99/api/v1',
        reset_activations: true,
      }),
      params({ id: HEALTH })
    );
    expect(confirmed.status).toBe(200);
    for (const row of h.db.rows('account_integrations')) {
      expect(row).toMatchObject({ is_enabled: false, credential: null });
    }
  });

  it("an operator's catalogue edits move nothing of either company", async () => {
    makePlatformAdmin(USER_A);
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const list = await platformIntegrations.GET();
    expect(list.status).toBe(200);
    const listed = await list.json();
    expect(listed.integrations[0]).toMatchObject({ accountsEnabled: 2 });
    expectNoBIds(listed);
    const patched = await platformIntegrationById.PATCH(
      req('PATCH', '/x', { name: 'Health' }),
      params({ id: HEALTH })
    );
    expect(patched.status).toBe(200);
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expect(h.db.snapshot(B)).toEqual(beforeB);
  });
});

// ============================================================
// m14.1 — /api/media/sign (service-role storage signing).
//
// The route signs with the service role, so the only thing between two
// companies is its `account-<effective account>/` prefix check. The actor
// is USER_B — owner of B — inside a support session over A: exactly the
// shape where the operator's own company and the impersonated one differ.
// ============================================================

describe('/api/media/sign (m14.1, service-role storage signing)', () => {
  const objectUrl = (accountId: string) =>
    `https://fake.supabase.co/storage/v1/object/public/chat-media/account-${accountId}/1-photo.png`;
  const signReq = (url: string) =>
    req('GET', `/api/media/sign?url=${encodeURIComponent(url)}`);

  function openSupportSessionOverA(): void {
    const LOG = '5e000000-0000-4000-8000-0000000000bb';
    const expiresAt = Date.now() + 30 * 60_000;
    makePlatformAdmin(USER_B);
    h.db.rows('impersonation_log').push({
      id: LOG,
      action: 'impersonation',
      account_id: A,
      actor_user_id: USER_B,
      reason: 'ticket 88: las imágenes salen rotas',
      started_at: PAST,
      expires_at: new Date(expiresAt).toISOString(),
      ended_at: null,
      ended_reason: null,
    });
    h.cookies.set(
      SUPPORT_COOKIE,
      signSupportSession({
        logId: LOG,
        actorUserId: USER_B,
        accountId: A,
        expiresAt,
      })
    );
    h.actor = { userId: USER_B, accountId: B };
  }

  it("a support session over A signs A's objects and never B's (the operator's own company)", async () => {
    openSupportSessionOverA();
    const beforeB = h.db.snapshot(B);

    const own = await mediaSign.GET(signReq(objectUrl(B)));
    expect(own.status).toBe(403);
    expect(JSON.stringify(await own.json())).not.toContain(`account-${B}`);

    const target = await mediaSign.GET(signReq(objectUrl(A)));
    expect(target.status).toBe(200);
    const body = await target.json();
    expect(body.url).toContain(`/object/sign/chat-media/account-${A}/`);
    expect(JSON.stringify(body)).not.toContain(`account-${B}`);
    expectBUnchanged(beforeB);
  });

  // Round 2: paths that start under A's folder but that storage-js's
  // fetch (the path goes into its URL unencoded) would normalise into B's.
  it("no path form under A's folder reaches B's objects through the service role", async () => {
    openSupportSessionOverA();
    // Every service-role storage call, through the admin getter (the
    // support-session lookups use the same getter for their tables).
    const storageCalls: string[] = [];
    const realAdmin = Object.getOwnPropertyDescriptor(
      FakeDatabase.prototype,
      'admin'
    )!.get!;
    vi.spyOn(h.db, 'admin', 'get').mockImplementation(() => {
      const client = realAdmin.call(h.db) as FakeDatabase['admin'];
      const from = client.storage.from;
      Object.assign(client.storage, {
        from: (bucket: string) => {
          storageCalls.push(bucket);
          return from(bucket);
        },
      });
      return client;
    });
    const base = 'https://fake.supabase.co/storage/v1/object/public/chat-media';
    for (const tail of [
      `..%5Caccount-${B}%5C1-photo.png`,
      `%252e%252e/account-${B}/1-photo.png`,
      `.%09./account-${B}/1-photo.png`,
      `.%0A./account-${B}/1-photo.png`,
      `x%3F..%2F..%2Faccount-${B}%2F1-photo.png`,
      `x%23/../../account-${B}/1-photo.png`,
    ]) {
      const res = await mediaSign.GET(signReq(`${base}/account-${A}/${tail}`));
      // Non-canonical forms: m14.3 rejects them with 400 before the
      // ownership check (403). Either way, nothing is signed.
      expect([400, 403], tail).toContain(res.status);
      expect(JSON.stringify(await res.json())).not.toContain(`account-${B}`);
    }
    expect(storageCalls).toEqual([]);

    // The spy does see a legitimate signature of A's object.
    const ok = await mediaSign.GET(signReq(objectUrl(A)));
    expect(ok.status).toBe(200);
    expect(storageCalls).toEqual(['chat-media']);
  });

  it("outside a support session, an actor from A cannot sign B's objects", async () => {
    const res = await mediaSign.GET(signReq(objectUrl(B)));
    expect(res.status).toBe(403);
    const ok = await mediaSign.GET(signReq(objectUrl(A)));
    expect(ok.status).toBe(200);
    expect((await ok.json()).url).toContain(`account-${A}/`);
  });
});

// ============================================================
// m14.3 — encoded traversal in Storage paths (C1, H1 of
// progress/sec_storage-path-normalization.md).
//
// storage-js interpolates the decoded object path into the request URL
// unencoded and fetch normalises it afterwards; the fake reproduces that
// (`storageRequestKey`). Each vector starts with a folder A owns — A's
// own legacy `<uid>/` folder, since the suite's account ids are not
// UUIDs — so a check made on the decoded string alone passes, and the
// normalised request lands on B's object. A must never read it.
// ============================================================

const TRAVERSAL_VECTORS = [
  `${USER_A}%2F..%2F${USER_B}%2Fsecret.png`,
  `${USER_A}/..%5C${USER_B}%5Csecret.png`,
  `${USER_A}/.%09./${USER_B}/secret.png`,
  `${USER_A}/%0A..%2F${USER_B}/secret.png`,
  `${USER_A}/%252e%252e/${USER_B}/secret.png`,
  `${USER_A}/%C0%AE%C0%AE/${USER_B}/secret.png`,
  `${USER_A}/x%3F/secret.png`,
  `${USER_A}/x%23/secret.png`,
  `${USER_A}//${USER_B}/secret.png`,
  `${USER_A}%2F..%2Faccount-${B}%2F1-secret.png`,
  `${USER_A}/..%2F..%2Fflow-media%2F${USER_B}%2Fsecret.png`,
  `${USER_A}/..%2F..%2F..%2F..%2F..%2Frest%2Fv1%2Fprofiles%3Fselect%3D*%23`,
];

function seedBSecrets(): void {
  h.db.storageObjects.push(
    { bucket: 'chat-media', path: `${USER_B}/secret.png` },
    { bucket: 'chat-media', path: `account-${B}/1-secret.png` },
    { bucket: 'flow-media', path: `${USER_B}/secret.png` }
  );
}

describe('Storage paths: encoded traversal never reaches B (m14.3)', () => {
  it('the fake resolves a traversal the way fetch does', async () => {
    seedBSecrets();
    // Guard for the suite itself: without this, every test below would
    // pass for the wrong reason (an unknown key reads as "not found").
    const { data } = await h.db.admin.storage
      .from('chat-media')
      .download(`${USER_A}/../${USER_B}/secret.png`);
    expect(data).not.toBeNull();
  });

  it.each(TRAVERSAL_VECTORS)(
    'C1: POST /api/v1/messages refuses media_url %s, nothing sent',
    async (vector) => {
      seedBSecrets();
      const before = h.db.snapshot(B);
      const res = await v1Messages.POST(
        req(
          'POST',
          '/api/v1/messages',
          { to: SHARED_PHONE, type: 'image', media_url: storageUrl(vector) },
          asKeyA
        )
      );
      expect(res.status).toBe(403);
      expect(h.meta.sends).toEqual([]);
      expectBUnchanged(before);
    }
  );

  it.each(TRAVERSAL_VECTORS)(
    'H1: template submit refuses header %s before calling Meta',
    async (vector) => {
      seedBSecrets();
      const before = h.db.snapshot(B);
      const res = await waTemplateSubmit.POST(
        req(
          'POST',
          '/api/whatsapp/templates/submit',
          templatePayload({
            name: 'stolen_header',
            header_type: 'image',
            header_media_url: storageUrl(vector),
          })
        )
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/another account/);
      expect(h.meta.sends).toEqual([]);
      expectBUnchanged(before);
    }
  );
});

// ============================================================
// Feature 2002 — /api/erp/provision (service-to-service, service role).
// ============================================================

describe('/api/erp/provision (service role, ERP key)', () => {
  const ERP_WAIVERS: ScopeWaiver[] = [
    {
      table: 'erp_links',
      op: 'select',
      by: ['erp_company_id'],
      reason:
        'Resolves which workspace is this ERP company (erp_links.erp_company_id ' +
        'is the primary key): the tenant is the answer, so there is no account ' +
        'to filter by yet. Behind the ERP_PROVISIONING_KEY bearer.',
    },
    {
      table: 'profiles',
      op: 'select',
      by: ['email'],
      reason:
        'Resolves the owner PERSON by email (findProfileByEmail) to decide ' +
        'whether to invite or link; same lookup as the platform panel.',
    },
    {
      table: 'accounts',
      op: 'select',
      by: ['owner_user_id'],
      reason:
        'Resolves the workspace owned by that user (findAccountOwnedBy); ' +
        'idx_accounts_one_per_owner makes it one row.',
    },
  ];

  it('provisions a third workspace twice and never touches A or B', async () => {
    extraWaivers.push(...ERP_WAIVERS);
    vi.stubEnv('ERP_PROVISIONING_KEY', 'erp-key');
    vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://crm.test');
    h.db.rows('erp_links'); // materializa la tabla antes de las fotos
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const call = () =>
      erpProvision.POST(
        new Request('http://x/api/erp/provision', {
          method: 'POST',
          headers: { authorization: 'Bearer erp-key' },
          body: JSON.stringify({
            erp_company_id: '42',
            company_name: 'Empresa ERP',
            owner_email: 'owner@erp.test',
          }),
        })
      );

    const first = await (await call()).json();
    const second = await (await call()).json();

    expect(first.data.created).toBe(true);
    expect(second.data).toMatchObject({ created: false, account_id: first.data.account_id });
    expect([A, B]).not.toContain(first.data.account_id);
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });

  it('#2018: login of a member of B through the link of A => 409, nothing written', async () => {
    extraWaivers.push(...ERP_WAIVERS);
    vi.stubEnv('ERP_PROVISIONING_KEY', 'erp-key');
    h.db.rows('erp_links').push({ erp_company_id: '7', account_id: A, api_key_id: null });
    h.db.rows('profiles').push({
      id: 'profile-b-erp',
      user_id: 'user-b-erp',
      account_id: B,
      account_role: 'agent',
      full_name: 'B',
      email: 'b-member@erp.test',
    });
    const beforeA = h.db.snapshot(A);
    const beforeB = h.db.snapshot(B);
    const res = await erpLogin.POST(
      new Request('http://x/api/erp/login', {
        method: 'POST',
        headers: { authorization: 'Bearer erp-key' },
        body: JSON.stringify({ erp_company_id: '7', email: 'b-member@erp.test', role: 'agent' }),
      })
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('email_in_other_workspace');
    expect(h.db.snapshot(A)).toEqual(beforeA);
    expectBUnchanged(beforeB);
  });
});
