-- Post-migration assertions for the CI job in
-- `.github/workflows/migrations.yml`.
--
-- `supabase db reset` already fails on any statement Postgres rejects,
-- so this is not about syntax. It's about the quieter failure: a
-- migration that applies cleanly and does nothing. Every DDL statement
-- in this repo is guarded with IF NOT EXISTS / ON CONFLICT so the files
-- can be re-run safely, and that same guard turns a typo'd object name
-- into a silent no-op with a green checkmark.
--
-- Keep this thin. It is a smoke test for "did the migrations actually
-- build the schema", not a spec of it — asserting every column here
-- would just be the migrations restated in a second place, drifting.
DO $$
BEGIN
  -- The core tables, from 001.
  IF to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'public.messages is missing — migrations did not apply';
  END IF;
  IF to_regclass('public.whatsapp_config') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_config is missing — migrations did not apply';
  END IF;

  -- Supabase provides the storage schema; migrations 016/020/023 write
  -- to it. If it is absent the bucket migrations silently accomplish
  -- nothing, which is precisely the case a plain "no errors" run hides.
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION
      'storage.buckets is missing — the storage schema was not available when the bucket migrations ran';
  END IF;

  -- Buckets are UPSERTed, so their absence means the INSERT never ran.
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION 'the chat-media bucket row was not created (migration 023)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'flow-media') THEN
    RAISE EXCEPTION 'the flow-media bucket row was not created (migration 016)';
  END IF;

  -- Account scoping (017) is load-bearing for every RLS policy.
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION 'public.accounts is missing — migration 017 did not apply';
  END IF;

  -- Assignment integrity (040): the FK is dropped-then-added, so a typo
  -- in the ADD would leave the column unconstrained with no error.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'conversations_assigned_agent_id_fkey'
      AND conrelid = 'public.conversations'::regclass
      AND contype = 'f'
      AND confdeltype = 'n'   -- ON DELETE SET NULL, never CASCADE
  ) THEN
    RAISE EXCEPTION
      'conversations_assigned_agent_id_fkey is missing or not ON DELETE SET NULL (migration 040)';
  END IF;
  IF to_regclass('public.idx_conversations_account_assignee') IS NULL THEN
    RAISE EXCEPTION 'idx_conversations_account_assignee is missing (migration 040)';
  END IF;

  -- Billing model (041): the four tables, the atomic counter RPC, the
  -- seeded catalogue, and RLS on the one table a tenant must never write.
  IF to_regclass('public.plans') IS NULL THEN
    RAISE EXCEPTION 'public.plans is missing (migration 041)';
  END IF;
  IF to_regclass('public.subscriptions') IS NULL THEN
    RAISE EXCEPTION 'public.subscriptions is missing (migration 041)';
  END IF;
  IF to_regclass('public.usage_counters') IS NULL THEN
    RAISE EXCEPTION 'public.usage_counters is missing (migration 041)';
  END IF;
  IF to_regclass('public.billing_events') IS NULL THEN
    RAISE EXCEPTION 'public.billing_events is missing (migration 041)';
  END IF;
  IF to_regprocedure('public.increment_usage(uuid, text, bigint)') IS NULL THEN
    RAISE EXCEPTION 'increment_usage(uuid, text, bigint) is missing (migration 041)';
  END IF;
  -- The seed is an UPSERT, so a typo'd VALUES list would leave the
  -- catalogue empty with a green run. The 074 adds a fourth, hidden
  -- plan (`ilimitado`); the full count is asserted in its block.
  IF (SELECT count(*) FROM public.plans
      WHERE id IN ('inicio', 'pro', 'negocio')) <> 3 THEN
    RAISE EXCEPTION
      'expected the 3 plans inicio/pro/negocio, found % (migration 041)',
      (SELECT count(*) FROM public.plans
       WHERE id IN ('inicio', 'pro', 'negocio'));
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.subscriptions'::regclass) THEN
    RAISE EXCEPTION 'RLS is not enabled on subscriptions (migration 041)';
  END IF;
  -- Billing rows must never be swept away by deleting an account: both
  -- FKs are dropped-then-added with ON DELETE RESTRICT, so a regression
  -- back to CASCADE (or a typo'd ADD) has to fail loudly here.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'subscriptions_account_id_fkey'
      AND conrelid = 'public.subscriptions'::regclass
      AND contype = 'f'
      AND confdeltype = 'r'   -- ON DELETE RESTRICT, never CASCADE
  ) THEN
    RAISE EXCEPTION
      'subscriptions_account_id_fkey is missing or not ON DELETE RESTRICT (migration 041)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'usage_counters_account_id_fkey'
      AND conrelid = 'public.usage_counters'::regclass
      AND contype = 'f'
      AND confdeltype = 'r'   -- ON DELETE RESTRICT, never CASCADE
  ) THEN
    RAISE EXCEPTION
      'usage_counters_account_id_fkey is missing or not ON DELETE RESTRICT (migration 041)';
  END IF;

  -- Platform AI keys (047): an account may leave its own key empty and
  -- fall back to the deployment's. DROP NOT NULL is a no-op when it has
  -- already run, which is exactly the silent case worth asserting.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'ai_configs'
      AND column_name = 'api_key'
      AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION 'ai_configs.api_key is still NOT NULL (migration 047)';
  END IF;

  -- Who paid for each AI call (047). Without this column platform-funded
  -- spend is indistinguishable from BYO spend and fase 3 cannot bill it.
  -- 086: secreto de app de Meta por número (nullable).
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'whatsapp_config'
      AND column_name = 'app_secret'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'whatsapp_config.app_secret is missing or NOT NULL (migration 086)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'ai_usage_log'
      AND column_name = 'key_source'
      AND is_nullable = 'NO'
      AND column_default = '''account''::text'
  ) THEN
    RAISE EXCEPTION
      'ai_usage_log.key_source is missing, nullable or lacks the ''account'' default (migration 047)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_usage_log_key_source_check'
      AND conrelid = 'public.ai_usage_log'::regclass
      AND contype = 'c'
  ) THEN
    RAISE EXCEPTION
      'ai_usage_log_key_source_check is missing (migration 047)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'ai_usage_log'
      AND indexname = 'idx_ai_usage_log_account_source_created'
  ) THEN
    RAISE EXCEPTION
      'idx_ai_usage_log_account_source_created is missing (migration 047)';
  END IF;
  -- The playground spends provider tokens too (047 widened 033's domain).
  -- Without this value its rows are rejected and the spend goes unlogged.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_usage_log_mode_check'
      AND conrelid = 'public.ai_usage_log'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%playground%'
  ) THEN
    RAISE EXCEPTION
      'ai_usage_log_mode_check does not accept ''playground'' (migration 047)';
  END IF;

  -- Fase 1 (042/043): the agent picker RPC and the two ai_configs
  -- columns. CREATE OR REPLACE / ADD COLUMN IF NOT EXISTS would hide a
  -- typo'd name behind a green run.
  IF to_regprocedure('public.pick_available_agent(uuid, interval, boolean)') IS NULL THEN
    RAISE EXCEPTION 'pick_available_agent(uuid, interval, boolean) is missing (migration 042)';
  END IF;
  IF has_function_privilege(
    'authenticated',
    'public.pick_available_agent(uuid, interval, boolean)'::regprocedure,
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'authenticated must not execute pick_available_agent (migration 042)';
  END IF;
  IF NOT has_function_privilege(
    'service_role',
    'public.pick_available_agent(uuid, interval, boolean)'::regprocedure,
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'service_role must execute pick_available_agent (migration 042)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_configs' AND column_name = 'handoff_mode'
  ) THEN
    RAISE EXCEPTION 'ai_configs.handoff_mode is missing (migration 043)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_configs_handoff_mode_check'
      AND conrelid = 'public.ai_configs'::regclass
      AND contype = 'c'
  ) THEN
    RAISE EXCEPTION 'ai_configs_handoff_mode_check is missing (migration 043)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_configs' AND column_name = 'handoff_message'
  ) THEN
    RAISE EXCEPTION 'ai_configs.handoff_message is missing (migration 043)';
  END IF;
  -- The seeded default is the feature, not decoration: without it an
  -- account that never opens Settings -> AI keeps handing off in silence.
  -- It is deliberately English (the product ships en/ko catalogues) and
  -- must stay byte-identical to DEFAULT_HANDOFF_MESSAGE in
  -- src/lib/ai/handoff-message.ts.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ai_configs'
      AND column_name = 'handoff_message'
      AND column_default LIKE '%Thanks for writing to us. A member of our team will continue this conversation shortly.%'
  ) THEN
    RAISE EXCEPTION 'ai_configs.handoff_message lost its seeded English default (migration 043)';
  END IF;

  -- Migración 051: la reserva por mensaje entrante que sustituye a la
  -- guarda global «la cuenta tiene automatizaciones → la IA se calla».
  IF to_regclass('public.inbound_auto_replies') IS NULL THEN
    RAISE EXCEPTION 'inbound_auto_replies is missing (migration 051)';
  END IF;
  -- La exclusión mutua ES la clave primaria, y tiene que ser message_id
  -- A SECAS: con (account_id, message_id) dos respondedores con distinta
  -- cuenta no chocarían y el cliente podría recibir dos respuestas.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.inbound_auto_replies'::regclass
      AND contype = 'p'
      AND conkey = ARRAY[
        (SELECT attnum FROM pg_attribute
          WHERE attrelid = 'public.inbound_auto_replies'::regclass
            AND attname = 'message_id')
      ]::smallint[]
  ) THEN
    RAISE EXCEPTION 'inbound_auto_replies must be keyed on message_id alone (migration 051)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'inbound_auto_replies_responder_check'
      AND conrelid = 'public.inbound_auto_replies'::regclass
      AND contype = 'c'
  ) THEN
    RAISE EXCEPTION 'inbound_auto_replies_responder_check is missing (migration 051)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE relname = 'inbound_auto_replies' AND relrowsecurity
  ) THEN
    RAISE EXCEPTION 'inbound_auto_replies must have RLS enabled (migration 051)';
  END IF;
  -- Sin políticas: es estado interno del webhook, solo lo toca el rol de
  -- servicio. Una política aquí sería una fuga, no una mejora.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'inbound_auto_replies'
  ) THEN
    RAISE EXCEPTION 'inbound_auto_replies must have no RLS policies (migration 051)';
  END IF;

  -- Migration 044 flips both media buckets private and swaps the public
  -- SELECT policies for account-scoped ones. The UPDATE and the CREATE
  -- POLICY are both guarded, so a typo'd bucket id or policy name would
  -- leave the buckets public with a green run — assert the outcome.
  IF EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id IN ('chat-media', 'flow-media') AND public IS DISTINCT FROM FALSE
  ) THEN
    RAISE EXCEPTION 'a media bucket is still public (migration 044)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND policyname = 'Members can read chat media' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION 'the account-scoped chat-media read policy is missing (migration 044)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND policyname = 'Members can read flow media' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION 'the account-scoped flow-media read policy is missing (migration 044)';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND policyname IN ('Chat media is publicly readable', 'Flow media is publicly readable')
  ) THEN
    RAISE EXCEPTION 'a public media read policy survived migration 044';
  END IF;

  -- PayPal catalogue (045): ids per billing cycle.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'plans'
      AND column_name = 'provider_plan_id_month'
  ) THEN
    RAISE EXCEPTION 'plans.provider_plan_id_month is missing (migration 045)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'plans'
      AND column_name = 'provider_plan_id_year'
  ) THEN
    RAISE EXCEPTION 'plans.provider_plan_id_year is missing (migration 045)';
  END IF;

  -- Checkout intent (048): the table the webhook will use to match an
  -- event with an account and a plan, its uniqueness guard, its
  -- non-destructive FK, and the RLS that keeps tenants out of it.
  IF to_regclass('public.checkout_intents') IS NULL THEN
    RAISE EXCEPTION 'public.checkout_intents is missing (migration 048)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'checkout_intents_provider_subscription_key'
      AND conrelid = 'public.checkout_intents'::regclass
      AND contype = 'u'
  ) THEN
    RAISE EXCEPTION
      'checkout_intents UNIQUE (provider, provider_subscription_id) is missing (migration 048)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'checkout_intents_account_id_fkey'
      AND conrelid = 'public.checkout_intents'::regclass
      AND contype = 'f'
      AND confdeltype = 'r'   -- ON DELETE RESTRICT, never CASCADE
  ) THEN
    RAISE EXCEPTION
      'checkout_intents_account_id_fkey is missing or not ON DELETE RESTRICT (migration 048)';
  END IF;
  IF to_regclass('public.checkout_intents_account_created_idx') IS NULL THEN
    RAISE EXCEPTION 'checkout_intents_account_created_idx is missing (migration 048)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.checkout_intents'::regclass) THEN
    RAISE EXCEPTION 'RLS is not enabled on checkout_intents (migration 048)';
  END IF;
  -- Write policies here would let a tenant claim someone else's paid
  -- subscription; the only writer is the service role.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'checkout_intents'
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'checkout_intents has a write policy — only the service role may write it (migration 048)';
  END IF;

  -- Redeeming an invitation (049): the RESTRICT above blocks the
  -- DELETE of the invitee's empty personal account unless
  -- `redeem_invitation()` knows about `checkout_intents`. If a future
  -- migration replaces the function and forgets that clause, accepting
  -- an invitation starts failing with a raw 23503 for anyone who ever
  -- abandoned a checkout.
  IF (
    SELECT prosrc FROM pg_proc
    WHERE oid = 'public.redeem_invitation(text)'::regprocedure
  ) NOT LIKE '%checkout_intents%' THEN
    RAISE EXCEPTION
      'redeem_invitation() does not handle checkout_intents; the RESTRICT FK of 048 will break invitation redemption (migration 049)';
  END IF;

  -- ------------------------------------------------------------
  -- 050: marca de agua del webhook de PayPal.
  -- ------------------------------------------------------------
  -- Sin `last_event_at` el manejador no puede distinguir un evento que
  -- llega tarde de uno nuevo, y un ACTIVATED reentregado reactivaría
  -- una suscripción cancelada.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name = 'last_event_at'
  ) THEN
    RAISE EXCEPTION 'subscriptions.last_event_at is missing (migration 050)';
  END IF;
  -- La cola de reconciliación: eventos verificados que no se pudieron
  -- aplicar quedan con processed_at NULL y `error` puesto.
  IF to_regclass('public.billing_events_unprocessed_idx') IS NULL THEN
    RAISE EXCEPTION 'billing_events_unprocessed_idx is missing (migration 050)';
  END IF;

  -- ------------------------------------------------------------
  -- 046: la prueba de 14 días.
  -- ------------------------------------------------------------
  -- Sin el trigger, una cuenta nueva nace sin fila en `subscriptions`:
  -- sigue funcionando (la capa de permisos la resuelve al plan `pro`)
  -- pero nadie puede decirle cuándo termina su prueba.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.accounts'::regclass
      AND tgname = 'on_account_created_seed_trial'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION
      'on_account_created_seed_trial is missing on accounts (migration 046)';
  END IF;

  IF to_regprocedure('public.seed_account_trial()') IS NULL THEN
    RAISE EXCEPTION 'seed_account_trial() is missing (migration 046)';
  END IF;

  IF to_regprocedure('public.trial_period()') IS NULL THEN
    RAISE EXCEPTION 'trial_period() is missing (migration 046)';
  END IF;

  -- La prueba tiene que apuntar a un plan que exista en el catálogo, o
  -- el trigger falla en silencio (su bloque EXCEPTION solo avisa) y
  -- cada alta nace sin suscripción.
  IF NOT EXISTS (SELECT 1 FROM plans WHERE id = 'pro') THEN
    RAISE EXCEPTION
      'the trial plan ''pro'' is missing from the catalogue (migrations 041 + 046)';
  END IF;

  -- ------------------------------------------------------------
  -- 052: redeem_invitation() frente a la semilla de pruebas.
  -- ------------------------------------------------------------
  -- 046 pone una fila en `subscriptions` por CADA cuenta y 041 la ata
  -- con ON DELETE RESTRICT. Si una migración futura reemplaza
  -- `redeem_invitation()` y se deja estas dos tablas fuera, aceptar una
  -- invitación deja de funcionar para todo el mundo con un 23503 en
  -- crudo — no es un caso raro, es el camino normal.
  IF (
    SELECT prosrc FROM pg_proc
    WHERE oid = 'public.redeem_invitation(text)'::regprocedure
  ) NOT LIKE '%subscriptions%' THEN
    RAISE EXCEPTION
      'redeem_invitation() does not handle subscriptions; the RESTRICT FK of 041 plus the trial seed of 046 break invitation redemption (migration 052)';
  END IF;

  IF (
    SELECT prosrc FROM pg_proc
    WHERE oid = 'public.redeem_invitation(text)'::regprocedure
  ) NOT LIKE '%usage_counters%' THEN
    RAISE EXCEPTION
      'redeem_invitation() does not handle usage_counters; the RESTRICT FK of 041 breaks invitation redemption (migration 052)';
  END IF;

  -- ------------------------------------------------------------
  -- 056: ciclo de facturación y el índice de recibos (§6).
  -- ------------------------------------------------------------
  -- Sin `subscriptions.cycle`, un cliente que pasa de mensual a anual
  -- con el `revise` de PayPal sigue renovándose por el ciclo con el que
  -- CONTRATÓ: paga un año y se le extiende un mes.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name = 'cycle' AND data_type = 'text'
  ) THEN
    RAISE EXCEPTION
      'subscriptions.cycle is missing or not text (migration 056)';
  END IF;

  -- La restricción es lo que impide que un ciclo inventado ('week')
  -- entre por una escritura futura y haga que la renovación no sepa
  -- cuánto extender.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.subscriptions'::regclass
      AND conname = 'subscriptions_cycle_check'
  ) THEN
    RAISE EXCEPTION
      'subscriptions_cycle_check is missing (migration 056)';
  END IF;

  -- Los recibos de §6 se buscan por el `billing_agreement_id` que vive
  -- dentro del payload. Sin este índice parcial la consulta recorre la
  -- bitácora entera de todos los inquilinos en cada carga de Ajustes.
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'billing_events_sale_subscription_idx'
  ) THEN
    RAISE EXCEPTION
      'billing_events_sale_subscription_idx is missing (migration 056)';
  END IF;

  -- ------------------------------------------------------------
  -- 053: varios números por empresa (fase 4 §1, f4.2).
  -- ------------------------------------------------------------
  -- El UNIQUE(account_id) de la 017 tiene que haber DESAPARECIDO: si
  -- sigue ahí, conectar un segundo número revienta con 23505 y toda la
  -- feature es decorativa.
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.whatsapp_config'::regclass
      AND conname = 'whatsapp_config_account_id_key'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_config_account_id_key still exists — migration 053 did not drop the one-number-per-account UNIQUE';
  END IF;

  -- Y el UNIQUE GLOBAL de la 013 tiene que SEGUIR ahí. Es lo que hace
  -- que un `phone_number_id` entrante resuelva a un único dueño; su
  -- pérdida devolvería el issue #136 (mensajes entrantes descartados
  -- en silencio) y sería carísima de detectar.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.whatsapp_config'::regclass
      AND conname = 'whatsapp_config_phone_number_id_key'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_config_phone_number_id_key is missing — migration 053 must NOT touch the global UNIQUE of 013';
  END IF;

  -- Destino de ON CONFLICT del upsert idempotente (f4.1).
  IF to_regclass('public.whatsapp_config_account_phone_key') IS NULL THEN
    RAISE EXCEPTION
      'whatsapp_config_account_phone_key is missing (migration 053)';
  END IF;

  -- Un solo predeterminado por cuenta, garantizado por la base.
  IF to_regclass('public.whatsapp_config_one_default_per_account') IS NULL THEN
    RAISE EXCEPTION
      'whatsapp_config_one_default_per_account is missing (migration 053)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
      AND column_name = 'is_default'
  ) THEN
    RAISE EXCEPTION 'whatsapp_config.is_default is missing (migration 053)';
  END IF;

  -- Las dos columnas de enrutado y, sobre todo, el modo de borrado de
  -- sus claves foráneas: `n` = SET NULL. Un CASCADE aquí borraría las
  -- conversaciones o las campañas del cliente al desconectar un número
  -- (CP2), y es el tipo de error que solo se descubre en producción.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.conversations'::regclass
      AND contype = 'f'
      AND confrelid = 'public.whatsapp_config'::regclass
      AND confdeltype = 'n'
  ) THEN
    RAISE EXCEPTION
      'conversations.whatsapp_config_id is missing or its FK is not ON DELETE SET NULL (migration 053)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.broadcasts'::regclass
      AND contype = 'f'
      AND confrelid = 'public.whatsapp_config'::regclass
      AND confdeltype = 'n'
  ) THEN
    RAISE EXCEPTION
      'broadcasts.whatsapp_config_id is missing or its FK is not ON DELETE SET NULL (migration 053)';
  END IF;

  -- Registro integrado (054). Las tres columnas son ADD COLUMN IF NOT
  -- EXISTS, así que un nombre mal escrito aplicaría en verde y dejaría
  -- la ruta guardando en una columna que no existe.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
      AND column_name = 'registration_pin'
  ) THEN
    RAISE EXCEPTION 'whatsapp_config.registration_pin is missing (migration 054)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
      AND column_name = 'token_expires_at'
  ) THEN
    RAISE EXCEPTION 'whatsapp_config.token_expires_at is missing (migration 054)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
      AND column_name = 'provisioned_via'
      AND is_nullable = 'NO'
      AND column_default LIKE '%manual%'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_config.provisioned_via is missing, nullable or not defaulted to manual (migration 054)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.whatsapp_config'::regclass
      AND conname = 'whatsapp_config_provisioned_via_check'
      AND contype = 'c'
  ) THEN
    RAISE EXCEPTION
      'whatsapp_config_provisioned_via_check is missing (migration 054)';
  END IF;

  -- El índice único (account_id, contact_id) de la 036 se MANTIENE:
  -- f4.2 decidió no partir conversaciones por número.
  IF to_regclass('public.idx_conversations_account_contact') IS NULL THEN
    RAISE EXCEPTION
      'idx_conversations_account_contact is missing — 036 must survive 053';
  END IF;

  -- Migration 055: operador de la plataforma e impersonación auditada.
  IF to_regclass('public.platform_admins') IS NULL THEN
    RAISE EXCEPTION 'public.platform_admins is missing (migration 055)';
  END IF;
  IF to_regclass('public.impersonation_log') IS NULL THEN
    RAISE EXCEPTION 'public.impersonation_log is missing (migration 055)';
  END IF;

  -- El operador vive FUERA del enum de roles de cuenta. Si alguien lo
  -- añadiera ahí, `owner` y «administro todas las empresas» volverían a
  -- ser el mismo permiso, que es justo lo que el spec prohíbe.
  IF EXISTS (
    SELECT 1 FROM pg_enum e
    JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'account_role_enum'
      AND e.enumlabel NOT IN ('owner', 'admin', 'agent', 'viewer')
  ) THEN
    RAISE EXCEPTION
      'account_role_enum grew a value beyond owner/admin/agent/viewer — the platform operator must not live in it (migration 055)';
  END IF;

  -- La función de pertenencia: existe, es STABLE y es SECURITY DEFINER.
  -- Sin DEFINER la política de platform_admins sería recursiva y la tabla
  -- quedaría ilegible; sin la función, las políticas de abajo no existen.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'is_platform_admin'
      AND p.prosecdef AND p.provolatile = 's'
  ) THEN
    RAISE EXCEPTION
      'is_platform_admin() is missing, not SECURITY DEFINER, or not STABLE (migration 055)';
  END IF;

  -- RLS activada en ambas tablas.
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname IN ('platform_admins', 'impersonation_log')
      AND c.relrowsecurity
    HAVING count(*) = 2
  ) THEN
    RAISE EXCEPTION
      'RLS is not enabled on both platform_admins and impersonation_log (migration 055)';
  END IF;

  -- Lectura solo para administradores de plataforma…
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'platform_admins'
      AND policyname = 'platform_admins_select' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION 'the platform_admins read policy is missing (migration 055)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'impersonation_log'
      AND policyname = 'impersonation_log_select' AND cmd = 'SELECT'
  ) THEN
    RAISE EXCEPTION 'the impersonation_log read policy is missing (migration 055)';
  END IF;

  -- …y escritura para nadie desde el cliente. Una política de escritura
  -- en platform_admins es una escalada a todas las cuentas del servicio;
  -- una en impersonation_log permite falsificar la bitácora.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('platform_admins', 'impersonation_log')
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'platform_admins/impersonation_log must have no write policies (migration 055)';
  END IF;

  -- La bitácora no cuelga de accounts ni de auth.users: tiene que
  -- sobrevivir al borrado de la cuenta auditada (ver cabecera de 055).
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.impersonation_log'::regclass AND contype = 'f'
  ) THEN
    RAISE EXCEPTION
      'impersonation_log grew a foreign key — the audit trail must survive deleting the account (migration 055)';
  END IF;

  -- Motivo obligatorio y no trivial, comprobado en la base y no solo en
  -- la ruta: una bitácora con motivos vacíos no audita nada.
  --
  -- El predicado nombra `char_length` y `btrim` a propósito: buscar
  -- «%reason%» lo satisfacía también el CHECK de `ended_reason`, así que
  -- la aserción no podía fallar aunque alguien borrase el mínimo.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.impersonation_log'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%char_length%'
      AND pg_get_constraintdef(oid) ILIKE '%btrim%'
      AND pg_get_constraintdef(oid) ILIKE '%reason%'
  ) THEN
    RAISE EXCEPTION
      'impersonation_log.reason has no minimum-length CHECK (migration 055)';
  END IF;

  -- ============================================================
  -- 057 — lectura de la cuenta impersonada desde la RLS
  -- ============================================================

  -- El predicado y el «o» existen, son STABLE y SECURITY DEFINER (una
  -- política que los llama sin DEFINER leería impersonation_log con RLS).
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'has_open_support_session'
      AND p.prosecdef AND p.provolatile = 's'
  ) THEN
    RAISE EXCEPTION
      'has_open_support_session() is missing, not SECURITY DEFINER, or not STABLE (migration 057)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'can_read_account'
      AND p.prosecdef AND p.provolatile = 's'
  ) THEN
    RAISE EXCEPTION
      'can_read_account() is missing, not SECURITY DEFINER, or not STABLE (migration 057)';
  END IF;

  -- El predicado exige fila ABIERTA y NO CADUCADA: sin esas dos
  -- condiciones, pulsar «salir» dejaría de cortar el acceso y la ventana
  -- de 30 minutos no la impondría nadie.
  IF (SELECT prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'has_open_support_session')
     NOT ILIKE '%ended_at is null%' THEN
    RAISE EXCEPTION
      'has_open_support_session() does not require an OPEN row (migration 057)';
  END IF;
  IF (SELECT prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'has_open_support_session')
     NOT ILIKE '%expires_at%' THEN
    RAISE EXCEPTION
      'has_open_support_session() does not honour expires_at (migration 057)';
  END IF;

  -- LO IMPORTANTE DE 057: el predicado de soporte vive SOLO en políticas
  -- de SELECT. Una sesión de soporte que pudiera escribir en la cuenta del
  -- cliente es exactamente el accidente que esta feature existe para
  -- impedir, y la RLS es la única capa que ve las peticiones que el
  -- navegador manda directamente a Supabase.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND cmd <> 'SELECT'
      AND (COALESCE(qual, '') || COALESCE(with_check, ''))
          ~ '(has_open_support_session|can_read_account)'
  ) THEN
    RAISE EXCEPTION
      'a write policy (INSERT/UPDATE/DELETE/ALL) carries the support-session predicate — support sessions are READ ONLY (migration 057)';
  END IF;

  -- Y al revés: ninguna política de SELECT puede haberse quedado atrás
  -- llamando a is_account_member directamente. Una tabla nueva cuya
  -- política de lectura no pase por can_read_account sería invisible
  -- durante una sesión de soporte — la vista mal etiquetada de siempre,
  -- otra vez. Esta aserción es lo que hace que 057 no haga falta
  -- re-ejecutarla: quien añada la tabla se entera en CI.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND cmd = 'SELECT'
      AND qual LIKE '%is_account_member(%'
  ) THEN
    RAISE EXCEPTION
      'a SELECT policy still calls is_account_member() directly; use can_read_account() so support sessions can read (migration 057)';
  END IF;

  -- Muestra concreta: si el bucle de 057 no corrió, esto lo dice con
  -- nombre y apellido en vez de con un conteo.
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'contacts'
      AND policyname = 'contacts_select' AND qual LIKE '%can_read_account%'
  ) THEN
    RAISE EXCEPTION
      'contacts_select was not extended with the support-session predicate (migration 057)';
  END IF;

  -- ============================================================
  -- Migration 058: panel de plataforma (suspensión manual, bitácora
  -- ampliada y las dos consultas del panel).
  -- ============================================================

  -- La retención manual, en sus tres columnas.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name IN ('manual_hold_at', 'manual_hold_by', 'manual_hold_reason')
    GROUP BY table_name HAVING count(*) = 3
  ) THEN
    RAISE EXCEPTION
      'subscriptions is missing the manual hold columns (migration 058)';
  END IF;

  -- SET NULL, nunca CASCADE: borrar al operador que suspendió a un
  -- moroso no puede reactivarlo como efecto colateral (CP2).
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'subscriptions_manual_hold_by_fkey'
      AND conrelid = 'public.subscriptions'::regclass
      AND confdeltype = 'n'
  ) THEN
    RAISE EXCEPTION
      'subscriptions.manual_hold_by is missing its FK or it is not ON DELETE SET NULL (migration 058)';
  END IF;

  -- Una retención sin motivo legible no es auditable. Se afirma el
  -- contenido del CHECK, no solo su existencia.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'subscriptions_manual_hold_reason_check'
      AND conrelid = 'public.subscriptions'::regclass
      AND pg_get_constraintdef(oid) LIKE '%char_length%'
      AND pg_get_constraintdef(oid) LIKE '%btrim%'
      AND pg_get_constraintdef(oid) LIKE '%manual_hold_reason%'
  ) THEN
    RAISE EXCEPTION
      'the manual hold has no minimum-length reason CHECK (migration 058)';
  END IF;

  IF to_regclass('public.idx_subscriptions_manual_hold') IS NULL THEN
    RAISE EXCEPTION
      'idx_subscriptions_manual_hold is missing (migration 058)';
  END IF;

  -- LO QUE HACE QUE LA SUSPENSIÓN MANUAL SIGNIFIQUE ALGO: `subscriptions`
  -- sigue SIN NINGUNA política de escritura desde el cliente. Con una,
  -- un inquilino se levantaría su propia retención.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'subscriptions'
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'subscriptions grew a client write policy — a tenant could lift its own manual hold (migrations 041/058)';
  END IF;

  -- La bitácora distingue los tres actos del operador.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'impersonation_log'
      AND column_name = 'action' AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION
      'impersonation_log.action is missing or nullable (migration 058)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'impersonation_log_action_check'
      AND conrelid = 'public.impersonation_log'::regclass
      AND pg_get_constraintdef(oid) LIKE '%impersonation%'
      AND pg_get_constraintdef(oid) LIKE '%suspend%'
      AND pg_get_constraintdef(oid) LIKE '%reactivate%'
  ) THEN
    RAISE EXCEPTION
      'impersonation_log.action has no CHECK naming the three actions (migration 058)';
  END IF;

  -- `expires_at` es nullable ahora, pero NO para una sesión de soporte:
  -- ahí es el predicado de lectura de la 057 y su pérdida sería una
  -- sesión que no caduca nunca.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'impersonation_log_session_needs_expiry'
      AND conrelid = 'public.impersonation_log'::regclass
      AND pg_get_constraintdef(oid) LIKE '%expires_at IS NOT NULL%'
  ) THEN
    RAISE EXCEPTION
      'an impersonation row could be written with no expiry (migration 058)';
  END IF;

  -- Y el predicado de lectura solo cuenta filas de impersonación: una
  -- fila de suspensión no puede conceder la lectura de nadie.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'has_open_support_session'
      AND p.prosrc LIKE '%action%'
  ) THEN
    RAISE EXCEPTION
      'has_open_support_session does not restrict itself to impersonation rows (migration 058)';
  END IF;

  -- El listado del panel: existe, NO es SECURITY DEFINER y ningún rol de
  -- cliente puede ejecutarlo. Las tres cosas juntas son lo que impide
  -- que un inquilino obtenga el censo de clientes del servicio.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'platform_account_list'
      AND p.prosecdef = false
  ) THEN
    RAISE EXCEPTION
      'platform_account_list() is missing or is SECURITY DEFINER (migration 058)';
  END IF;
  IF has_function_privilege('authenticated',
       'public.platform_account_list(text, integer, integer)', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.platform_account_list(text, integer, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'platform_account_list() is executable by a client role (migration 058)';
  END IF;
  IF NOT has_function_privilege('service_role',
       'public.platform_account_list(text, integer, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'platform_account_list() is not executable by service_role (migration 058)';
  END IF;

  IF to_regclass('public.billing_events_subscription_resource_idx') IS NULL THEN
    RAISE EXCEPTION
      'billing_events_subscription_resource_idx is missing (migration 058)';
  END IF;

  -- ------------------------------------------------------------
  -- 059: el precio vigente del catálogo.
  -- ------------------------------------------------------------
  -- La 041 siembra con INSERT … ON CONFLICT DO UPDATE y la 059 corrige
  -- Inicio con un UPDATE. El orden importa: si una migración futura
  -- volviera a sembrar el catálogo sin arrastrar la revisión de precio,
  -- el UPDATE de la 059 quedaría pisado y `/billing` volvería a ofrecer
  -- 29 sin que nadie lo notara. Los tres niveles, en una sola consulta,
  -- para que también falle si alguien toca Pro o Negocio de paso.
  IF NOT EXISTS (
    SELECT 1 FROM public.plans
    WHERE id = 'inicio' AND price_usd_month = 35 AND price_usd_year = 350
  ) THEN
    RAISE EXCEPTION
      'plan ''inicio'' is not priced 35/350 (migrations 041 + 059); found %/%',
      (SELECT price_usd_month FROM public.plans WHERE id = 'inicio'),
      (SELECT price_usd_year  FROM public.plans WHERE id = 'inicio');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.plans
    WHERE id = 'pro' AND price_usd_month = 100 AND price_usd_year = 1000
  ) THEN
    RAISE EXCEPTION
      'plan ''pro'' is not priced 100/1000 (migrations 041 + 065); found %/%',
      (SELECT price_usd_month FROM public.plans WHERE id = 'pro'),
      (SELECT price_usd_year  FROM public.plans WHERE id = 'pro');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.plans
    WHERE id = 'negocio' AND price_usd_month = 199 AND price_usd_year = 1990
  ) THEN
    RAISE EXCEPTION
      'plan ''negocio'' is not priced 199/1990 (migration 041); found %/%',
      (SELECT price_usd_month FROM public.plans WHERE id = 'negocio'),
      (SELECT price_usd_year  FROM public.plans WHERE id = 'negocio');
  END IF;
  -- 065: la API pública es de Pro y Negocio; Inicio no la incluye.
  IF EXISTS (
    SELECT 1 FROM public.plans WHERE id = 'inicio' AND 'api' = ANY (features)
  ) THEN
    RAISE EXCEPTION 'plan ''inicio'' must not include the api feature (065)';
  END IF;
  IF (
    SELECT count(*) FROM public.plans
    WHERE id IN ('pro', 'negocio') AND 'api' = ANY (features)
  ) <> 2 THEN
    RAISE EXCEPTION 'plans ''pro'' and ''negocio'' must include the api feature (065)';
  END IF;


  -- ------------------------------------------------------------
  -- 060: identidad por BSUID en `contacts`.
  -- ------------------------------------------------------------
  -- Las dos columnas nuevas, el índice único parcial que impide que un
  -- mismo BSUID se parta en dos contactos de la misma cuenta, el
  -- NOT NULL relajado en `phone` y la invariante que lo sustituye.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contacts'
      AND column_name = 'wa_user_id'
  ) THEN
    RAISE EXCEPTION 'contacts.wa_user_id is missing (migration 060)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contacts'
      AND column_name = 'wa_username'
  ) THEN
    RAISE EXCEPTION 'contacts.wa_username is missing (migration 060)';
  END IF;

  IF to_regclass('public.idx_contacts_account_wa_user_id') IS NULL THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_user_id is missing (migration 060)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = 'public.idx_contacts_account_wa_user_id'::regclass
      AND i.indisunique
      AND i.indpred IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'idx_contacts_account_wa_user_id must be UNIQUE and partial (migration 060)';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'contacts'
      AND column_name = 'phone' AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION
      'contacts.phone is still NOT NULL — a BSUID-only contact cannot be stored (migration 060)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.contacts'::regclass
      AND conname = 'contacts_phone_or_wa_user_id_check'
      AND contype = 'c'
  ) THEN
    RAISE EXCEPTION
      'contacts_phone_or_wa_user_id_check is missing (migration 060)';
  END IF;

  -- La búsqueda por nombre de usuario vive dentro del cuerpo de la
  -- función: si una migración futura re-creara `filter_contacts_by_tags`
  -- desde la copia de la 025, el username dejaría de buscarse sin que
  -- ningún test de la app se enterara.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'filter_contacts_by_tags'
      AND p.prosrc LIKE '%wa_username%'
  ) THEN
    RAISE EXCEPTION
      'filter_contacts_by_tags no longer searches wa_username (migration 060)';
  END IF;

  -- ============================================================
  -- 061: memoria de idempotencia de la API pública.
  -- ============================================================

  IF to_regclass('public.api_idempotency_keys') IS NULL THEN
    RAISE EXCEPTION 'api_idempotency_keys is missing (migration 061)';
  END IF;

  -- El índice único es el mecanismo de reserva: sin él, dos peticiones
  -- simultáneas con la misma Idempotency-Key ejecutarían las dos.
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = 'public.api_idempotency_keys_key_idx'::regclass
      AND i.indisunique
  ) THEN
    RAISE EXCEPTION
      'api_idempotency_keys_key_idx must exist and be UNIQUE (migration 061)';
  END IF;

  IF to_regclass('public.api_idempotency_keys_expires_at_idx') IS NULL THEN
    RAISE EXCEPTION
      'api_idempotency_keys_expires_at_idx is missing (migration 061)';
  END IF;

  -- La tabla guarda cuerpos de respuesta ya entregados: no la lee nadie
  -- salvo el rol de servicio. RLS habilitada Y cero políticas — lo
  -- segundo es tan importante como lo primero, porque una política
  -- añadida sin pensar abriría `response_body` a cualquier miembro.
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'api_idempotency_keys'
      AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION
      'api_idempotency_keys must have RLS enabled (migration 061)';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'api_idempotency_keys'
  ) THEN
    RAISE EXCEPTION
      'api_idempotency_keys must have NO RLS policies: service_role only (migration 061)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'api_idempotency_keys'
      AND column_name = 'account_id' AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION
      'api_idempotency_keys.account_id must be NOT NULL: every service-role query filters by it (migration 061)';
  END IF;

  -- ------------------------------------------------------------
  -- 062: cola duradera de entregas de webhook.
  -- ------------------------------------------------------------
  IF to_regclass('public.webhook_deliveries') IS NULL THEN
    RAISE EXCEPTION 'public.webhook_deliveries is missing (migration 062)';
  END IF;

  -- Sin el CHECK, un estado inventado ('retrying') se colaría y el
  -- barrido dejaria de verlo: la entrega se perderia en silencio.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.webhook_deliveries'::regclass
      AND conname = 'webhook_deliveries_status_check'
      AND contype = 'c'
  ) THEN
    RAISE EXCEPTION
      'webhook_deliveries_status_check is missing (migration 062)';
  END IF;

  -- El indice parcial del barrido: sin el, drenar la cola es un
  -- seq scan sobre toda la bitacora de 30 dias.
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = 'public.webhook_deliveries_due_idx'::regclass
      AND i.indpred IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'webhook_deliveries_due_idx must exist and be partial (migration 062)';
  END IF;

  IF to_regclass('public.webhook_deliveries_endpoint_idx') IS NULL THEN
    RAISE EXCEPTION
      'webhook_deliveries_endpoint_idx is missing (migration 062)';
  END IF;

  IF to_regclass('public.webhook_deliveries_account_created_idx') IS NULL THEN
    RAISE EXCEPTION
      'webhook_deliveries_account_created_idx is missing (migration 062)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = 'public.webhook_deliveries'::regclass AND relrowsecurity
  ) THEN
    RAISE EXCEPTION
      'webhook_deliveries does not have RLS enabled (migration 062)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'webhook_deliveries'
      AND policyname = 'webhook_deliveries_select'
  ) THEN
    RAISE EXCEPTION
      'webhook_deliveries_select policy is missing (migration 062)';
  END IF;

  -- Escritura reservada a service_role: cualquier politica de
  -- INSERT/UPDATE/DELETE dejaria a un usuario fabricar entregas.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'webhook_deliveries'
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'webhook_deliveries must not expose write policies (migration 062)';
  END IF;

  -- 063: encargos de exportacion de conversaciones.
  IF to_regclass('public.export_jobs') IS NULL THEN
    RAISE EXCEPTION 'public.export_jobs is missing (migration 063)';
  END IF;

  -- `started_at` es lo que permite al barrido distinguir un job vivo de
  -- uno huerfano; sin ella la reanudacion duplicaria trabajo.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'export_jobs'
      AND column_name = 'started_at'
  ) THEN
    RAISE EXCEPTION 'export_jobs.started_at is missing (migration 063)';
  END IF;

  -- `expires_at` NOT NULL: la purga a 7 dias (S-A6) se apoya en ella.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'export_jobs'
      AND column_name = 'expires_at' AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION
      'export_jobs.expires_at must exist and be NOT NULL (migration 063)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.export_jobs'::regclass
      AND conname = 'export_jobs_status_check'
  ) THEN
    RAISE EXCEPTION 'export_jobs_status_check is missing (migration 063)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.export_jobs'::regclass
      AND conname = 'export_jobs_format_check'
  ) THEN
    RAISE EXCEPTION 'export_jobs_format_check is missing (migration 063)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.export_jobs'::regclass
      AND conname = 'export_jobs_kind_check'
  ) THEN
    RAISE EXCEPTION 'export_jobs_kind_check is missing (migration 063)';
  END IF;

  IF to_regclass('public.export_jobs_account_created_idx') IS NULL THEN
    RAISE EXCEPTION
      'export_jobs_account_created_idx is missing (migration 063)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'export_jobs_pending_idx'
      AND indexdef ILIKE '%WHERE%'
  ) THEN
    RAISE EXCEPTION
      'export_jobs_pending_idx must exist and be partial (migration 063)';
  END IF;

  IF to_regclass('public.export_jobs_expires_at_idx') IS NULL THEN
    RAISE EXCEPTION 'export_jobs_expires_at_idx is missing (migration 063)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = 'public.export_jobs'::regclass AND relrowsecurity
  ) THEN
    RAISE EXCEPTION 'export_jobs does not have RLS enabled (migration 063)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'export_jobs'
      AND policyname = 'export_jobs_select'
  ) THEN
    RAISE EXCEPTION 'export_jobs_select policy is missing (migration 063)';
  END IF;

  -- Escritura reservada al rol de servicio: un INSERT desde un JWT de
  -- usuario seria un encargo de exportacion que nadie autorizo.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'export_jobs'
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION
      'export_jobs must not expose write policies (migration 063)';
  END IF;

  -- El bucket de exportaciones: existe y es PRIVADO.
  IF NOT EXISTS (
    SELECT 1 FROM storage.buckets WHERE id = 'exports'
  ) THEN
    RAISE EXCEPTION 'the exports bucket row was not created (migration 063)';
  END IF;

  IF EXISTS (
    SELECT 1 FROM storage.buckets
    WHERE id = 'exports' AND public IS DISTINCT FROM FALSE
  ) THEN
    RAISE EXCEPTION 'the exports bucket must be private (migration 063)';
  END IF;

  -- Y sigue sin una sola politica de storage: solo el rol de servicio
  -- lee, escribe y firma esos objetos. Una politica de SELECT aqui
  -- abriria toda la mensajeria exportada a cualquier sesion.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (qual ILIKE '%''exports''%' OR with_check ILIKE '%''exports''%')
  ) THEN
    RAISE EXCEPTION
      'no storage.objects policy may mention the exports bucket (migration 063)';
  END IF;

  -- ---- 064: un nombre de etiqueta por cuenta -------------------
  -- Unico Y funcional sobre lower(name): sin la expresion, `Moroso` y
  -- `moroso` volverian a convivir y el find-or-create de la API
  -- seguiria pudiendo duplicar bajo concurrencia.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = 'tags_account_lower_name_idx'
      AND i.indrelid = 'public.tags'::regclass
      AND i.indisunique
      AND pg_get_indexdef(i.indexrelid) ILIKE '%lower(name)%'
  ) THEN
    RAISE EXCEPTION
      'tags_account_lower_name_idx must be a unique index on (account_id, lower(name)) (migration 064)';
  END IF;

  -- ---- 066: Gemini como proveedor de IA ------------------------
  -- Los dos CHECK de proveedor tienen que admitir 'gemini'; si no, guardar
  -- la configuracion o registrar el gasto de una cuenta en Gemini falla.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.ai_configs'::regclass
      AND conname = 'ai_configs_provider_check'
      AND pg_get_constraintdef(oid) ILIKE '%''gemini''%'
  ) THEN
    RAISE EXCEPTION
      'ai_configs_provider_check must allow provider = gemini (migration 066)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.ai_usage_log'::regclass
      AND conname = 'ai_usage_log_provider_check'
      AND pg_get_constraintdef(oid) ILIKE '%''gemini''%'
  ) THEN
    RAISE EXCEPTION
      'ai_usage_log_provider_check must allow provider = gemini (migration 066)';
  END IF;

  -- 069
  -- ---- 069: el Resumen del panel de plataforma (s9.2) ----------
  -- Misma guarda que platform_account_list (058): sin SECURITY DEFINER
  -- y ejecutable solo por service_role. Las cifras son del negocio
  -- entero; un GRANT de mas a un rol cliente no puede pasar en silencio.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'platform_metrics'
      AND p.prosecdef = false
      AND p.prorettype = 'jsonb'::regtype
  ) THEN
    RAISE EXCEPTION
      'platform_metrics() is missing, is SECURITY DEFINER or does not return jsonb (migration 069)';
  END IF;
  IF has_function_privilege('authenticated',
       'public.platform_metrics()', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.platform_metrics()', 'EXECUTE') THEN
    RAISE EXCEPTION
      'platform_metrics() is executable by a client role (migration 069)';
  END IF;
  IF NOT has_function_privilege('service_role',
       'public.platform_metrics()', 'EXECUTE') THEN
    RAISE EXCEPTION
      'platform_metrics() is not executable by service_role (migration 069)';
  END IF;

  -- 070 ------------------------------------------------------------
  -- Planes desde el panel (s9.3): historial de ids de PayPal por plan y
  -- ciclo, y los metadatos del editor en `plans`.
  IF to_regclass('public.plan_provider_history') IS NULL THEN
    RAISE EXCEPTION 'public.plan_provider_history is missing (migration 070)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class
          WHERE oid = 'public.plan_provider_history'::regclass) THEN
    RAISE EXCEPTION 'RLS is not enabled on plan_provider_history (migration 070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'plan_provider_history'
      AND policyname = 'plan_provider_history_select' AND cmd = 'SELECT'
      AND qual ILIKE '%is_platform_admin%'
  ) THEN
    RAISE EXCEPTION 'the plan_provider_history read policy is missing (migration 070)';
  END IF;
  -- Escribe solo el rol de servicio: ninguna política de escritura.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'plan_provider_history'
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION 'plan_provider_history must have no write policy (migration 070)';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'plans' AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION 'plans must keep having no write policy (migrations 041/070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'plan_provider_history_plan_id_fkey'
      AND conrelid = 'public.plan_provider_history'::regclass
      AND contype = 'f' AND confdeltype = 'r'
  ) THEN
    RAISE EXCEPTION
      'plan_provider_history_plan_id_fkey is missing or not ON DELETE RESTRICT (migration 070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'plan_provider_history_replaced_by_fkey'
      AND conrelid = 'public.plan_provider_history'::regclass
      AND contype = 'f' AND confdeltype = 'n'
  ) THEN
    RAISE EXCEPTION
      'plan_provider_history_replaced_by_fkey is missing or not ON DELETE SET NULL (migration 070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'plan_provider_history_cycle_check'
      AND conrelid = 'public.plan_provider_history'::regclass
  ) THEN
    RAISE EXCEPTION 'plan_provider_history_cycle_check is missing (migration 070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'plan_provider_history_provider_env_check'
      AND conrelid = 'public.plan_provider_history'::regclass
  ) THEN
    RAISE EXCEPTION 'plan_provider_history_provider_env_check is missing (migration 070)';
  END IF;
  IF to_regclass('public.plan_provider_history_provider_id_key') IS NULL THEN
    RAISE EXCEPTION 'plan_provider_history_provider_id_key is missing (migration 070)';
  END IF;
  IF to_regclass('public.idx_plan_provider_history_plan_cycle') IS NULL THEN
    RAISE EXCEPTION 'idx_plan_provider_history_plan_cycle is missing (migration 070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'plans' AND column_name = 'created_at'
  ) THEN
    RAISE EXCEPTION 'plans.created_at is missing (migration 070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'plans' AND column_name = 'updated_at'
  ) THEN
    RAISE EXCEPTION 'plans.updated_at is missing (migration 070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'plans' AND column_name = 'description'
  ) THEN
    RAISE EXCEPTION 'plans.description is missing (migration 070)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.plans'::regclass AND tgname = 'set_updated_at'
  ) THEN
    RAISE EXCEPTION 'the set_updated_at trigger on plans is missing (migration 070)';
  END IF;
  -- /070 -----------------------------------------------------------

  -- 071
  -- ---- 071: el panel crea recursos (s9.4) ----------------------
  -- La bitácora admite los cinco actos nuevos, sin perder los de la 058.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'impersonation_log_action_check'
      AND conrelid = 'public.impersonation_log'::regclass
      AND pg_get_constraintdef(oid) LIKE '%impersonation%'
      AND pg_get_constraintdef(oid) LIKE '%suspend%'
      AND pg_get_constraintdef(oid) LIKE '%reactivate%'
      AND pg_get_constraintdef(oid) LIKE '%plan_override%'
      AND pg_get_constraintdef(oid) LIKE '%account_create%'
      AND pg_get_constraintdef(oid) LIKE '%member_invite%'
      AND pg_get_constraintdef(oid) LIKE '%operator_grant%'
      AND pg_get_constraintdef(oid) LIKE '%operator_revoke%'
  ) THEN
    RAISE EXCEPTION
      'impersonation_log.action does not allow the s9.4 actions (migration 071)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'impersonation_log'
      AND column_name = 'details' AND data_type = 'jsonb'
  ) THEN
    RAISE EXCEPTION 'impersonation_log.details jsonb is missing (migration 071)';
  END IF;

  -- account_id es opcional SOLO para los actos que aún no tienen cuenta.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'impersonation_log_account_required'
      AND conrelid = 'public.impersonation_log'::regclass
      AND pg_get_constraintdef(oid) LIKE '%account_id IS NOT NULL%'
  ) THEN
    RAISE EXCEPTION
      'impersonation_log rows other than account_create/operator_* could lose their account (migration 071)';
  END IF;

  IF to_regclass('public.idx_impersonation_log_operator_target') IS NULL THEN
    RAISE EXCEPTION
      'idx_impersonation_log_operator_target is missing (migration 071)';
  END IF;

  -- Las dos funciones de operadores: existen, no son SECURITY DEFINER y
  -- solo service_role las ejecuta.
  IF (
    SELECT count(*) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('platform_grant_operator', 'platform_revoke_operator')
      AND p.prosecdef = false
  ) <> 2 THEN
    RAISE EXCEPTION
      'platform_grant_operator/platform_revoke_operator missing or SECURITY DEFINER (migration 071)';
  END IF;
  IF has_function_privilege('authenticated',
       'public.platform_grant_operator(uuid, uuid, text)', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.platform_grant_operator(uuid, uuid, text)', 'EXECUTE')
     OR has_function_privilege('authenticated',
       'public.platform_revoke_operator(uuid, uuid, text)', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.platform_revoke_operator(uuid, uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'an operator function is executable by a client role (migration 071)';
  END IF;
  IF NOT has_function_privilege('service_role',
       'public.platform_grant_operator(uuid, uuid, text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role',
       'public.platform_revoke_operator(uuid, uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'the operator functions are not executable by service_role (migration 071)';
  END IF;

  -- has_open_support_session sigue contando solo sesiones de soporte:
  -- una fila de plan manual no puede conceder la lectura de una cuenta.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'has_open_support_session'
      AND p.prosrc LIKE '%action = ''impersonation''%'
  ) THEN
    RAISE EXCEPTION
      'has_open_support_session no longer restricts itself to impersonation rows (migration 071)';
  END IF;


  -- 072 -------------------------------------------------------------
  -- Sesión de soporte con escritura (s9.5): la bitácora de acciones, el
  -- predicado de escritura, qué tablas lo llevan y cuáles no.
  IF to_regclass('public.impersonation_actions') IS NULL THEN
    RAISE EXCEPTION 'impersonation_actions is missing (migration 072)';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'impersonation_actions'
        AND column_name IN ('id', 'log_id', 'actor_user_id', 'account_id', 'method',
                            'path', 'status', 'source', 'request_id', 'occurred_at')) <> 10 THEN
    RAISE EXCEPTION 'impersonation_actions is missing columns (migration 072)';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'impersonation_actions'
      AND column_name IN ('log_id', 'actor_user_id', 'account_id', 'method', 'path')
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'impersonation_actions has a nullable key column (migration 072)';
  END IF;
  -- RESTRICT, nunca CASCADE: borrar la sesión no puede borrar lo que se
  -- hizo en ella.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.impersonation_actions'::regclass
      AND contype = 'f' AND confrelid = 'public.impersonation_log'::regclass
      AND confdeltype = 'r'
  ) THEN
    RAISE EXCEPTION 'impersonation_actions.log_id is not an ON DELETE RESTRICT FK to impersonation_log (migration 072)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.impersonation_actions'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%POST%'
      AND pg_get_constraintdef(oid) LIKE '%DELETE%'
      AND pg_get_constraintdef(oid) LIKE '%method%'
  ) THEN
    RAISE EXCEPTION 'impersonation_actions.method has no CHECK (migration 072)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.impersonation_actions'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) LIKE '%request_id%'
  ) THEN
    RAISE EXCEPTION 'impersonation_actions.request_id is not UNIQUE — one row per request depends on it (migration 072)';
  END IF;
  IF to_regclass('public.idx_impersonation_actions_log') IS NULL
     OR to_regclass('public.idx_impersonation_actions_account') IS NULL THEN
    RAISE EXCEPTION 'impersonation_actions indexes are missing (migration 072)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.impersonation_actions'::regclass) THEN
    RAISE EXCEPTION 'RLS is not enabled on impersonation_actions (migration 072)';
  END IF;
  -- Solo lectura para operadores; ninguna política de escritura.
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'impersonation_actions'
      AND cmd = 'SELECT' AND qual LIKE '%is_platform_admin%'
  ) OR EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'impersonation_actions'
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION 'impersonation_actions must be readable by platform admins only and writable by nobody from the client (migration 072)';
  END IF;

  -- El predicado de escritura: DEFINER, STABLE, y sin rama de soporte
  -- para lo que pida owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'can_write_account'
      AND p.prosecdef AND p.provolatile = 's'
      AND p.prosrc LIKE '%has_open_support_session%'
      AND p.prosrc LIKE '%owner%'
  ) THEN
    RAISE EXCEPTION 'can_write_account() is missing, not SECURITY DEFINER/STABLE, or does not keep owner out of the support branch (migration 072)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'record_support_write' AND p.prosecdef
  ) THEN
    RAISE EXCEPTION 'record_support_write() is missing or not SECURITY DEFINER (migration 072)';
  END IF;

  -- Cuántas políticas de escritura abre la 072 (56 en 24 tablas al
  -- escribirla). Un número menor significa que el bucle no corrió o se
  -- quedó corto.
  IF (SELECT count(*) FROM pg_policies
      WHERE schemaname = 'public' AND cmd <> 'SELECT'
        AND (COALESCE(qual, '') || COALESCE(with_check, '')) LIKE '%can_write_account(%') < 56 THEN
    RAISE EXCEPTION 'fewer than 56 write policies call can_write_account (migration 072)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'contacts'
      AND policyname = 'contacts_insert' AND with_check LIKE '%can_write_account%'
  ) THEN
    RAISE EXCEPTION 'contacts_insert was not opened to support sessions (migration 072)';
  END IF;

  -- Al revés: fuera de las excluidas, ninguna política de escritura se
  -- quedó llamando a is_account_member. Una tabla nueva tiene que decidir
  -- si el soporte la escribe (can_write_account) o entrar en esta lista.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND cmd <> 'SELECT'
      AND (COALESCE(qual, '') || COALESCE(with_check, '')) LIKE '%is_account_member(%'
      AND tablename NOT IN ('accounts', 'account_invitations', 'api_keys',
                            'webhook_endpoints')
  ) THEN
    RAISE EXCEPTION 'a write policy still calls is_account_member() directly; use can_write_account() or exclude the table explicitly (migration 072)';
  END IF;

  -- Lo que NO se abre al soporte: ninguna política de estas tablas lleva
  -- el predicado de soporte, en ninguna forma.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND cmd <> 'SELECT'
      AND tablename IN ('accounts', 'account_invitations', 'api_keys',
                        'webhook_endpoints', 'subscriptions', 'checkout_intents', 'platform_admins',
                        'impersonation_log', 'impersonation_actions',
                        'profiles', 'notifications')
      AND (COALESCE(qual, '') || COALESCE(with_check, ''))
          ~ '(can_write_account|has_open_support_session|can_read_account)'
  ) THEN
    RAISE EXCEPTION 'a support session gained write access to billing, ownership, membership, API keys or the audit trail (migration 072)';
  END IF;

  -- Toda tabla que el soporte escribe deja rastro: el trigger está en
  -- cada una.
  IF EXISTS (
    SELECT DISTINCT tablename FROM pg_policies pol
    WHERE schemaname = 'public' AND cmd <> 'SELECT'
      AND (COALESCE(qual, '') || COALESCE(with_check, '')) LIKE '%can_write_account(%'
      AND NOT EXISTS (
        SELECT 1 FROM pg_trigger t
        WHERE t.tgrelid = format('public.%I', pol.tablename)::regclass
          AND t.tgname = 'record_support_write' AND NOT t.tgisinternal
      )
  ) THEN
    RAISE EXCEPTION 'a support-writable table has no record_support_write trigger — its writes would go unaudited (migration 072)';
  END IF;
  -- …y ninguna deja que la sesión mueva filas entre empresas (H1 de la
  -- revisión de s9.5).
  IF EXISTS (
    SELECT DISTINCT tablename FROM pg_policies pol
    WHERE schemaname = 'public' AND cmd <> 'SELECT'
      AND (COALESCE(qual, '') || COALESCE(with_check, '')) LIKE '%can_write_account(%'
      AND NOT EXISTS (
        SELECT 1 FROM pg_trigger t
        WHERE t.tgrelid = format('public.%I', pol.tablename)::regclass
          AND t.tgname = 'forbid_support_account_move' AND NOT t.tgisinternal
      )
  ) THEN
    RAISE EXCEPTION 'a support-writable table has no forbid_support_account_move trigger — a support session could move its rows to another account (migration 072)';
  END IF;
  -- El rastro mira la fila vieja Y la nueva, y busca la sesión por la
  -- cuenta de la fila (H1/H2).
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'record_support_write'
      AND p.prosrc LIKE '%rec_old%' AND p.prosrc LIKE '%l.account_id = acc%'
  ) THEN
    RAISE EXCEPTION 'record_support_write() does not look at OLD or does not find the session by the row''s account (migration 072)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'forbid_support_account_move' AND p.prosecdef
  ) THEN
    RAISE EXCEPTION 'forbid_support_account_move() is missing or not SECURITY DEFINER (migration 072)';
  END IF;
  -- Una sola sesión abierta por operador (H2).
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = 'uq_impersonation_log_one_open_session'
      AND i.indrelid = 'public.impersonation_log'::regclass
      AND i.indisunique
      AND pg_get_expr(i.indpred, i.indrelid) LIKE '%ended_at IS NULL%'
      AND pg_get_expr(i.indpred, i.indrelid) LIKE '%impersonation%'
  ) THEN
    RAISE EXCEPTION 'impersonation_log allows two open support sessions per operator (migration 072)';
  END IF;
  -- /072 -----------------------------------------------------------

  -- 073 -----------------------------------------------------------
  -- s9.6: sin prueba gratis. `incomplete` existe, es la semilla de cada
  -- cuenta nueva, no queda ninguna fila `trialing`, la invitación sabe
  -- borrar la semilla nueva, y `accounts` lleva los datos de la empresa.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.subscriptions'::regclass
      AND conname = 'subscriptions_status_check'
      AND pg_get_constraintdef(oid) LIKE '%''incomplete''%'
  ) THEN
    RAISE EXCEPTION 'subscriptions.status does not accept ''incomplete'' (migration 073)';
  END IF;

  IF (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = 'public.subscriptions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%past_due%'
  ) <> 1 THEN
    RAISE EXCEPTION 'subscriptions has more than one status CHECK; the old one of 041 survived (migration 073)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name = 'status'
      AND column_default LIKE '%incomplete%'
  ) THEN
    RAISE EXCEPTION 'subscriptions.status does not default to ''incomplete'' (migration 073)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid = 'public.seed_account_trial()'::regprocedure
      AND prosrc LIKE '%''incomplete''%'
      AND prosrc NOT LIKE '%''trialing''%'
      AND prosrc NOT LIKE '%trial_period%'
  ) THEN
    RAISE EXCEPTION 'seed_account_trial() still seeds a trial (migration 073)';
  END IF;

  IF EXISTS (SELECT 1 FROM subscriptions WHERE status = 'trialing') THEN
    RAISE EXCEPTION 'subscriptions still has trialing rows (migration 073)';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM plans WHERE id = 'inicio') THEN
    RAISE EXCEPTION 'the seed plan ''inicio'' is missing from the catalogue (migration 073)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid = 'public.redeem_invitation(text)'::regprocedure
      AND prosrc LIKE '%''incomplete''%'
  ) THEN
    RAISE EXCEPTION 'redeem_invitation() does not discard the incomplete seed; every invitation would fail (migration 073)';
  END IF;

  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'accounts'
      AND column_name IN ('country', 'phone', 'industry', 'team_size',
                          'onboarding_completed_at')
  ) <> 5 THEN
    RAISE EXCEPTION 'accounts is missing the company profile columns (migration 073)';
  END IF;

  IF (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = 'public.accounts'::regclass
      AND conname IN ('accounts_country_format', 'accounts_phone_length',
                      'accounts_industry_length', 'accounts_team_size_check',
                      'accounts_onboarding_needs_profile')
  ) <> 5 THEN
    RAISE EXCEPTION 'accounts is missing a company profile CHECK (migration 073)';
  END IF;

  -- La RLS de `accounts` no se abre: owner/admin actualizan, nadie borra,
  -- y ninguna política llama a `can_write_account` (072, sin soporte).
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'accounts'
      AND (cmd = 'DELETE'
           OR coalesce(qual, '') LIKE '%can_write_account%'
           OR coalesce(with_check, '') LIKE '%can_write_account%')
  ) THEN
    RAISE EXCEPTION 'accounts RLS was opened to deletes or to support sessions (migration 073)';
  END IF;
  -- /073 -----------------------------------------------------------

  -- 074 -----------------------------------------------------------
  -- Plan `ilimitado` (s9.7): oculto, precio 0, sin PayPal, sin límites
  -- (las ocho claves presentes y todas null: una clave ausente también
  -- es «ilimitado» para el código, pero el editor de s9.3 las exige) y
  -- con todas las features del inventario de plan-catalog.ts.
  IF NOT EXISTS (SELECT 1 FROM plans WHERE id = 'ilimitado') THEN
    RAISE EXCEPTION 'plan ilimitado is missing (migration 074)';
  END IF;

  -- Catálogo de una base limpia: los tres de la 041, el de la 074 y
  -- el `gestionado` de la 077.
  IF (SELECT count(*) FROM plans) <> 5 THEN
    RAISE EXCEPTION 'expected exactly 5 rows in plans (inicio/pro/negocio/ilimitado/gestionado), found % (migrations 074, 077)',
      (SELECT count(*) FROM plans);
  END IF;

  -- Sólo `ilimitado` es oculto: ninguno de los que se venden cambió.
  IF EXISTS (
    SELECT 1 FROM plans
    WHERE id IN ('inicio', 'pro', 'negocio') AND NOT is_public
  ) THEN
    RAISE EXCEPTION 'a sold plan became hidden (migration 074)';
  END IF;

  IF EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'ilimitado'
      AND (is_public OR sort_order <> 99 OR price_usd_month <> 0
           OR coalesce(price_usd_year, 0) <> 0
           OR provider_plan_id_month IS NOT NULL
           OR provider_plan_id_year IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'plan ilimitado must be hidden, free, sort_order 99 and never published to PayPal (migration 074)';
  END IF;

  IF (
    SELECT count(*) FROM plans p, jsonb_each(p.limits) l
    WHERE p.id = 'ilimitado'
      AND l.key IN ('operators', 'contacts', 'messages_out', 'ai_replies',
                    'broadcast_recipients', 'knowledge_documents',
                    'numbers', 'retention_months')
      AND jsonb_typeof(l.value) = 'null'
  ) <> 8 OR (
    SELECT count(*) FROM plans p, jsonb_object_keys(p.limits) k
    WHERE p.id = 'ilimitado'
  ) <> 8 THEN
    RAISE EXCEPTION 'plan ilimitado must carry the eight limit keys, all null (migration 074)';
  END IF;

  IF NOT (
    SELECT features @> ARRAY['ai_autoreply', 'ai_knowledge', 'auto_assign',
                             'api', 'webhooks', 'multi_number',
                             'priority_support']::text[]
    FROM plans WHERE id = 'ilimitado'
  ) THEN
    RAISE EXCEPTION 'plan ilimitado is missing a feature of the inventory (migration 074)';
  END IF;
  -- /074 -----------------------------------------------------------

  -- 075 ------------------------------------------------------------
  -- message_charges: lo que Meta cobra por mensaje (s10.1).
  IF to_regclass('public.message_charges') IS NULL THEN
    RAISE EXCEPTION 'message_charges table missing (migration 075)';
  END IF;

  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'message_charges'
      AND column_name IN ('id', 'account_id', 'whatsapp_config_id', 'wamid',
                          'message_id', 'broadcast_recipient_id',
                          'recipient_phone', 'pricing_category',
                          'pricing_billable', 'pricing_type', 'pricing_model',
                          'status', 'sent_at', 'delivered_at', 'created_at')
  ) <> 15 THEN
    RAISE EXCEPTION 'message_charges is missing columns (migration 075)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.message_charges'::regclass
      AND conname = 'message_charges_wamid_key' AND contype = 'u'
  ) THEN
    RAISE EXCEPTION 'message_charges.wamid must be UNIQUE (migration 075)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.message_charges'::regclass
      AND conname = 'message_charges_status_check' AND contype = 'c'
  ) THEN
    RAISE EXCEPTION 'message_charges status CHECK missing (migration 075)';
  END IF;

  IF (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = 'public.message_charges'::regclass AND contype = 'f'
      AND confdeltype = 'n'
      AND confrelid IN ('public.messages'::regclass,
                        'public.broadcast_recipients'::regclass,
                        'public.whatsapp_config'::regclass)
  ) <> 3 THEN
    RAISE EXCEPTION 'message_charges FKs to messages/broadcast_recipients/whatsapp_config must be ON DELETE SET NULL (migration 075)';
  END IF;

  IF (
    SELECT count(*) FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'message_charges'
      AND indexname IN ('message_charges_account_delivered_idx',
                        'message_charges_config_delivered_idx',
                        'message_charges_message_idx',
                        'message_charges_broadcast_recipient_idx')
  ) <> 4 THEN
    RAISE EXCEPTION 'message_charges indexes missing (migration 075)';
  END IF;

  IF NOT (SELECT relrowsecurity FROM pg_class
          WHERE oid = 'public.message_charges'::regclass) THEN
    RAISE EXCEPTION 'message_charges must have RLS enabled (migration 075)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'message_charges'
      AND policyname = 'message_charges_select' AND cmd = 'SELECT'
      AND qual LIKE '%can_read_account(account_id, ''admin''%'
  ) OR EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'message_charges'
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION 'message_charges must be readable by admin+ only and writable by nobody but service_role (migration 075)';
  END IF;

  IF has_table_privilege('authenticated', 'public.message_charges', 'INSERT')
     OR has_table_privilege('authenticated', 'public.message_charges', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.message_charges', 'DELETE')
     OR has_table_privilege('anon', 'public.message_charges', 'INSERT') THEN
    RAISE EXCEPTION 'message_charges must not be writable by anon/authenticated (migration 075)';
  END IF;

  IF to_regprocedure('public.record_message_charge(uuid, text, text, timestamptz, uuid, uuid, uuid, text, text, boolean, text, text)') IS NULL THEN
    RAISE EXCEPTION 'record_message_charge() missing (migration 075)';
  END IF;

  IF has_function_privilege('authenticated',
       'public.record_message_charge(uuid, text, text, timestamptz, uuid, uuid, uuid, text, text, boolean, text, text)',
       'EXECUTE')
     OR has_function_privilege('anon',
       'public.record_message_charge(uuid, text, text, timestamptz, uuid, uuid, uuid, text, text, boolean, text, text)',
       'EXECUTE')
     OR NOT has_function_privilege('service_role',
       'public.record_message_charge(uuid, text, text, timestamptz, uuid, uuid, uuid, text, text, boolean, text, text)',
       'EXECUTE') THEN
    RAISE EXCEPTION 'record_message_charge() must be executable by service_role only (migration 075)';
  END IF;

  IF message_charge_next_status('read', 'delivered') <> 'read'
     OR message_charge_next_status('delivered', 'failed') <> 'delivered'
     OR message_charge_next_status('sent', 'failed') <> 'failed'
     OR message_charge_next_status(NULL, 'sent') <> 'sent'
     OR message_charge_next_status('sent', 'delivered') <> 'delivered'
     OR message_charge_next_status('delivered', 'bogus') <> 'delivered' THEN
    RAISE EXCEPTION 'message_charge_next_status() lets status move backwards (migration 075)';
  END IF;
  -- /075 -----------------------------------------------------------

  -- 076 -----------------------------------------------------------
  -- Tarifario de Meta y política de precio por cuenta (s10.2).
  IF to_regclass('public.meta_rates') IS NULL THEN
    RAISE EXCEPTION 'public.meta_rates is missing (migration 076)';
  END IF;
  IF to_regclass('public.meta_market_countries') IS NULL THEN
    RAISE EXCEPTION 'public.meta_market_countries is missing (migration 076)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.meta_rates'::regclass AND contype = 'p'
      AND pg_get_constraintdef(oid) = 'PRIMARY KEY (market, category, effective_from)'
  ) THEN
    RAISE EXCEPTION 'meta_rates primary key must be (market, category, effective_from) (migration 076)';
  END IF;
  IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
      WHERE attrelid = 'public.meta_rates'::regclass
        AND attname = 'usd_per_message') IS DISTINCT FROM 'numeric(8,5)' THEN
    RAISE EXCEPTION 'meta_rates.usd_per_message must be numeric(8,5) (migration 076)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'meta_rates_category_check'
                   AND conrelid = 'public.meta_rates'::regclass) THEN
    RAISE EXCEPTION 'meta_rates_category_check is missing (migration 076)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'meta_rates_usd_check'
                   AND conrelid = 'public.meta_rates'::regclass) THEN
    RAISE EXCEPTION 'meta_rates_usd_check is missing (migration 076)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'meta_market_countries_country_check'
                   AND conrelid = 'public.meta_market_countries'::regclass) THEN
    RAISE EXCEPTION 'meta_market_countries_country_check is missing (migration 076)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class
          WHERE oid = 'public.meta_rates'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class
             WHERE oid = 'public.meta_market_countries'::regclass) THEN
    RAISE EXCEPTION 'RLS is not enabled on meta_rates / meta_market_countries (migration 076)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'meta_rates'
      AND policyname = 'meta_rates_select' AND cmd = 'SELECT'
      AND 'authenticated' = ANY (roles)
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'meta_market_countries'
      AND policyname = 'meta_market_countries_select' AND cmd = 'SELECT'
      AND 'authenticated' = ANY (roles)
  ) THEN
    RAISE EXCEPTION 'the meta_rates / meta_market_countries read policies are missing (migration 076)';
  END IF;
  -- Escribe solo el rol de servicio: ninguna política de escritura.
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('meta_rates', 'meta_market_countries')
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION 'meta_rates / meta_market_countries must have no write policy (migration 076)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name = 'meta_billing' AND is_nullable = 'NO'
      AND column_default LIKE '''direct''%'
  ) THEN
    RAISE EXCEPTION 'subscriptions.meta_billing is missing or not NOT NULL DEFAULT direct (migration 076)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'subscriptions_meta_billing_check'
                   AND conrelid = 'public.subscriptions'::regclass) THEN
    RAISE EXCEPTION 'subscriptions_meta_billing_check is missing (migration 076)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name = 'meta_pricing' AND data_type = 'jsonb'
      AND is_nullable = 'NO'
      AND column_default LIKE '''{}''::jsonb%'
  ) THEN
    RAISE EXCEPTION 'subscriptions.meta_pricing is missing, nullable or not DEFAULT {} (migration 076)';
  END IF;
  -- Semilla: la tarjeta del 2026-10-01 para Resto de Latinoamérica y RD.
  IF (SELECT usd_per_message FROM meta_rates
      WHERE market = 'rest_of_latam' AND category = 'marketing'
        AND effective_from = DATE '2026-10-01') IS DISTINCT FROM 0.07400
     OR (SELECT usd_per_message FROM meta_rates
         WHERE market = 'rest_of_latam' AND category = 'utility'
           AND effective_from = DATE '2026-10-01') IS DISTINCT FROM 0.01130
     OR (SELECT usd_per_message FROM meta_rates
         WHERE market = 'rest_of_latam' AND category = 'service'
           AND effective_from = DATE '2026-10-01') IS DISTINCT FROM 0.01130 THEN
    RAISE EXCEPTION 'the rest_of_latam rate card of 2026-10-01 is missing (migration 076)';
  END IF;
  IF (SELECT market FROM meta_market_countries WHERE country_code = 'DO')
     IS DISTINCT FROM 'rest_of_latam' THEN
    RAISE EXCEPTION 'DO must map to rest_of_latam (migration 076)';
  END IF;
  -- /076 -----------------------------------------------------------

  -- 077 ------------------------------------------------------------
  -- s10.3: plan oculto `gestionado`, su política de precio por defecto
  -- en `plans.meta_pricing` y `subscriptions.payment_method`.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'plans'
      AND column_name = 'meta_pricing' AND data_type = 'jsonb'
      AND is_nullable = 'NO'
      AND column_default LIKE '''{}''::jsonb%'
  ) THEN
    RAISE EXCEPTION 'plans.meta_pricing is missing, nullable or not DEFAULT {} (migration 077)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'plans_meta_pricing_object_check'
                   AND conrelid = 'public.plans'::regclass) THEN
    RAISE EXCEPTION 'plans_meta_pricing_object_check is missing (migration 077)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM plans
    WHERE id = 'gestionado'
      AND is_public = false
      AND price_usd_month = 1036
      AND price_usd_year IS NULL
      AND limits = '{"operators": 30, "contacts": 50000, "messages_out": null, "ai_replies": 15000, "broadcast_recipients": null, "knowledge_documents": 200, "numbers": 3, "retention_months": null}'::jsonb
      AND features @> ARRAY['ai_autoreply', 'ai_knowledge', 'auto_assign', 'api',
                            'webhooks', 'multi_number', 'priority_support']::text[]
      AND description IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'plan gestionado is missing or not hidden/1036/monthly-only/unlimited sends (migration 077)';
  END IF;
  IF (SELECT meta_pricing FROM plans WHERE id = 'gestionado') IS DISTINCT FROM
     '{"included_messages": 7000, "fee_usd": 1036, "overage": {"service": {"multiplier": 2.5}, "utility": {"multiplier": 2.5}, "marketing": {"multiplier": 2.5}, "authentication": {"multiplier": 2.5}, "authentication_international": {"multiplier": 2.5}}}'::jsonb THEN
    RAISE EXCEPTION 'plan gestionado must carry the default meta_pricing (migration 077)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name = 'payment_method' AND data_type = 'text'
      AND is_nullable = 'YES' AND column_default IS NULL
  ) THEN
    RAISE EXCEPTION 'subscriptions.payment_method is missing or not a nullable text (migration 077)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'subscriptions_payment_method_check'
                   AND conrelid = 'public.subscriptions'::regclass
                   AND pg_get_constraintdef(oid) LIKE '%paypal%'
                   AND pg_get_constraintdef(oid) LIKE '%manual%') THEN
    RAISE EXCEPTION 'subscriptions_payment_method_check is missing (migration 077)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies
             WHERE schemaname = 'public'
               AND tablename IN ('plans', 'subscriptions')
               AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')) THEN
    RAISE EXCEPTION 'plans / subscriptions must have no client write policy (migrations 041, 077)';
  END IF;
  -- /077 -----------------------------------------------------------
  -- 078 ------------------------------------------------------------
  -- s10.4: estados de cuenta al corte y los dos actos nuevos de la
  -- bitácora.
  IF to_regclass('public.statements') IS NULL THEN
    RAISE EXCEPTION 'statements table missing (migration 078)';
  END IF;

  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'statements'
      AND column_name IN ('id', 'account_id', 'period_start', 'period_end',
                          'plan_fee_usd', 'usage', 'meta_cost_usd',
                          'usage_charge_usd', 'total_usd',
                          'included_messages', 'messages_total',
                          'overage_messages', 'status', 'issued_at',
                          'due_at', 'paid_at', 'paid_by', 'paid_reference',
                          'paid_note', 'claimed_paid_at', 'claimed_by',
                          'claim_note', 'created_at')
  ) <> 23 THEN
    RAISE EXCEPTION 'statements is missing columns (migration 078)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.statements'::regclass
      AND conname = 'statements_account_period_key' AND contype = 'u'
  ) THEN
    RAISE EXCEPTION 'statements (account_id, period_end) must be UNIQUE (migration 078)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.statements'::regclass
      AND conname = 'statements_status_check'
      AND pg_get_constraintdef(oid) LIKE '%issued%'
      AND pg_get_constraintdef(oid) LIKE '%paid%'
      AND pg_get_constraintdef(oid) LIKE '%void%'
  ) THEN
    RAISE EXCEPTION 'statements status CHECK missing (migration 078)';
  END IF;

  IF (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = 'public.statements'::regclass AND contype = 'c'
      AND conname IN ('statements_period_check', 'statements_due_check',
                      'statements_amounts_check', 'statements_paid_check',
                      'statements_usage_object_check')
  ) <> 5 THEN
    RAISE EXCEPTION 'statements CHECKs missing (migration 078)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'statements'
      AND indexname = 'statements_account_open_idx'
  ) THEN
    RAISE EXCEPTION 'statements_account_open_idx missing (migration 078)';
  END IF;

  IF NOT (SELECT relrowsecurity FROM pg_class
          WHERE oid = 'public.statements'::regclass) THEN
    RAISE EXCEPTION 'statements must have RLS enabled (migration 078)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'statements'
      AND policyname = 'statements_select' AND cmd = 'SELECT'
      AND qual LIKE '%can_read_account(account_id, ''admin''%'
  ) OR EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'statements'
      AND cmd <> 'SELECT'
  ) THEN
    RAISE EXCEPTION 'statements must be readable by admin+ only and writable by nobody but service_role (migration 078)';
  END IF;

  IF has_table_privilege('authenticated', 'public.statements', 'INSERT')
     OR has_table_privilege('authenticated', 'public.statements', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.statements', 'DELETE')
     OR has_table_privilege('anon', 'public.statements', 'SELECT')
     OR has_table_privilege('anon', 'public.statements', 'INSERT') THEN
    RAISE EXCEPTION 'statements must not be writable by anon/authenticated (migration 078)';
  END IF;

  -- Lo interno no se lee con un JWT de inquilino.
  IF has_column_privilege('authenticated', 'public.statements', 'meta_cost_usd', 'SELECT')
     OR has_column_privilege('authenticated', 'public.statements', 'usage', 'SELECT')
     OR has_column_privilege('authenticated', 'public.statements', 'paid_reference', 'SELECT')
     OR has_column_privilege('authenticated', 'public.statements', 'paid_note', 'SELECT')
     OR NOT has_column_privilege('authenticated', 'public.statements', 'total_usd', 'SELECT') THEN
    RAISE EXCEPTION 'statements: tenants read the totals but never meta_cost_usd, usage or the payment data (migration 078)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'impersonation_log_action_check'
      AND pg_get_constraintdef(oid) LIKE '%payment_confirmed%'
      AND pg_get_constraintdef(oid) LIKE '%statement_void%'
      AND pg_get_constraintdef(oid) LIKE '%plan_override%'
      AND pg_get_constraintdef(oid) LIKE '%operator_revoke%'
      AND pg_get_constraintdef(oid) LIKE '%impersonation%'
  ) THEN
    RAISE EXCEPTION 'impersonation_log.action must admit payment_confirmed and statement_void without dropping the earlier acts (migration 078)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name = 'statement_period_end'
      AND data_type = 'timestamp with time zone' AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'subscriptions.statement_period_end is missing or not a nullable timestamptz (migration 078)';
  END IF;
  IF EXISTS (SELECT 1 FROM subscriptions
             WHERE meta_billing = 'managed' AND statement_period_end IS NULL) THEN
    RAISE EXCEPTION 'a managed subscription has no statement_period_end (migration 078)';
  END IF;
  -- /078 -----------------------------------------------------------
  -- 093 — bitácora: alta directa de un miembro (i12.2) --------------
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'impersonation_log_action_check'
      AND pg_get_constraintdef(oid) LIKE '%member_create%'
      AND pg_get_constraintdef(oid) LIKE '%password_set%'
      AND pg_get_constraintdef(oid) LIKE '%member_invite%'
      AND pg_get_constraintdef(oid) LIKE '%statement_void%'
      AND pg_get_constraintdef(oid) LIKE '%impersonation%'
  ) THEN
    RAISE EXCEPTION 'impersonation_log.action must admit member_create without dropping the earlier acts (migration 093)';
  END IF;
  -- /093 -----------------------------------------------------------
  -- 079 — estado del método de pago del WABA (p11.1) ----------------
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
        AND column_name IN ('meta_payment_status', 'meta_payment_checked_at',
                            'meta_payment_error')) <> 3 THEN
    RAISE EXCEPTION 'whatsapp_config.meta_payment_* columns are missing (migration 079)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'whatsapp_config_meta_payment_status_check'
                   AND conrelid = 'public.whatsapp_config'::regclass) THEN
    RAISE EXCEPTION 'whatsapp_config_meta_payment_status_check is missing (migration 079)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes
                 WHERE schemaname = 'public'
                   AND indexname = 'whatsapp_config_meta_payment_checked_idx') THEN
    RAISE EXCEPTION 'whatsapp_config_meta_payment_checked_idx is missing (migration 079)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgname = 'whatsapp_config_guard_meta_payment'
                   AND tgrelid = 'public.whatsapp_config'::regclass
                   AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'trigger whatsapp_config_guard_meta_payment is missing (migration 079)';
  END IF;
  -- /079 -----------------------------------------------------------

  -- 080 — cuota gratis de servicio por número (p11.3) -----------------
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'accounts'
                   AND column_name = 'service_cap_action'
                   AND is_nullable = 'NO'
                   AND column_default LIKE '''warn''%') THEN
    RAISE EXCEPTION 'accounts.service_cap_action is missing, nullable or without default warn (migration 080)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'accounts_service_cap_action_check'
                   AND conrelid = 'public.accounts'::regclass) THEN
    RAISE EXCEPTION 'accounts_service_cap_action_check is missing (migration 080)';
  END IF;
  IF to_regprocedure('public.service_quota_usage(uuid, timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'service_quota_usage(uuid, timestamptz) is missing (migration 080)';
  END IF;
  IF has_function_privilege('authenticated',
       'public.service_quota_usage(uuid, timestamptz)', 'EXECUTE')
     OR has_function_privilege('anon',
       'public.service_quota_usage(uuid, timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'service_quota_usage() is executable by a client role (migration 080)';
  END IF;
  IF NOT has_function_privilege('service_role',
       'public.service_quota_usage(uuid, timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION
      'service_quota_usage() is not executable by service_role (migration 080)';
  END IF;
  -- /080 -----------------------------------------------------------
  -- 082 — punto de entrada CTWA y ventana gratis (p11.6) ------------
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'conversations'
        AND is_nullable = 'YES' AND column_default IS NULL
        AND ((column_name = 'entry_point_source' AND data_type = 'text')
          OR (column_name = 'entry_point_at'
              AND data_type = 'timestamp with time zone')
          OR (column_name = 'free_window_until'
              AND data_type = 'timestamp with time zone')
          OR (column_name = 'entry_point_referral' AND data_type = 'jsonb'))) <> 4 THEN
    RAISE EXCEPTION 'conversations.entry_point_* / free_window_until columns are missing or not nullable without default (migration 082)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'conversations_entry_point_source_check'
                   AND conrelid = 'public.conversations'::regclass
                   AND contype = 'c') THEN
    RAISE EXCEPTION 'conversations_entry_point_source_check is missing (migration 082)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'conversations_free_window_check'
                   AND conrelid = 'public.conversations'::regclass
                   AND contype = 'c') THEN
    RAISE EXCEPTION 'conversations_free_window_check is missing (migration 082)';
  END IF;
  -- /082 -----------------------------------------------------------
  -- 083 — bitácora de correos de facturación (p11.7) ---------------
  IF to_regclass('public.notification_emails') IS NULL THEN
    RAISE EXCEPTION 'notification_emails table is missing (migration 083)';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'notification_emails'
        AND column_name IN ('id', 'account_id', 'kind', 'ref', 'status',
                            'attempts', 'recipients', 'last_error',
                            'sent_at', 'created_at', 'updated_at')) <> 11 THEN
    RAISE EXCEPTION 'notification_emails is missing columns (migration 083)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'notification_emails_key'
                   AND conrelid = 'public.notification_emails'::regclass
                   AND contype = 'u') THEN
    RAISE EXCEPTION 'notification_emails_key UNIQUE (account_id, kind, ref) is missing (migration 083)';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'public.notification_emails'::regclass
        AND contype = 'c'
        AND conname IN ('notification_emails_kind_check',
                        'notification_emails_status_check',
                        'notification_emails_attempts_check')) <> 3 THEN
    RAISE EXCEPTION 'notification_emails CHECK constraints are missing (migration 083)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class
          WHERE oid = 'public.notification_emails'::regclass) THEN
    RAISE EXCEPTION 'notification_emails must have RLS enabled (migration 083)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'notification_emails') THEN
    RAISE EXCEPTION 'notification_emails must have no RLS policies (migration 083)';
  END IF;
  IF has_table_privilege('authenticated', 'public.notification_emails', 'SELECT')
     OR has_table_privilege('anon', 'public.notification_emails', 'SELECT')
     OR has_table_privilege('authenticated', 'public.notification_emails', 'INSERT') THEN
    RAISE EXCEPTION 'notification_emails is granted to a client role (migration 083)';
  END IF;
  -- /083 -----------------------------------------------------------
  -- 084 — meta_spend_snapshots: conciliación con Meta (s10.7) -------
  IF to_regclass('public.meta_spend_snapshots') IS NULL THEN
    RAISE EXCEPTION 'meta_spend_snapshots table missing (migration 084)';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'meta_spend_snapshots'
        AND column_name IN ('account_id', 'whatsapp_config_id', 'waba_id',
                            'period_start', 'period_end', 'category',
                            'volume', 'cost_usd', 'fetched_at', 'raw')) <> 10 THEN
    RAISE EXCEPTION 'meta_spend_snapshots is missing columns (migration 084)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_constraint c ON c.conindid = i.indexrelid
    WHERE c.conrelid = 'public.meta_spend_snapshots'::regclass
      AND c.conname = 'meta_spend_snapshots_key' AND c.contype = 'u'
      AND i.indnullsnotdistinct
  ) THEN
    RAISE EXCEPTION 'meta_spend_snapshots_key must be UNIQUE NULLS NOT DISTINCT (migration 084)';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'public.meta_spend_snapshots'::regclass AND contype = 'c'
        AND conname IN ('meta_spend_snapshots_period_check',
                        'meta_spend_snapshots_amounts_check',
                        'meta_spend_snapshots_category_check',
                        'meta_spend_snapshots_waba_check')) <> 4 THEN
    RAISE EXCEPTION 'meta_spend_snapshots CHECKs missing (migration 084)';
  END IF;
  IF (SELECT count(*) FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'meta_spend_snapshots'
        AND indexname IN ('meta_spend_snapshots_account_period_idx',
                          'meta_spend_snapshots_account_fetched_idx')) <> 2 THEN
    RAISE EXCEPTION 'meta_spend_snapshots indexes missing (migration 084)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class
          WHERE oid = 'public.meta_spend_snapshots'::regclass) THEN
    RAISE EXCEPTION 'meta_spend_snapshots must have RLS enabled (migration 084)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'meta_spend_snapshots') THEN
    RAISE EXCEPTION 'meta_spend_snapshots must have no policies (migration 084)';
  END IF;
  IF has_table_privilege('authenticated', 'public.meta_spend_snapshots', 'SELECT')
     OR has_table_privilege('anon', 'public.meta_spend_snapshots', 'SELECT')
     OR has_table_privilege('authenticated', 'public.meta_spend_snapshots', 'INSERT')
     OR has_table_privilege('anon', 'public.meta_spend_snapshots', 'INSERT') THEN
    RAISE EXCEPTION 'meta_spend_snapshots is readable or writable by a client role (migration 084)';
  END IF;
  -- /084 -----------------------------------------------------------
  -- 088 — coexistencia: app de WhatsApp Business + Cloud API (#1650) -
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
        AND is_nullable = 'YES'
        AND column_name IN ('coexistence_onboarded_at',
                            'smb_state_sync_requested_at',
                            'smb_state_sync_request_id',
                            'smb_history_sync_requested_at',
                            'smb_history_sync_request_id',
                            'smb_sync_error')) <> 6 THEN
    RAISE EXCEPTION 'whatsapp_config coexistence/smb_* columns are missing or NOT NULL (migration 088)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
                 WHERE tgname = 'whatsapp_config_guard_smb_sync'
                   AND tgrelid = 'public.whatsapp_config'::regclass
                   AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'trigger whatsapp_config_guard_smb_sync is missing (migration 088)';
  END IF;
  -- /088 -----------------------------------------------------------
  -- 089 — lotes de coexistencia: historial y libreta (#1651) -------
  IF to_regclass('public.whatsapp_coexistence_batches') IS NULL THEN
    RAISE EXCEPTION 'table whatsapp_coexistence_batches is missing (migration 089)';
  END IF;
  IF to_regclass('public.idx_wcb_history_chunk') IS NULL
     OR to_regclass('public.idx_wcb_pending') IS NULL THEN
    RAISE EXCEPTION 'whatsapp_coexistence_batches indexes missing (migration 089)';
  END IF;
  IF NOT (SELECT indisunique AND indnullsnotdistinct FROM pg_index
          WHERE indexrelid = 'public.idx_wcb_history_chunk'::regclass) THEN
    RAISE EXCEPTION 'idx_wcb_history_chunk must be unique NULLS NOT DISTINCT (migration 089)';
  END IF;
  IF pg_get_indexdef('public.idx_wcb_history_chunk'::regclass)
     NOT LIKE '%(whatsapp_config_id, sync_epoch, phase, chunk_order)%' THEN
    RAISE EXCEPTION 'idx_wcb_history_chunk must key on (whatsapp_config_id, sync_epoch, phase, chunk_order) (migration 089)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class
          WHERE oid = 'public.whatsapp_coexistence_batches'::regclass) THEN
    RAISE EXCEPTION 'whatsapp_coexistence_batches must have RLS enabled (migration 089)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies
             WHERE schemaname = 'public'
               AND tablename = 'whatsapp_coexistence_batches') THEN
    RAISE EXCEPTION 'whatsapp_coexistence_batches must have no policies (migration 089)';
  END IF;
  IF has_table_privilege('authenticated', 'public.whatsapp_coexistence_batches', 'SELECT')
     OR has_table_privilege('anon', 'public.whatsapp_coexistence_batches', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_coexistence_batches', 'INSERT')
     OR has_table_privilege('anon', 'public.whatsapp_coexistence_batches', 'INSERT') THEN
    RAISE EXCEPTION 'whatsapp_coexistence_batches is readable or writable by a client role (migration 089)';
  END IF;
  -- /089 -----------------------------------------------------------

  -- 090 (i12.1): el invitado entra directo a la empresa ---------------
  -- handle_new_user() lee invite_token, lo busca por sha256 con bloqueo,
  -- comprueba asientos y sigue siendo SECURITY DEFINER.
  IF NOT (SELECT prosecdef FROM pg_proc
          WHERE oid = 'public.handle_new_user()'::regprocedure) THEN
    RAISE EXCEPTION 'handle_new_user() must be SECURITY DEFINER (migration 090)';
  END IF;
  IF pg_get_functiondef('public.handle_new_user()'::regprocedure) NOT LIKE '%invite_token%'
     OR pg_get_functiondef('public.handle_new_user()'::regprocedure) NOT LIKE '%sha256(%'
     OR pg_get_functiondef('public.handle_new_user()'::regprocedure) NOT LIKE '%FOR UPDATE%'
     OR pg_get_functiondef('public.handle_new_user()'::regprocedure) NOT LIKE '%assert_seat_available%' THEN
    RAISE EXCEPTION 'handle_new_user() does not bind the signup to the invitation (invite_token + sha256 + FOR UPDATE + seats) (migration 090)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'on_auth_user_created'
      AND tgrelid = 'auth.users'::regclass
      AND tgfoid = 'public.handle_new_user()'::regprocedure
  ) THEN
    RAISE EXCEPTION 'on_auth_user_created must fire public.handle_new_user() on auth.users (migration 090)';
  END IF;
  IF pg_get_functiondef('public.redeem_invitation(text)'::regprocedure) NOT LIKE '%HINT%'
     OR pg_get_functiondef('public.redeem_invitation(text)'::regprocedure) NOT LIKE '%assert_seat_available%' THEN
    RAISE EXCEPTION 'redeem_invitation() must carry a HINT per refusal and check seats (migration 090)';
  END IF;
  IF pg_get_functiondef('public.peek_invitation(text)'::regprocedure) NOT LIKE '%no_seats%' THEN
    RAISE EXCEPTION 'peek_invitation() must report no_seats (migration 090)';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc
          WHERE oid = 'public.account_seat_limit(uuid)'::regprocedure)
     OR NOT (SELECT prosecdef FROM pg_proc
             WHERE oid = 'public.assert_seat_available(uuid, text)'::regprocedure) THEN
    RAISE EXCEPTION 'account_seat_limit / assert_seat_available must be SECURITY DEFINER (migration 090)';
  END IF;
  IF has_function_privilege('anon', 'public.account_seat_limit(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.account_seat_limit(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.assert_seat_available(uuid, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.assert_seat_available(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'account_seat_limit / assert_seat_available must not be callable by a client role (migration 090)';
  END IF;
  -- /090 -----------------------------------------------------------

  -- 091 — catálogo de integraciones (n13.1) ------------------------
  IF to_regclass('public.integrations') IS NULL
     OR to_regclass('public.integration_operations') IS NULL
     OR to_regclass('public.account_integrations') IS NULL
     OR to_regclass('public.integration_calls') IS NULL THEN
    RAISE EXCEPTION 'integrations tables are missing (migration 091)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class
             WHERE oid IN ('public.integrations'::regclass,
                           'public.integration_operations'::regclass,
                           'public.account_integrations'::regclass,
                           'public.integration_calls'::regclass)
               AND NOT relrowsecurity) THEN
    RAISE EXCEPTION 'integrations tables must have RLS enabled (migration 091)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies
             WHERE schemaname = 'public'
               AND tablename IN ('integrations', 'integration_operations',
                                 'account_integrations', 'integration_calls')) THEN
    RAISE EXCEPTION 'integrations tables must have no policies (migration 091)';
  END IF;
  IF EXISTS (SELECT 1
             FROM unnest(ARRAY['public.integrations', 'public.integration_operations',
                               'public.account_integrations', 'public.integration_calls']) t(name),
                  unnest(ARRAY['anon', 'authenticated']) r(role),
                  unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p(priv)
             WHERE has_table_privilege(r.role, t.name, p.priv)) THEN
    RAISE EXCEPTION 'integrations tables are readable or writable by a client role (migration 091)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.account_integrations'::regclass
                   AND conname = 'account_integrations_enabled_has_credential') THEN
    RAISE EXCEPTION 'account_integrations_enabled_has_credential is missing (migration 091)';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE contype = 'f'
        AND confrelid = 'public.integrations'::regclass
        AND confdeltype = 'r') <> 3
     OR EXISTS (SELECT 1 FROM pg_constraint
                WHERE contype = 'f'
                  AND confrelid = 'public.integrations'::regclass
                  AND confdeltype <> 'r') THEN
    RAISE EXCEPTION 'foreign keys to integrations must all be ON DELETE RESTRICT (migration 091)';
  END IF;
  IF to_regclass('public.integration_calls_account_created_idx') IS NULL
     OR to_regclass('public.account_integrations_integration_idx') IS NULL THEN
    RAISE EXCEPTION 'integrations indexes missing (migration 091)';
  END IF;
  -- /091 -----------------------------------------------------------

  -- 094 — herramientas de IA desde integraciones (n13.3) -------------
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'account_integrations'
        AND column_name IN ('ai_enabled', 'ai_instructions', 'ai_timezone')) <> 3 THEN
    RAISE EXCEPTION 'account_integrations.ai_* columns are missing (migration 094)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'account_integrations'
                   AND column_name = 'ai_enabled' AND is_nullable = 'NO'
                   AND column_default = 'false') THEN
    RAISE EXCEPTION 'account_integrations.ai_enabled must be NOT NULL DEFAULT false (migration 094)';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'public.account_integrations'::regclass
        AND conname IN ('account_integrations_ai_instructions_len',
                        'account_integrations_ai_timezone_len')) <> 2 THEN
    RAISE EXCEPTION 'account_integrations ai_* length checks are missing (migration 094)';
  END IF;
  -- /094 -----------------------------------------------------------

  -- 095 — IA con disponibilidad fundamentada (n13.7) -----------------
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'account_integrations'
                   AND column_name = 'ai_live_reads' AND data_type = 'jsonb'
                   AND is_nullable = 'NO'
                   AND column_default LIKE '''[]''::jsonb%') THEN
    RAISE EXCEPTION 'account_integrations.ai_live_reads must be jsonb NOT NULL DEFAULT [] (migration 095)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'integration_operations'
                   AND column_name = 'ai_policy' AND data_type = 'jsonb'
                   AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'integration_operations.ai_policy (jsonb, nullable) is missing (migration 095)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'integration_calls'
                   AND column_name = 'conversation_id' AND data_type = 'uuid'
                   AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'integration_calls.conversation_id is missing (migration 095)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'integration_calls'
                   AND column_name = 'ai_preload' AND is_nullable = 'NO'
                   AND column_default = 'false') THEN
    RAISE EXCEPTION 'integration_calls.ai_preload must be NOT NULL DEFAULT false (migration 095)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.integration_calls'::regclass
                   AND contype = 'f' AND confrelid = 'public.conversations'::regclass
                   AND confdeltype = 'n') THEN
    RAISE EXCEPTION 'integration_calls.conversation_id FK must be ON DELETE SET NULL (migration 095)';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE conname IN ('account_integrations_ai_live_reads_shape',
                        'integration_operations_ai_policy_shape')
        AND contype = 'c') <> 2 THEN
    RAISE EXCEPTION 'ai_live_reads / ai_policy shape checks are missing (migration 095)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes
                 WHERE schemaname = 'public'
                   AND indexname = 'integration_calls_conversation_idx') THEN
    RAISE EXCEPTION 'integration_calls_conversation_idx is missing (migration 095)';
  END IF;
  -- /095 -----------------------------------------------------------
  -- 096 — notas de voz para la IA (n15.1) ---------------------------
  IF (SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'messages'
        AND column_name IN ('transcript', 'transcript_status')
        AND is_nullable = 'YES') <> 2 THEN
    RAISE EXCEPTION 'messages.transcript / transcript_status are missing (migration 096)';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'public.messages'::regclass
        AND contype = 'c'
        AND conname IN ('messages_transcript_status_check',
                        'messages_transcript_audio_only',
                        'messages_transcript_len')) <> 3 THEN
    RAISE EXCEPTION 'messages transcript checks are missing (migration 096)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_usage_log_mode_check'
      AND conrelid = 'public.ai_usage_log'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%transcription%'
  ) THEN
    RAISE EXCEPTION
      'ai_usage_log_mode_check does not accept ''transcription'' (migration 096)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'ai_configs'
                   AND column_name = 'voice_fallback_message'
                   AND column_default IS NOT NULL) THEN
    RAISE EXCEPTION 'ai_configs.voice_fallback_message (with its DEFAULT) is missing (migration 096)';
  END IF;
  -- /096 -----------------------------------------------------------

  -- 097: conversations.last_inbound_at + índice de última actividad
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'conversations'
                   AND column_name = 'last_inbound_at') THEN
    RAISE EXCEPTION 'conversations.last_inbound_at is missing (migration 097)';
  END IF;
  IF to_regclass('public.idx_conversations_account_last_message') IS NULL THEN
    RAISE EXCEPTION 'idx_conversations_account_last_message is missing (migration 097)';
  END IF;
  IF pg_get_functiondef('public.bump_conversation_on_inbound(uuid,text)'::regprocedure)
       NOT LIKE '%last_inbound_at%' THEN
    RAISE EXCEPTION 'bump_conversation_on_inbound does not set last_inbound_at (migration 097)';
  END IF;
  -- /097 -----------------------------------------------------------

  -- 098: endurecimiento de privilegios (auditoría 2026-11-20)
  IF pg_get_functiondef('public.enforce_profile_privilege_columns()'::regprocedure)
       NOT LIKE '%NEW.email IS DISTINCT FROM OLD.email%' THEN
    RAISE EXCEPTION 'enforce_profile_privilege_columns does not guard profiles.email (migration 098)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'profiles'
               AND policyname = 'profiles_insert') THEN
    RAISE EXCEPTION 'profiles_insert policy must not exist (migration 098)';
  END IF;
  DECLARE
    fn regprocedure;
    r text;
  BEGIN
    FOREACH fn IN ARRAY ARRAY[
      'public.record_webhook_failure(uuid, int)'::regprocedure,
      'public._bcast_bump(uuid, text, int)'::regprocedure,
      'public.recompute_broadcast_counts(uuid)'::regprocedure,
      'public.merge_duplicate_contacts()'::regprocedure,
      'public.merge_duplicate_conversations()'::regprocedure
    ] LOOP
      FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF has_function_privilege(r, fn, 'EXECUTE') THEN
          RAISE EXCEPTION '% must not execute % (migration 098)', r, fn;
        END IF;
      END LOOP;
      IF NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'service_role must execute % (migration 098)', fn;
      END IF;
    END LOOP;
  END;
  IF (SELECT count(*) FROM pg_policies
      WHERE schemaname = 'storage' AND tablename = 'objects'
        AND policyname IN (
          'Members can upload chat media', 'Members can update chat media',
          'Members can delete chat media', 'Members can upload flow media',
          'Members can update flow media', 'Members can delete flow media')
        AND coalesce(qual, with_check) LIKE '%viewer%') <> 6 THEN
    RAISE EXCEPTION 'chat/flow media write policies must exclude viewers (migration 098)';
  END IF;
  -- /098 -----------------------------------------------------------

  -- 099: the ERP link table exists and no policy lets a session in.
  IF to_regclass('public.erp_links') IS NULL THEN
    RAISE EXCEPTION 'public.erp_links is missing (migration 099)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.erp_links'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'erp_links') THEN
    RAISE EXCEPTION 'erp_links must have RLS enabled and no policies (migration 099)';
  END IF;
  -- /099 -----------------------------------------------------------

  RAISE NOTICE 'schema verification passed';
END
$$;

-- Two things this file has already been burned by, both verified in CI
-- rather than assumed:
--
-- 1. It must contain EXACTLY ONE statement. `supabase db query --file`
--    sends the whole file as a prepared statement, and a second
--    top-level statement fails with the distinctly unhelpful "cannot
--    insert multiple commands into a prepared statement" (commit
--    f91a6c8). Add assertions INSIDE the DO block above; do not append
--    a second one.
--
-- 2. A RAISE in here really does fail the job. A deliberately false
--    assertion (commit 42c7db0, run 31579334056) surfaced as
--    `failed to execute query: error: ...` and exited 1. This is not a
--    decorative green tick.
