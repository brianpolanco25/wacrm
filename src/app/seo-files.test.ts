import { describe, expect, it } from 'vitest';

import { INTENT_PAGES } from '@/components/landing/landing-page';
import robots from './robots';
import sitemap from './sitemap';

describe('sitemap.xml (#1920)', () => {
  it('lists exactly the nine public pages, absolute under crm.cabbity.com', () => {
    expect(sitemap().map((e) => e.url)).toEqual(
      ['/', '/precios', '/developers', '/privacy', '/terms', '/data-deletion', '/crm-para-whatsapp', '/chatbot-ia-whatsapp', '/whatsapp-para-equipos-de-ventas'].map(
        (p) => `https://crm.cabbity.com${p}`
      )
    );
  });

  it('lists every INTENT_PAGES path', () => {
    const urls = sitemap().map((e) => e.url);
    for (const { path } of INTENT_PAGES) expect(urls).toContain(`https://crm.cabbity.com${path}`);
  });

  it('lists no app or auth route', () => {
    for (const { url } of sitemap()) {
      expect(url).not.toMatch(/\/(dashboard|login|signup|api)/);
    }
  });
});

describe('robots.txt (#1920)', () => {
  it('allows the site, blocks /api/ and points to the sitemap', () => {
    expect(robots()).toEqual({
      rules: { userAgent: '*', allow: '/', disallow: '/api/' },
      sitemap: 'https://crm.cabbity.com/sitemap.xml',
    });
  });
});
