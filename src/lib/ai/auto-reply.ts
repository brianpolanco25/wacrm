import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from './admin-client';
import { loadAiConfig } from './config';
import { buildConversationContext } from './context';
import { retrieveKnowledge } from './knowledge';
import { generateReply } from './generate';
import { buildSystemPrompt } from './defaults';
import { buildHandoffSummary } from './handoff';
import { stripHandoffNotices } from './resume';
import { logAiUsage } from './usage';
import { latestUserMessage } from './query';
import { engineSendText } from '@/lib/flows/meta-send';
import { fitWhatsAppText } from '@/lib/whatsapp/text-limit';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { claimInboundAutoReply } from '@/lib/automations/reply-marker';
import {
  assertWritable,
  assertPlanFeature,
  assertQuota,
  recordUsage,
} from '@/lib/billing/enforce';
import { isAiPausedByServiceCap } from '@/lib/billing/service-cap';
import { AiError, type AiConfig, type GenerateResult } from './types';
import {
  confirmCabbityLink,
  matchCabbityLinkCode,
} from '@/lib/integrations/cabbity-erp-link';
import type { Entitlements } from '@/lib/billing/entitlements';
import { loadAiToolset } from './tools/load';
import { loadLiveData } from './tools/live';
import { ensureVoiceTranscript } from './voice/ensure-transcript';
import { sendVoiceFallback } from './voice/fallback';
import { withVoiceTurn } from './voice/config';
import type { VoiceNoteSource } from './voice/types';
import type { VoiceNoteStorage } from './voice/audio-source';
import { hydrateConversationImages } from './images/hydrate';
import type { InboundImageSource } from './images/types';

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string;
  conversationId: string;
  contactId: string;
  /** Internal `messages.id` of the inbound we are reacting to. It is the
   *  key of the per-message reservation that decides whether an
   *  automation already answered THIS message (fase 1, §4). */
  inboundMessageId: string;
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string;
  /** n15.1: set when the inbound is a voice note (content_type 'audio').
   *  It is transcribed after the reservation below; without a transcript
   *  the bot sends the account's fallback text and stops (D3). */
  voiceNote?: VoiceNoteSource;
  /** n15.2: set when the inbound is a customer photo (content_type
   *  'image', not a sticker). Lets the hydration below fetch it from Meta
   *  when the inbound mirror did not store it. Never persisted. */
  inboundImage?: InboundImageSource;
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - the conversation is closed (an automation or an agent just
 *     resolved it)
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - the conversation's number spent its free service quota this
 *     month and the account chose `pause_ai` (p11.3; never blocks the
 *     inbound or a human's send, and fails open on a read error)
 *   - an automation already answered THIS inbound message
 *   - there's nothing to reply to
 *
 * One turn = one inbound message, and a turn sends AT MOST ONE outbound
 * message (p11.4: Meta bills per delivered message). The turn key is
 * `inbound_auto_replies.message_id` (migration 051), taken by
 * `claimInboundAutoReply` below; a retry of the same inbound loses it
 * and stays silent. Paragraphs go out in one message; a text over the
 * WhatsApp limit is truncated (`fitWhatsAppText`), never split; a send
 * that throws is not retried.
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 *
 * A reply that goes out bumps the account's `ai_replies` usage counter
 * once, via `recordUsage` (f3.4) — the same counter the quota gate above
 * reads.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId } = args;

  try {
    const db = supabaseAdmin();

    // True when the customer's latest message is not the one that triggered
    // this dispatch. Fails open: a read error must not silence the bot.
    const hasNewerInbound = async () => {
      const { data, error } = await db
        .from('messages')
        .select('id')
        .eq('conversation_id', conversationId)
        .eq('sender_type', 'customer')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) {
        console.error(
          '[ai auto-reply] newer-inbound check failed, replying:',
          error
        );
        return false;
      }
      return !!data && data.id !== args.inboundMessageId;
    };

    const config = await loadAiConfig(db, accountId);
    if (!config || !config.autoReplyEnabled) return;

    // Fase 3 §4 + §5. Three separate gates, all of them SILENT: this
    // runs inside the webhook's `after()` block, so there is nobody to
    // return an error to. The inbound message is already stored (CP11 —
    // "lo entrante nunca se bloquea"); what stops here is the outbound
    // reply, and the thread simply waits for a human.
    //
    //   1. read-only account (suspended / expired / past grace),
    //   2. the plan does not include `ai_autoreply`,
    //   3. the monthly `ai_replies` allowance is spent.
    //
    // The allowance is charged whichever key paid the provider: with
    // the platform key (f0.4) the reply costs us money directly, and
    // with the tenant's own key it still consumes our pipeline — the
    // metric counts replies, not tokens, so `config.keySource` does not
    // enter into it.
    //
    // Deliberately BEFORE the per-message reservation below: a reply we
    // are not entitled to send must not consume the reservation, or the
    // inbound would be locked with nobody left to answer it.
    let entitlements: Entitlements;
    try {
      entitlements = await assertWritable(accountId);
      await assertPlanFeature(accountId, 'ai_autoreply', entitlements);
      await assertQuota(accountId, 'ai_replies', 1);
    } catch (err) {
      console.warn(
        `[ai auto-reply] account ${accountId} is not entitled to an AI reply right now:`,
        err instanceof Error ? err.message : err
      );
      return;
    }

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select(
        'status, assigned_agent_id, ai_autoreply_disabled, ai_reply_count, whatsapp_config_id'
      )
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (convErr || !conv) return;
    // A closed thread is a finished thread. The customer writing again
    // re-opens it before we get here (`reopenClosedConversation`, issue
    // #409), so reading 'closed' at this point means something closed it
    // *after* this message landed — in practice a `close_conversation`
    // automation step that ran a few lines up in the webhook's `after()`
    // block, e.g. the keyword automation for "stop" / "unsubscribe".
    // That step sends nothing, so it takes no reservation and the
    // per-message guard would happily let the bot answer a customer who
    // just asked to be left alone. It is also what f1.3 decided for the
    // "unattended" queue: closed chats are the archive, not work.
    if (conv.status === 'closed') return;
    if (conv.assigned_agent_id) return; // a human owns this thread
    if (conv.ai_autoreply_disabled) return; // handed off / turned off here
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) return;

    // p11.3. Meta gives 1,000 delivered service messages per number and
    // month; past that it bills each one. An account on `pause_ai` asked
    // the bot to stop answering from a spent number until the 1st of next
    // month (UTC) — the pause lifts on its own, so `ai_autoreply_disabled`
    // is NOT touched and no handoff notice goes out. Humans keep writing
    // from the inbox; only this automatic reply stops (CP11).
    //
    // Before the reservation for the same reason as the billing gates
    // above: a reply we will not send must not lock the inbound, so an
    // automation can still answer it. Fails open: a read error returns
    // false inside `isAiPausedByServiceCap` and the AI replies as usual.
    if (
      await isAiPausedByServiceCap(db, {
        accountId,
        conversationId,
        sealedConfigId:
          (conv.whatsapp_config_id as string | null | undefined) ?? null,
      })
    ) {
      console.info(
        `[ai auto-reply] account ${accountId}: the free service quota of number ${conv.whatsapp_config_id ?? '(default)'} is spent and the account chose pause_ai — not replying.`
      );
      return;
    }

    // Deterministic, user-configured responders win over the LLM. The
    // caller already excludes messages a Flow consumed; message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched for this same inbound, just before us in the webhook's
    // `after()` block, and reserve the reply before they send.
    //
    // This used to be an account-wide guard — "the account has an active
    // keyword automation, therefore the bot is mute everywhere" — which
    // turned one automation answering "opening hours" into a silent
    // company-wide outage of the AI agent. Now the question is asked per
    // message, and asking it IS taking the reservation: whoever inserts
    // the `inbound_auto_replies` row first is the only one that talks
    // (migration 051). Losing means an automation answered this message,
    // or another dispatch of the same inbound got here first — either
    // way we stay quiet, including the handoff notice below, because
    // that would be a second automatic message about the same inbound.
    //
    // Placed after the cheap gates (so an owned or paused thread writes
    // no rows) and before the model call (so a message an automation
    // already answered costs nothing).
    const won = await claimInboundAutoReply(db, {
      accountId,
      messageId: args.inboundMessageId,
      responder: 'ai',
    });
    if (!won) return;

    // n15.1 (D1, D3). A voice note is transcribed only now: every cheap
    // gate and the reservation above already passed, so we never pay for
    // a transcript nobody will use. No transcript → the account's fallback
    // text asking the customer to type, and the turn ends here: no model
    // call, no reply slot, no `ai_replies`, and `conversations` is not
    // touched — the AI stays on for the next message. Both helpers never
    // throw.
    let voiceTranscript: string | null = null;
    if (args.voiceNote) {
      const outcome = await ensureVoiceTranscript({
        db,
        accountId,
        conversationId,
        messageId: args.inboundMessageId,
        config,
        source: args.voiceNote,
      });
      if (outcome.status !== 'done') {
        await sendVoiceFallback({
          db,
          accountId,
          conversationId,
          contactId,
          userId: configOwnerUserId,
          messageId: args.inboundMessageId,
          text: config.voiceFallbackMessage,
        });
        return;
      }
      voiceTranscript = outcome.text;
    }

    // The bot's own hand-off notices are stored as bot messages, so they
    // would come back as `assistant` turns. Once a human hands the thread
    // back, a transcript in which "we" promised a person would follow up
    // makes the model repeat the promise — i.e. hand off again on every
    // «hola». Strip them, and remember that we did: the prompt below
    // tells the model to resume instead.
    // Cheap check before paying for the model: a newer customer message has
    // its own dispatch, which answers with the whole context.
    if (await hasNewerInbound()) return;

    const context = await buildConversationContext(db, conversationId);
    const { messages: contextMessages, resumedAfterHandoff } =
      stripHandoffNotices(
        voiceTranscript === null
          ? context
          : withVoiceTurn(context, voiceTranscript),
        config.handoffMessage
      );
    if (contextMessages.length === 0) return;

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount
    );
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`
      );
      return;
    }

    // n15.2 (R9–R14). Customer photos are downloaded only now: every gate,
    // the reservation and the rate limit already passed (R4). The 3 most
    // recent carry their bytes; an image that cannot be loaded stays
    // `[imagen no disponible]` and the turn goes on as usual — no handoff,
    // no fallback text (R25). Bytes live only in memory (R28). Never throws.
    const messages = contextMessages.some((m) => m.image)
      ? (
          await hydrateConversationImages(contextMessages, {
            accountId,
            storage: db.storage as unknown as VoiceNoteStorage,
            inbound: {
              messageId: args.inboundMessageId,
              ...(args.inboundImage ? { source: args.inboundImage } : {}),
            },
          })
        ).messages
      : contextMessages;

    // #1569 R11–R16: un código `CAB-…` se confirma contra el ERP sin pasar por
    // el modelo ni por la base de conocimiento. `null` (cuenta sin
    // `cabbity-erp`) = camino normal.
    const linkCode = matchCabbityLinkCode(latestUserMessage(messages));
    const linked = linkCode
      ? await confirmCabbityLink(db, {
          accountId,
          conversationId,
          inboundMessageId: args.inboundMessageId,
          code: linkCode,
        })
      : null;

    let generated: GenerateResult;
    if (linked) {
      generated = {
        text: linked.text,
        handoff: linked.handoff,
        usage: null,
        ...(linked.handoff ? { handoffNotice: linked.text } : {}),
      };
    } else {
      // Ground the reply in the account's knowledge base (best-effort).
      const knowledge = await retrieveKnowledge(
        db,
        accountId,
        config,
        latestUserMessage(messages)
      );

      // n13.3: the account's integration operations marked «use in AI», as
      // tools. Never throws; on any failure (or none enabled) the turn runs
      // exactly as before, with the same `generateReply` call.
      const toolset = await loadAiToolset(db, accountId, {
        mode: 'auto_reply',
        entitlements,
      });

      // n13.7 R9/R10: live reads run only here, after the claim and the
      // per-account limit — a turn that won't be answered calls nothing.
      const turnNow = new Date();
      const liveData =
        toolset.tools.length > 0
          ? await loadLiveData(db, {
              accountId,
              toolset,
              conversationId,
              now: turnNow,
            })
          : [];

      const systemPrompt = buildSystemPrompt({
        userPrompt: config.systemPrompt,
        mode: 'auto_reply',
        knowledge,
        resumedAfterHandoff,
        tools: toolset,
        now: turnNow,
        liveData,
        voiceNotes: messages.some((m) => m.voice),
        images: messages.some((m) => m.image),
      });

      generated = await generateReply(
        toolset.tools.length > 0
          ? {
              config,
              systemPrompt,
              messages,
              tools: {
                toolset,
                db,
                accountId,
                inboundMessageId: args.inboundMessageId,
              },
              grounding: { mode: 'auto_reply', liveData, conversationId },
            }
          : { config, systemPrompt, messages }
      ).catch((err: unknown) => {
        // n13.3: a later tool round failed; the earlier rounds still cost.
        if (err instanceof AiError && err.usage) {
          void logAiUsage(db, {
            accountId,
            conversationId,
            mode: 'auto_reply',
            provider: config.provider,
            model: config.model,
            keySource: config.keySource,
            usage: err.usage,
          });
        }
        throw err;
      });

      // Record token spend, tagged with whose key paid for it (the
      // account's or the platform's). Fire-and-forget so it
      // never adds latency to the customer-facing send: `logAiUsage`
      // swallows its own errors, so the floating promise can't reject.
      // Logged regardless of handoff — the provider call happened either
      // way.
      void logAiUsage(db, {
        accountId,
        conversationId,
        mode: 'auto_reply',
        provider: config.provider,
        model: config.model,
        keySource: config.keySource,
        usage: generated.usage,
      });
    }
    const { text, handoff, toolsUsed, handoffNotice } = generated;

    if (handoff || !text) {
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation per the
      // account's handoff mode — a fixed agent, the least-loaded online
      // agent, or nobody (shared queue) — and (c) leave a short internal
      // note so whoever picks it up has context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      });
      const update: Record<string, unknown> = {
        ai_autoreply_disabled: true,
        ai_handoff_summary: summary,
      };
      // Only set the assignee when the thread isn't already owned — never
      // stomp an existing human assignment — and only when the configured
      // mode resolves to somebody (a null target means "shared queue").
      if (!conv.assigned_agent_id) {
        const target = await resolveHandoffTarget(db, accountId, config);
        if (target) update.assigned_agent_id = target;
      }
      // Conditional on the flag we are flipping, and asking for the
      // affected rows back. That makes this the handoff's equivalent of
      // `claim_ai_reply_slot`: exactly one concurrent dispatch can win.
      // Two inbounds a second apart both read `ai_autoreply_disabled =
      // false` and both reach here; without the predicate both would
      // also send the notice and the customer would get it twice.
      const { data: handedOff, error: handoffErr } = await db
        .from('conversations')
        .update(update)
        .eq('id', conversationId)
        .eq('account_id', accountId)
        .eq('ai_autoreply_disabled', false)
        // p16.4 D2: a human assigned during generation keeps the thread.
        .is('assigned_agent_id', null)
        .neq('status', 'closed')
        .select('id');

      if (handoffErr) {
        // supabase-js resolves with `{ error }` instead of throwing, so a
        // lost UPDATE used to be invisible. It no longer is: with the
        // flag still false the next inbound hands off again and re-sends
        // the notice, so the customer sees the failure. Loud log, no
        // send — the inbound is still in the inbox for a human.
        console.error(
          '[ai auto-reply] handoff write failed — not sending the transition message:',
          handoffErr
        );
        return;
      }
      if (!handedOff || handedOff.length === 0) {
        // Somebody else (a concurrent dispatch, or an agent who turned
        // the bot off from the thread) already owns the handoff. It is
        // done; ours would only duplicate the notice.
        return;
      }

      // Tell the customer a person is taking over, so the thread doesn't
      // just go silent from their side. Deliberately AFTER the handoff
      // write: losing the notice is annoying, losing the assignment is
      // serious. It is an acknowledgement, not a reply — it does NOT
      // claim a reply slot and does NOT count towards `ai_replies`.
      // An empty message means the account opted out of the notice.
      const handoffMessage = (handoffNotice ?? config.handoffMessage)?.trim();
      if (handoffMessage) {
        try {
          await engineSendText({
            accountId,
            userId: configOwnerUserId,
            conversationId,
            contactId,
            text: fitForOneMessage(handoffMessage, conversationId),
            aiGenerated: true,
          });
        } catch (err) {
          console.error(
            '[ai auto-reply] handoff message failed to send (conversation handed off anyway):',
            err
          );
        }
      }
      return;
    }

    // p16.4 D2: generation can take tens of seconds; a human may have taken
    // the thread (or closed it) meanwhile. Re-read the gates right before
    // the claim so the bot never talks over them.
    const { data: fresh, error: freshErr } = await db
      .from('conversations')
      .select('status, assigned_agent_id, ai_autoreply_disabled')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (
      freshErr ||
      !fresh ||
      fresh.status === 'closed' ||
      fresh.assigned_agent_id ||
      fresh.ai_autoreply_disabled
    ) {
      // A tool may already have written (cancel, reschedule) and the
      // customer gets no confirmation: leave a trace for whoever took over.
      const ran = (toolsUsed ?? []).filter((t) => t.ok).map((t) => t.operation);
      if (ran.length > 0) {
        console.info(
          '[ai auto-reply] reply dropped after tools ran: the thread changed hands',
          accountId,
          conversationId,
          ran
        );
      }
      return;
    }

    // A burst of messages fires one dispatch each; only the latest answers.
    if (await hasNewerInbound()) return;

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      }
    );
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr);
      return;
    }
    if (claimed !== true) return; // lost the per-conversation cap race

    // p11.4. Exactly one send for the reply: paragraphs stay in one
    // message, and an over-long text is truncated rather than rejected
    // whole by Meta (which used to lose the reply AND the slot above).
    // No retry if it throws: «sent to Meta but DB insert failed» means
    // the customer already has it.
    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text: fitForOneMessage(text, conversationId),
      aiGenerated: true,
    });

    // ONE counting of `ai_replies`, after the send succeeded.
    //
    // f1.5 (a private `countAiReply` calling `increment_usage`) and f3.4
    // (`recordUsage`) each added their own bump here; keeping both would
    // have charged every reply twice. `recordUsage` is the survivor: it
    // is the same RPC with the same fail-safe semantics (it swallows
    // both the `{ error }` supabase-js resolves with and an outright
    // throw), it is the counter the other seven enforcement points of
    // f3.4 already use, and it is the counter `assertQuota` reads above —
    // so what blocks a reply is exactly what counts one.
    //
    // After `engineSendText`, never before: it throws when Meta rejects
    // the send, so a reply the customer never got is never billed. The
    // handoff/transition notice of f1.2 returns well above this point —
    // it is an acknowledgement, not a reply, and does not count.
    // `messages_out` is charged separately, inside `engineSendText`: an
    // AI reply is also an outbound message.
    await recordUsage(accountId, 'ai_replies', 1);
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err);
  }
}

/**
 * Fit an outbound text into one WhatsApp message (p11.4, R3). Logs the
 * truncation with the conversation id and the original length — never the
 * text, which may carry customer data.
 */
function fitForOneMessage(text: string, conversationId: string): string {
  const fitted = fitWhatsAppText(text);
  if (fitted.truncated) {
    console.warn('[ai auto-reply] reply truncated to the WhatsApp limit', {
      conversationId,
      originalLength: fitted.originalLength,
    });
  }
  return fitted.text;
}

/**
 * Who the handoff goes to, per `ai_configs.handoff_mode` (migration 043):
 *   - `fixed` → the configured agent (may be null if it was never set)
 *   - `auto`  → the least-loaded online member, via `pick_available_agent`
 *               (migration 042). NULL is a valid answer — nobody is online
 *               — and so is an RPC error: both degrade to the queue, because
 *               losing the assignment is worse than leaving it unassigned
 *               where any agent can pick it up.
 *   - `queue` → nobody.
 */
async function resolveHandoffTarget(
  db: SupabaseClient,
  accountId: string,
  config: AiConfig
): Promise<string | null> {
  switch (config.handoffMode) {
    case 'fixed':
      return config.handoffAgentId;
    case 'auto': {
      const { data, error } = await db.rpc('pick_available_agent', {
        p_account_id: accountId,
      });
      if (error) {
        console.error(
          '[ai auto-reply] pick_available_agent failed — leaving the thread in the queue:',
          error
        );
        return null;
      }
      return typeof data === 'string' && data ? data : null;
    }
    default:
      return null;
  }
}
