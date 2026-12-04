import type { Metadata } from 'next';
import Link from 'next/link';
import {
  Braces,
  CheckCheck,
  Download,
  Filter,
  Image as ImageIcon,
  Megaphone,
  MessageSquare,
  Mic,
  PauseCircle,
  Plug,
  ShieldCheck,
  UserCheck,
  UserRoundCog,
  Users,
  Workflow,
  Zap,
  BookOpen,
  HeartHandshake,
  type LucideIcon,
} from 'lucide-react';

import { LEGAL_ENTITY } from '@/content/legal';
import { formatCount, PUBLIC_PLANS } from '@/lib/billing/public-plans';

import {
  btnOutline,
  btnPrimary,
  container,
  DEMO_HREF,
  h2,
  INTENT_PAGES,
  LandingFooter,
  LandingHeader,
  locale,
  SITE_URL,
  t,
  type IntentId,
} from './landing-page';

// #1928: one page per search intent. Copy lives in Landing.intents.<id>; every
// claim maps to the verified-claims table of
// specs/paginas-de-intencion-seo-del-crm-wacrm/design.md.

const POINTS: Record<IntentId, readonly (readonly [string, LucideIcon])[]> = {
  crmWhatsapp: [
    ['inbox', MessageSquare],
    ['contacts', Users],
    ['pipelines', Filter],
    ['broadcasts', Megaphone],
    ['coexistence', Plug],
    ['erp', HeartHandshake],
  ],
  aiChatbot: [
    ['knowledge', BookOpen],
    ['voice', Mic],
    ['images', ImageIcon],
    ['handoff', UserCheck],
    ['pause', PauseCircle],
    ['tools', Plug],
    ['flows', Workflow],
  ],
  salesTeams: [
    ['assign', UserRoundCog],
    ['pipelines', Filter],
    ['broadcasts', Megaphone],
    ['quickReplies', Zap],
    ['roles', ShieldCheck],
    ['export', Download],
    ['api', Braces],
  ],
};
const HIGHLIGHTS: Record<IntentId, readonly string[]> = {
  crmWhatsapp: ['shared', 'coexistence', 'erp'],
  aiChatbot: ['knowledge', 'voice', 'handoff'],
  salesTeams: ['assign', 'pipelines', 'roles'],
};

// Keys built from POINTS/HIGHLIGHTS; the catalogue parity test guards them.
const tk = (key: string) => t(key as never);

const ERP_PRICING_URL = 'https://erp.cabbity.com/precios/';
const lowPrice = Math.min(...PUBLIC_PLANS.map((p) => p.priceUsdMonth));

export function intentMetadata(id: IntentId): Metadata {
  const path = INTENT_PAGES.find((p) => p.id === id)!.path;
  const title = t(`intents.${id}.meta.title`);
  const description = t(`intents.${id}.meta.description`);
  const url = `${SITE_URL}${path}`;
  return {
    metadataBase: new URL(SITE_URL),
    title: { absolute: title },
    description,
    robots: { index: true, follow: true },
    alternates: { canonical: url },
    openGraph: { title, description, url, type: 'website', siteName: 'Cabbity CRM', locale: 'es_DO' },
    twitter: { card: 'summary_large_image', title, description },
  };
}

export function IntentPage({ id }: { id: IntentId }) {
  const others = INTENT_PAGES.filter((p) => p.id !== id);
  return (
    <div className="crm-landing min-h-screen bg-(--crm-bg) text-(--crm-ink)">
      <LandingHeader />
      <main>
        <section className={`${container} grid items-center gap-12 py-14 md:grid-cols-2 md:py-24`}>
          <div>
            <h1 className="text-4xl font-bold leading-[1.05] tracking-tight md:text-5xl">{t(`intents.${id}.title`)}</h1>
            <p className="mt-5 max-w-xl text-lg leading-relaxed text-(--crm-muted)">{t(`intents.${id}.subtitle`)}</p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/signup" className={btnPrimary}>{t('hero.ctaSignup')}</Link>
              <a href={DEMO_HREF} target="_blank" rel="noopener noreferrer" className={btnOutline}>{t('hero.ctaDemo')}</a>
            </div>
          </div>
          <ul className="flex flex-col gap-4 rounded-[14px] border border-(--crm-line) bg-(--crm-plum-soft) p-6">
            {HIGHLIGHTS[id].map((k) => (
              <li key={k} className="flex items-start gap-3 text-lg font-medium">
                <CheckCheck aria-hidden="true" className="mt-1 size-5 shrink-0 text-(--crm-plum)" />
                {tk(`intents.${id}.highlights.${k}`)}
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="points" className="border-y border-(--crm-line) bg-(--crm-surface) py-16 md:py-20">
          <div className={container}>
            <h2 id="points" className={h2}>{t('intents.pointsTitle')}</h2>
            <ul className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {POINTS[id].map(([k, Icon]) => (
                <li key={k} className="rounded-[14px] border border-(--crm-line) bg-(--crm-bg) p-6">
                  <Icon aria-hidden="true" className="size-6 text-(--crm-plum)" />
                  <h3 className="mt-4 text-lg font-semibold">{tk(`intents.${id}.points.${k}.title`)}</h3>
                  <p className="mt-1.5 leading-relaxed text-(--crm-muted)">{tk(`intents.${id}.points.${k}.body`)}</p>
                </li>
              ))}
            </ul>
            {id === 'crmWhatsapp' && (
              <p className="mt-8 text-(--crm-muted)">
                {t('intents.company', {
                  legalName: LEGAL_ENTITY.legalName,
                  rnc: LEGAL_ENTITY.rnc,
                  city: LEGAL_ENTITY.city,
                })}
              </p>
            )}
          </div>
        </section>

        <section className={`${container} py-16 md:py-20`}>
          <div className="rounded-[14px] border border-(--crm-line) bg-(--crm-surface) p-6 md:p-8">
            <p className="text-lg leading-relaxed">{t('intents.erpIncluded')}</p>
            <a href={ERP_PRICING_URL} className={`${btnOutline} mt-5`}>{t('intents.erpLink')}</a>
          </div>
          <p className="mt-10 text-2xl font-semibold text-(--crm-plum)">
            {t('pricing.from', { price: formatCount(lowPrice, locale) })}
          </p>
          <p className="mt-1 text-(--crm-muted)">{t('pricing.meta')}</p>
          <Link href="/precios" className={`${btnOutline} mt-6`}>{t('pricing.link')}</Link>
        </section>

        <section aria-labelledby="related" className="border-y border-(--crm-line) bg-(--crm-surface) py-16 md:py-20">
          <div className={container}>
            <h2 id="related" className={h2}>{t('intents.related')}</h2>
            <ul className="mt-6 flex flex-col gap-1">
              {others.map((p) => (
                <li key={p.id}>
                  <Link href={p.path} className="inline-flex min-h-11 items-center text-lg font-medium text-(--crm-plum) underline underline-offset-4">
                    {t(`intents.${p.id}.linkLabel`)}
                  </Link>
                </li>
              ))}
              <li>
                <Link href="/" className="inline-flex min-h-11 items-center text-lg font-medium text-(--crm-plum) underline underline-offset-4">
                  {t('intents.home')}
                </Link>
              </li>
            </ul>
          </div>
        </section>

        <section aria-labelledby="closing" className="bg-(--crm-plum-soft) py-16 md:py-20">
          <div className={container}>
            <h2 id="closing" className={`${h2} max-w-2xl`}>{t('closing.title')}</h2>
            <p className="mt-3 text-lg text-(--crm-muted)">{t('closing.body')}</p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/signup" className={btnPrimary}>{t('hero.ctaSignup')}</Link>
              <a href={DEMO_HREF} target="_blank" rel="noopener noreferrer" className={btnOutline}>{t('hero.ctaDemo')}</a>
            </div>
          </div>
        </section>
      </main>
      <LandingFooter />
    </div>
  );
}
