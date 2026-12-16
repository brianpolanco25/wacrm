import { describe, it, expect } from 'vitest';
import { formatMetaStatusError } from './meta-status-error';

describe('formatMetaStatusError', () => {
  it('code + title + details', () => {
    expect(
      formatMetaStatusError([
        { code: 131049, title: 'X', error_data: { details: 'Y' } },
      ])
    ).toBe('Meta 131049: X — Y');
  });
  it('usa message si falta title', () => {
    expect(formatMetaStatusError([{ code: 1, message: 'M' }])).toBe('Meta 1: M');
  });
  it('solo code', () => {
    expect(formatMetaStatusError([{ code: 131049 }])).toBe('Meta 131049');
  });
  it('sin errores -> null', () => {
    expect(formatMetaStatusError(undefined)).toBeNull();
    expect(formatMetaStatusError([])).toBeNull();
  });
});
