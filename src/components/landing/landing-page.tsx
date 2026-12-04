import type { Metadata } from 'next';
import Link from 'next/link';
import { createTranslator } from 'next-intl';
import {
  Bot,
  Braces,
  CheckCheck,
  Filter,
  Megaphone,
  MessageSquare,
  Plug,
  Users,
  Workflow,
  Zap,
} from 'lucide-react';

import { CabbityMark } from '@/components/auth/cabbity-logo';
import { LEGAL_ENTITY } from '@/content/legal';
import { formatCount, PUBLIC_PLANS } from '@/lib/billing/public-plans';
import { resolveLocale } from '@/i18n/request';

import en from '../../../messages/en.json';
import es from '../../../messages/es.json';

// ============================================================
// `/` (#1920): the CRM's public landing. Static (no searchParams, no
// cookies): the middleware sends visitors with a session to /dashboard.
// Every claim maps to the verified-claims table of
// specs/landing-del-crm-en-crm-cabbity-com/design.md; no free trial, no
// figures, no testimonials (the CRM has none).
// ============================================================

/** Single source for the canonical URL: page, sitemap, robots. */
export const SITE_URL = 'https://crm.cabbity.com';

// Ventas' WhatsApp (the one on cabbity.com); the demo CTA opens a chat.
const DEMO_NUMBER = '18493528096';

export const locale = resolveLocale(process.env.NEXT_PUBLIC_APP_LOCALE);
export const t = createTranslator({
  locale,
  messages: { es, en }[locale],
  namespace: 'Landing',
});

export const DEMO_HREF = `https://wa.me/${DEMO_NUMBER}?text=${encodeURIComponent(t('hero.demoText'))}`;

/** Intent landing pages (#1928): single list for footer links, pages and sitemap. */
export const INTENT_PAGES = [
  { id: 'crmWhatsapp', path: '/crm-para-whatsapp' },
  { id: 'aiChatbot', path: '/chatbot-ia-whatsapp' },
  { id: 'salesTeams', path: '/whatsapp-para-equipos-de-ventas' },
] as const;
export type IntentId = (typeof INTENT_PAGES)[number]['id'];

const prices = PUBLIC_PLANS.map((p) => p.priceUsdMonth);
const lowPrice = Math.min(...prices);
const highPrice = Math.max(...prices);

const TITLE = t('meta.title');
const DESCRIPTION = t('meta.description');

export const landingMetadata: Metadata = {
  metadataBase: new URL(SITE_URL), // sin esto og:image sale con localhost
  title: { absolute: TITLE },
  description: DESCRIPTION,
  robots: { index: true, follow: true },
  alternates: { canonical: `${SITE_URL}/` },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: `${SITE_URL}/`,
    type: 'website',
    siteName: 'Cabbity CRM',
    locale: 'es_DO',
  },
  twitter: { card: 'summary_large_image', title: TITLE, description: DESCRIPTION },
};

export function landingJsonLd(): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'SoftwareApplication',
        name: 'Cabbity CRM',
        applicationCategory: 'BusinessApplication',
        operatingSystem: 'Web',
        url: `${SITE_URL}/`,
        description: DESCRIPTION,
        inLanguage: 'es-DO',
        offers: {
          '@type': 'AggregateOffer',
          priceCurrency: 'USD',
          lowPrice,
          highPrice,
          offerCount: PUBLIC_PLANS.length,
        },
      },
      { '@type': 'Organization', name: 'Cabbity', url: 'https://cabbity.com' },
    ],
  };
}

const MODULES = [
  ['inbox', MessageSquare],
  ['contacts', Users],
  ['pipelines', Filter],
  ['broadcasts', Megaphone],
  ['automations', Workflow],
  ['ai', Bot],
  ['quickReplies', Zap],
  ['integrations', Plug],
  ['api', Braces],
] as const;
const STEPS = ['connect', 'inbox', 'automate'] as const;
const ROLES = ['owner', 'admin', 'operator', 'viewer'] as const;

export const container = 'mx-auto w-full max-w-6xl px-5 md:px-8';
export const focus =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--crm-plum)';
const btn = `inline-flex min-h-11 items-center justify-center rounded-lg px-5 text-[15px] font-semibold transition-colors ${focus}`;
export const btnPrimary = `${btn} bg-(--crm-plum) text-white hover:bg-(--crm-plum-hover)`;
export const btnOutline = `${btn} border border-(--crm-line) bg-(--crm-surface) text-(--crm-ink) hover:bg-(--crm-plum-soft)`;
export const navLink = `inline-flex min-h-11 items-center px-2 text-[15px] font-medium text-(--crm-muted) hover:text-(--crm-ink) ${focus}`;
export const h2 = 'text-3xl font-bold tracking-tight md:text-4xl';

// A sample-conversation bubble: 18 px radius with the tail corner at 8 px.
const bubble = 'max-w-[85%] px-4 py-2.5 text-[15px] leading-snug';

export function LandingPage() {
  return (
    <div className="crm-landing min-h-screen bg-(--crm-bg) text-(--crm-ink)">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(landingJsonLd()).replace(/</g, '\\u003c'),
        }}
      />
      <LandingHeader />

      <main>
        <section className={`${container} grid items-center gap-12 py-14 md:grid-cols-2 md:py-24`}>
          <div>
            <h1 className="text-4xl font-bold leading-[1.05] tracking-tight md:text-6xl">{t('hero.title')}</h1>
            <p className="mt-5 max-w-xl text-lg leading-relaxed text-(--crm-muted)">{t('hero.subtitle')}</p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link href="/signup" className={btnPrimary}>{t('hero.ctaSignup')}</Link>
              <a href={DEMO_HREF} target="_blank" rel="noopener noreferrer" className={btnOutline}>{t('hero.ctaDemo')}</a>
              <Link href="/login" className={`${btn} text-(--crm-plum) underline underline-offset-4 ${focus}`}>{t('hero.ctaLogin')}</Link>
            </div>
          </div>
          <div>
            <p className="sr-only">{t('hero.summary')}</p>
            <div aria-hidden="true" className="rounded-[14px] border border-(--crm-line) bg-(--crm-plum-soft) p-5">
              <div className="mb-4 flex items-center justify-between text-sm">
                <span className="font-semibold text-(--crm-muted)">{t('hero.example')}</span>
                <span className="rounded-full bg-[#e3f4ea] px-2.5 py-1 text-xs font-semibold text-[#1b6b3f]">{t('hero.window')}</span>
              </div>
              <div className="flex flex-col gap-3">
                <div className={`${bubble} self-start rounded-[18px] rounded-bl-[8px] border border-(--crm-line) bg-(--crm-surface)`}>
                  {t('hero.customer1')}
                </div>
                <div className={`${bubble} self-end rounded-[18px] rounded-br-[8px] bg-(--crm-plum) text-white`}>
                  <span className="mb-1 inline-block rounded bg-white/20 px-1.5 py-0.5 text-[11px] font-bold">{t('hero.badgeAi')}</span>
                  <p>{t('hero.ai1')}</p>
                  <CheckCheck className="ml-auto mt-1 size-4 text-[#bfe0ff]" />
                </div>
                <div className={`${bubble} self-start rounded-[18px] rounded-bl-[8px] border border-(--crm-line) bg-(--crm-surface)`}>
                  {t('hero.customer2')}
                </div>
                <p className="self-center text-sm font-medium text-(--crm-muted)">{t('hero.handoff')}</p>
              </div>
            </div>
          </div>
        </section>

        <section aria-labelledby="how" className="border-y border-(--crm-line) bg-(--crm-surface) py-16 md:py-20">
          <div className={container}>
            <h2 id="how" className={h2}>{t('how.title')}</h2>
            <ol className="mt-10 grid gap-8 md:grid-cols-3">
              {STEPS.map((id, i) => (
                <li key={id}>
                  <span className="flex size-9 items-center justify-center rounded-full bg-(--crm-plum-soft) font-bold text-(--crm-plum)">{i + 1}</span>
                  <h3 className="mt-4 text-xl font-semibold">{t(`how.${id}.title`)}</h3>
                  <p className="mt-2 leading-relaxed text-(--crm-muted)">{t(`how.${id}.body`)}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section aria-labelledby="modules" className={`${container} py-16 md:py-20`}>
          <h2 id="modules" className={h2}>{t('modules.title')}</h2>
          <ul className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {MODULES.map(([id, Icon]) => (
              <li key={id} className="rounded-[14px] border border-(--crm-line) bg-(--crm-surface) p-6">
                <Icon aria-hidden="true" className="size-6 text-(--crm-plum)" />
                <h3 className="mt-4 text-lg font-semibold">{t(`modules.${id}.title`)}</h3>
                <p className="mt-1.5 leading-relaxed text-(--crm-muted)">{t(`modules.${id}.body`)}</p>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="team" className="border-y border-(--crm-line) bg-(--crm-surface) py-16 md:py-20">
          <div className={container}>
            <h2 id="team" className={h2}>{t('team.title')}</h2>
            <p className="mt-3 text-lg text-(--crm-muted)">{t('team.intro')}</p>
            <ul className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {ROLES.map((id) => (
                <li key={id} className="rounded-[14px] bg-(--crm-plum-soft) p-6">
                  <h3 className="text-lg font-semibold text-(--crm-plum)">{t(`team.${id}.name`)}</h3>
                  <p className="mt-1.5 text-(--crm-muted)">{t(`team.${id}.body`)}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section aria-labelledby="pricing" className={`${container} py-16 md:py-20`}>
          <h2 id="pricing" className={h2}>{t('pricing.title')}</h2>
          <p className="mt-4 text-2xl font-semibold text-(--crm-plum)">
            {t('pricing.from', { price: formatCount(lowPrice, locale) })}
          </p>
          <p className="mt-2 text-(--crm-muted)">{t('pricing.plans')}</p>
          <p className="mt-1 text-(--crm-muted)">{t('pricing.meta')}</p>
          <Link href="/precios" className={`${btnOutline} mt-6`}>{t('pricing.link')}</Link>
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

export function LandingHeader() {
  return (
    <header className="border-b border-(--crm-line)">
      <div className={`${container} flex min-h-16 items-center justify-between gap-4`}>
        <Link href="/" className={`flex min-h-11 items-center gap-2.5 ${focus}`}>
          <CabbityMark className="size-8 text-(--crm-plum)" />
          <span className="text-lg font-bold">Cabbity CRM</span>
        </Link>
        <nav aria-label={t('nav.label')} className="flex items-center gap-1">
          <Link href="/precios" className={`${navLink} max-sm:hidden`}>{t('nav.pricing')}</Link>
          <Link href="/developers" className={`${navLink} max-md:hidden`}>{t('nav.developers')}</Link>
          <Link href="/login" className={navLink}>{t('nav.login')}</Link>
          <Link href="/signup" className={`${btnPrimary} ml-1 max-sm:hidden`}>{t('nav.signup')}</Link>
        </nav>
      </div>
    </header>
  );
}

export function LandingFooter() {
  return (
    <footer className="border-t border-(--crm-line) py-8">
      <div className={`${container} flex flex-col gap-4 md:flex-row md:flex-wrap md:items-center md:justify-between`}>
        <p className="text-sm text-(--crm-muted)">{LEGAL_ENTITY.legalName} · {LEGAL_ENTITY.brand}</p>
        <nav aria-label={t('footer.nav')} className="flex flex-wrap gap-x-2">
          <Link href="/precios" className={navLink}>{t('footer.pricing')}</Link>
          <Link href="/developers" className={navLink}>{t('footer.developers')}</Link>
          <Link href="/privacy" className={navLink}>{t('footer.privacy')}</Link>
          <Link href="/terms" className={navLink}>{t('footer.terms')}</Link>
          <Link href="/data-deletion" className={navLink}>{t('footer.dataDeletion')}</Link>
        </nav>
        <nav aria-label={t('footer.solutions')} className="flex flex-wrap items-center gap-x-2">
          <span className="px-2 text-sm font-semibold">{t('footer.solutions')}</span>
          {INTENT_PAGES.map((p) => (
            <Link key={p.id} href={p.path} className={navLink}>{t(`intents.${p.id}.linkLabel`)}</Link>
          ))}
        </nav>
      </div>
    </footer>
  );
}
