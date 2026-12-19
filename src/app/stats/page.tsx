import type { Metadata } from 'next';
import StatsView from './StatsView';

export const metadata: Metadata = {
  title: { absolute: 'AbaPay Analytics — on-chain activity on Celo and Base' },
  description: 'Every payment into AbaPay’s vaults on Celo and Base, read directly from the chain: payments, wallets, volume and rails, each linked to its transaction.',
  alternates: { canonical: 'https://stats.abapays.com/' },
};

// Re-read the index at most every 15 minutes, as often as it gains rows (more often would only
// spend the Hobby plan's monthly Active CPU budget).
export const revalidate = 900;

export default function StatsOverviewPage() {
  return <StatsView chain={null} />;
}
