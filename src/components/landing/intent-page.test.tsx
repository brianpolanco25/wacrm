import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import { LEGAL_ENTITY } from '@/content/legal';
import { PUBLIC_PLANS } from '@/lib/billing/public-plans';

import { IntentPage, intentMetadata } from './intent-page';
import { INTENT_PAGES, landingMetadata } from './landing-page';

const low = Math.min(...PUBLIC_PLANS.map((p) => p.priceUsdMonth));
const SITE = 'https://crm.cabbity.com';

function leaves(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (node && typeof node === 'object') return Object.values(node).flatMap(leaves);
  return [];
}
const intents = (c: unknown) => leaves((c as { Landing: { intents: unknown } }).Landing.intents);

describe('intent pages (#1928)', () => {
  it.each(INTENT_PAGES)('$id: one h1, one main, light theme root', ({ id }) => {
    const html = renderToStaticMarkup(<IntentPage id={id} />);
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    expect(html.match(/<main[ >]/g)).toHaveLength(1);
    expect(html).toContain('class="crm-landing ');
  });

  it.each(INTENT_PAGES)('$id: indexable metadata with own canonical and Open Graph', ({ id, path }) => {
    const m = intentMetadata(id);
    expect(m.alternates?.canonical).toBe(`${SITE}${path}`);
    expect((m.title as { absolute: string }).absolute).toBeTruthy();
    expect(m.description).toBeTruthy();
    expect(m.robots).toEqual({ index: true, follow: true });
    expect(m.openGraph).toMatchObject({
      url: `${SITE}${path}`,
      siteName: 'Cabbity CRM',
      type: 'website',
      locale: 'es_DO',
    });
    const html = renderToStaticMarkup(<IntentPage id={id} />);
    expect(html).not.toMatch(/noindex|nofollow/);
  });

  it('titles, descriptions and canonicals differ between pages and from the home', () => {
    const all = [...INTENT_PAGES.map((p) => intentMetadata(p.id)), landingMetadata];
    for (const pick of [
      (m: (typeof all)[number]) => (m.title as { absolute: string }).absolute,
      (m: (typeof all)[number]) => m.description,
      (m: (typeof all)[number]) => m.alternates?.canonical,
    ]) {
      expect(new Set(all.map(pick)).size).toBe(all.length);
    }
  });

  it.each(INTENT_PAGES)('$id: links to the other pages, home, signup and the demo; shows price and ERP notice', ({ id }) => {
    const html = renderToStaticMarkup(<IntentPage id={id} />);
    for (const o of INTENT_PAGES.filter((p) => p.id !== id)) expect(html).toContain(`href="${o.path}"`);
    for (const href of ['/', '/signup', '/precios']) expect(html).toContain(`href="${href}"`);
    expect(html).toContain('href="https://wa.me/18493528096?text=');
    expect(html).toContain(`Desde US$ ${low} al mes`);
    expect(html).toContain('Meta cobra los mensajes de WhatsApp aparte');
    expect(html).toContain('El CRM va incluido en tu plan');
    expect(html).toContain('href="https://erp.cabbity.com/precios/"');
  });

  it('only /crm-para-whatsapp shows the legal entity, read from LEGAL_ENTITY', () => {
    for (const { id } of INTENT_PAGES) {
      const html = renderToStaticMarkup(<IntentPage id={id} />);
      const has = html.includes(LEGAL_ENTITY.rnc);
      expect(has).toBe(id === 'crmWhatsapp');
      if (has) expect(html).toContain(LEGAL_ENTITY.legalName);
    }
    expect(intents(es).join(' ')).not.toContain(LEGAL_ENTITY.rnc);
  });

  it('copy makes no forbidden claim (scheduling, official, testimonials, mobile app, figures)', () => {
    const re = /programad|scheduled|oficial de Meta|official|testimon|app móvil|mobile app|\d+\s?%/i;
    for (const c of [es, en]) expect(intents(c).filter((v) => re.test(v))).toEqual([]);
  });
});
