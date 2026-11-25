import CheckoutPage from '@/components/UI/Shop/Checkout/ProductCheckout';
import { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Checkout | Codex Christi',
  description: 'Complete your checkout for your purchase',
};

const Checkout = async ({
  searchParams,
}: {
  searchParams: Promise<{ resume?: string | string[] }>;
}) => {
  const { resume } = await searchParams;
  return <CheckoutPage resumeOrderToken={typeof resume === 'string' ? resume : undefined} />;
};

export default Checkout;
