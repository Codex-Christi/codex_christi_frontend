import { headers } from 'next/headers';
import { authFlowUrl, getAuthRoutes, publicShopPath } from '@/lib/auth/domain-routing';
import OrderDesk from './_components/OrderDesk';
import { trackingReference } from '@/lib/shop/orderTracking/access';

export const metadata = {
  title: 'Track your orders | Codex Christi Shop',
  description: 'Find your order and view saved payment, preparation and delivery updates.',
};

export default async function TrackOrderPage({ searchParams }: {
  searchParams: Promise<{ reference?: string | string[] }>;
}) {
  const { reference } = await searchParams;
  let initialReference = '';
  try { initialReference = trackingReference(reference) ?? ''; } catch { /* Ignore malformed links. */ }
  const hostname = (await headers()).get('host') ?? '';
  const routes = getAuthRoutes(hostname, true);
  return (
    <OrderDesk
      initialReference={initialReference}
      signInHref={authFlowUrl(routes.login, {
        next: publicShopPath('/shop/track-order', hostname),
      })}
    />
  );
}
