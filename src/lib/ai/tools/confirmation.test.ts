import { describe, expect, it } from 'vitest';

import { isExplicitConfirmation } from './confirmation';

describe('isExplicitConfirmation (R19)', () => {
  it.each([
    'Sí',
    'si.',
    '¡Sí!',
    'Confirmo',
    'sí, emítela',
    'SI CONFIRMO',
    '  sí   confirmo ',
    '¿si?',
  ])('accepts %j', (t) => expect(isExplicitConfirmation(t)).toBe(true));

  it.each(['ok', 'dale', 'sí pero cambia la cantidad', 'no', '', '   '])(
    'rejects %j',
    (t) => expect(isExplicitConfirmation(t)).toBe(false)
  );
});
