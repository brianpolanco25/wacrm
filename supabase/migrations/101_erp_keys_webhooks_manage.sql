-- ============================================================
-- 101 — la clave del ERP gana webhooks:manage (feature 2032)
--
-- Las claves ya emitidas por /api/erp/provision llevan el ERP_SCOPES
-- anterior. Solo las vinculadas en erp_links y no revocadas; las claves
-- creadas por usuarios no se tocan. Idempotente.
-- ============================================================
UPDATE api_keys k
   SET scopes = array_append(k.scopes, 'webhooks:manage')
  FROM erp_links l
 WHERE l.api_key_id = k.id
   AND l.account_id = k.account_id
   AND k.revoked_at IS NULL
   AND NOT ('webhooks:manage' = ANY (k.scopes));
