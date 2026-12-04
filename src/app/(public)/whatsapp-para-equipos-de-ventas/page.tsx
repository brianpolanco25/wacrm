import { IntentPage, intentMetadata } from '@/components/landing/intent-page';

export const metadata = intentMetadata('salesTeams');

export default function Page() {
  return <IntentPage id="salesTeams" />;
}
