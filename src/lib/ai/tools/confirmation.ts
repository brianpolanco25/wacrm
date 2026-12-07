// ============================================================
// Confirmación explícita del cliente (#1569, R19): lista cerrada de
// respuestas que autorizan una operación con `requires_confirmation`.
// «dale», «ok» o «sí pero…» NO cuentan.
// ============================================================

const CONFIRMATIONS = new Set([
  'si',
  'confirmo',
  'si confirmo',
  'si emitela',
  'emitela',
]);

/** Minúsculas, sin tildes ni `.,;:!¡?¿`, espacios colapsados. */
export function isExplicitConfirmation(text: string): boolean {
  const normalized = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[.,;:!¡?¿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return CONFIRMATIONS.has(normalized);
}
