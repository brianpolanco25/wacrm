import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Fija el contrato de la migración 101 en el gate; el replay
// (scripts/replay-migrations.sh) es quien ejecuta el SQL.
const SQL = fs.readFileSync(
  path.join(process.cwd(), 'supabase/migrations/101_erp_keys_webhooks_manage.sql'),
  'utf8'
);
const CODE = SQL.replace(/--[^\n]*/g, '');

describe('migración 101 — webhooks:manage para la clave del ERP', () => {
  it('R3: añade el scope a las claves vinculadas en erp_links y no revocadas', () => {
    expect(CODE).toContain("array_append(k.scopes, 'webhooks:manage')");
    expect(CODE).toContain('FROM erp_links');
    expect(CODE).toContain('l.api_key_id = k.id');
    expect(CODE).toContain('k.revoked_at IS NULL');
  });

  it('R4: es idempotente (no duplica el scope)', () => {
    expect(CODE).toContain("NOT ('webhooks:manage' = ANY (k.scopes))");
  });

  it('R5: solo escribe scopes y exige el enlace y la misma cuenta', () => {
    expect([...CODE.matchAll(/\bSET\s+(\w+)/g)].map((m) => m[1])).toEqual(['scopes']);
    expect(CODE).toContain('l.account_id = k.account_id');
  });

  it('R6: una sola sentencia, sin DDL', () => {
    expect(CODE.split(';').filter((s) => s.trim())).toHaveLength(1);
    expect(CODE).not.toMatch(/\b(CREATE|ALTER|DROP|POLICY|FUNCTION)\b/i);
  });
});
