-- ============================================================
-- 099 — enlace empresa del ERP (Cabbity) → workspace (feature 2002)
--
-- Sin políticas a propósito: solo el service role (el endpoint
-- /api/erp/provision) la lee o escribe. Una columna en `accounts`
-- dejaría a un dueño reescribir el enlace por su política de UPDATE.
-- Idempotente.
-- ============================================================

CREATE TABLE IF NOT EXISTS erp_links (
  erp_company_id text PRIMARY KEY,
  account_id     uuid NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  api_key_id     uuid REFERENCES api_keys(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE erp_links ENABLE ROW LEVEL SECURITY;
