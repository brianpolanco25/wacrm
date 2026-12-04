import type { MetadataRoute } from 'next'

import { INTENT_PAGES, SITE_URL } from '@/components/landing/landing-page'

const PUBLIC_PATHS = ['/', '/precios', '/developers', '/privacy', '/terms', '/data-deletion', ...INTENT_PAGES.map((p) => p.path)]

export default function sitemap(): MetadataRoute.Sitemap {
  return PUBLIC_PATHS.map((path) => ({ url: `${SITE_URL}${path}` }))
}
