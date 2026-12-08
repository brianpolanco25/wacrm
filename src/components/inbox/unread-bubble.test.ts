import { describe, it, expect } from 'vitest';
import { BUBBLE_AGENT, BUBBLE_SELECTION } from './message-bubble';
import { UNREAD_BADGE } from './conversation-list';

describe('#2023 bandeja', () => {
  it('burbuja saliente usa tinte suave del acento con texto pleno, no el relleno saturado', () => {
    expect(BUBBLE_AGENT).toContain('bg-primary-soft-2');
    expect(BUBBLE_AGENT).toContain('text-foreground');
    expect(BUBBLE_AGENT).not.toMatch(/bg-primary(\s|$)/);
  });
  it('la selección invierte foreground/background (visible en ambas burbujas)', () => {
    expect(BUBBLE_SELECTION).toContain('selection:bg-foreground');
    expect(BUBBLE_SELECTION).toContain('selection:text-background');
  });
  it('insignia de no leídos redonda en el acento', () => {
    expect(UNREAD_BADGE).toContain('bg-primary');
    expect(UNREAD_BADGE).toContain('rounded-full');
  });
});
