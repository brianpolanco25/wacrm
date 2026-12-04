import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import { PUBLIC_PLANS } from '@/lib/billing/public-plans';

import { INTENT_PAGES, LandingPage, landingJsonLd, landingMetadata } from './landing-page';

const html = renderToStaticMarkup(<LandingPage />);
const prices = PUBLIC_PLANS.map((p) => p.priceUsdMonth);
const low = Math.min(...prices);
const high = Math.max(...prices);

function leaves(node: unknown, path = ''): [string, string][] {
  if (typeof node === 'string') return [[path, node]];
  if (node && typeof node === 'object') {
    return Object.entries(node).flatMap(([k, v]) => leaves(v, path ? `${path}.${k}` : k));
  }
  return [];
}

describe('landing (#1920)', () => {
  it('has one h1, one main and the isolated light theme root', () => {
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    expect(html.match(/<main[ >]/g)).toHaveLength(1);
    expect(html).toContain('class="crm-landing ');
  });

  it('links to signup, login, pricing and the WhatsApp demo', () => {
    for (const href of ['/signup', '/login', '/precios']) {
      expect(html).toContain(`href="${href}"`);
    }
    expect(html).toContain('href="https://wa.me/18493528096?text=');
    expect(html).toContain('Agenda una demo por WhatsApp');
  });

  it('shows the entry price from PUBLIC_PLANS, never a literal in the catalogue', () => {
    expect(html).toContain(`Desde US$ ${low} al mes`);
    expect(html).toContain('Meta cobra los mensajes de WhatsApp aparte');
    const text = leaves((es as Record<string, unknown>).Landing).map(([, v]) => v).join(' ');
    expect(text).not.toContain(String(low));
  });

  it('links to every intent page (#1928)', () => {
    for (const { path } of INTENT_PAGES) expect(html).toContain(`href="${path}"`);
  });

  it('never promises a free trial', () => {
    const re = /gratis|gratuit|free|trial|prueba/i;
    expect(html).not.toMatch(re);
    for (const cat of [es, en]) {
      expect(leaves((cat as Record<string, unknown>).Landing).filter(([, v]) => re.test(v))).toEqual([]);
    }
  });

  it('has the same keys in es and en', () => {
    const keys = (c: unknown) => leaves((c as Record<string, unknown>).Landing).map(([k]) => k).sort();
    expect(keys(es)).toEqual(keys(en));
  });

  it('exports indexable metadata with canonical and Open Graph', () => {
    expect(String(landingMetadata.metadataBase)).toBe('https://crm.cabbity.com/');
    expect(landingMetadata.robots).toMatchObject({ index: true });
    expect(landingMetadata.alternates?.canonical).toBe('https://crm.cabbity.com/');
    expect(landingMetadata.openGraph).toMatchObject({
      url: 'https://crm.cabbity.com/',
      siteName: 'Cabbity CRM',
      type: 'website',
    });
    expect(landingMetadata.twitter).toMatchObject({ card: 'summary_large_image' });
  });

  it('describes a SoftwareApplication with the price range of the plans', () => {
    const graph = (landingJsonLd()['@graph'] as Record<string, unknown>[]);
    const app = graph.find((n) => n['@type'] === 'SoftwareApplication')!;
    expect(app).toMatchObject({
      applicationCategory: 'BusinessApplication',
      offers: { priceCurrency: 'USD', lowPrice: low, highPrice: high },
    });
    expect(graph.some((n) => n['@type'] === 'Organization')).toBe(true);
  });

  it('escapes < inside the JSON-LD script', () => {
    const json = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1];
    expect(json).not.toContain('<');
    expect(() => JSON.parse(json)).not.toThrow();
  });

  it('pins html, body and root to light, whatever the system scheme', () => {
    const css = readFileSync(join(process.cwd(), 'src/app/globals.css'), 'utf8');
    expect(css).toMatch(/html:has\(\.crm-landing\) body \{[^}]*color-scheme: light;[^}]*background-color: #fcfafd/);
    expect(css).toMatch(/\.crm-landing \{[^}]*color-scheme: light;[^}]*--crm-bg: #fcfafd/);
  });
});
