import CheckoutPage from '@/components/UI/Shop/Checkout/ProductCheckout';
import { isNewCheckoutPaused } from '@/lib/shop/checkout/checkoutIntakePolicy';
import type { Metadata } from 'next';
import { connection } from 'next/server';

export const metadata: Metadata = {
  title: 'Checkout | Codex Christi',
  description: 'Complete your checkout for your purchase',
};

const Checkout = async ({
  searchParams,
}: {
  searchParams: Promise<{ resume?: string | string[] }>;
}) => {
  await connection();
  const { resume } = await searchParams;
  return (
    <CheckoutPage
      checkoutPaused={isNewCheckoutPaused()}
      resumeOrderToken={typeof resume === 'string' ? resume : undefined}
    />
  );
};

export default Checkout;
