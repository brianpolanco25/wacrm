import { IntentPage, intentMetadata } from '@/components/landing/intent-page';

export const metadata = intentMetadata('aiChatbot');

export default function Page() {
  return <IntentPage id="aiChatbot" />;
}
