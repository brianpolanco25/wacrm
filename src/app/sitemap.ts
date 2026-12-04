import type { MetadataRoute } from 'next'

import { SITE_URL } from '@/components/landing/landing-page'

const PUBLIC_PATHS = ['/', '/precios', '/developers', '/privacy', '/terms', '/data-deletion']

export default function sitemap(): MetadataRoute.Sitemap {
  return PUBLIC_PATHS.map((path) => ({ url: `${SITE_URL}${path}` }))
}
