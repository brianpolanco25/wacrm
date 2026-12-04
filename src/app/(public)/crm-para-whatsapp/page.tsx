import { IntentPage, intentMetadata } from '@/components/landing/intent-page';

export const metadata = intentMetadata('crmWhatsapp');

export default function Page() {
  return <IntentPage id="crmWhatsapp" />;
}
