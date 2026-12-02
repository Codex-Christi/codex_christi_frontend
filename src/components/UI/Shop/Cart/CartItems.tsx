import { type CartVariant, useCartStore } from '@/stores/shop_stores/cartStore';
import { type FC, useRef, useState } from 'react';
import Image from 'next/image';
import SizeAndColorElem from './SizeAndColor';
import { ItemQuantityComponent } from './ItemQuantityComponent';
import CustomShopLink from '@/components/UI/Shop/HelperComponents/CustomShopLink';
import { Button } from '@/components/UI/primitives/button';
import { Trash2 } from 'lucide-react';
import GlobalProductPrice from '../GlobalShopComponents/GlobalProductPrice';
import { formatOrderMoney, type OrderPreviewTotals } from '@/lib/shop/checkout/orderMoney';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/UI/primitives/alert-dialog';
import { getCartItemAvailability, type CartItemAvailabilityMap } from './cartAvailability';
import styles from './CartRefinements.module.css';

const CartItems: FC<{
  cartItems: CartVariant[];
  availabilityByVariantId: CartItemAvailabilityMap;
  prices?: OrderPreviewTotals | null;
}> = ({ cartItems, availabilityByVariantId, prices }) => {
  const removeFromCart = useCartStore((state) => state.removeFromCart);

  const [pendingRemoveId, setPendingRemoveId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const removeTrigger = useRef<HTMLElement | null>(null);

  const requestRemove = (variantId: string, trigger: HTMLElement) => {
    removeTrigger.current = trigger;
    setPendingRemoveId(variantId);
  };

  const handleConfirmRemove = async () => {
    if (!pendingRemoveId) return;
    const id = pendingRemoveId;
    setPendingRemoveId(null);
    setRemovingId(id);
    setRemoveError(null);
    try {
      await removeFromCart(id);
    } catch (error) {
      setRemoveError(error instanceof Error ? error.message : 'We could not remove this item.');
    } finally {
      setRemovingId(null);
    }
  };

  const renderRemoveButton = (variantId: string) => (
    <Button
      type='button'
      variant='outline'
      size='sm'
      aria-label='Remove item from cart'
      title='Remove item from cart'
      name='Remove item from cart'
      disabled={removingId === variantId}
      className={`${styles.remove} flex min-h-11 min-w-11 shrink-0 items-center gap-1 border-red-400 bg-transparent font-semibold text-red-400 hover:bg-destructive/30 hover:text-red-200`}
      onClick={(event) => requestRemove(variantId, event.currentTarget)}
    >
      <Trash2 className='h-4 w-4' aria-hidden='true' />
      <span className={styles.removeLabel}>Remove</span>
    </Button>
  );

  return (
    <>
      {removeError && (
        <p role='alert' className='text-sm text-amber-200'>
          {removeError}
        </p>
      )}
      {cartItems.map((cartItem) => {
        const { itemDetail: variant, title, quantity } = cartItem;
        const { retail_price, options, product: parentID } = variant;
        const image = variant.image || variant.image_uris?.[0];
        const availability = getCartItemAvailability(availabilityByVariantId, cartItem.variantId);
        const isUnavailable = availability.status === 'unavailable';
        const isUnverified = availability.status === 'unverified';
        const productLookupKey = parentID || cartItem.slug;
        const productHref = `/shop/product/${encodeURIComponent(productLookupKey)}`;

        const linePrice = prices?.linePricesByVariantId[cartItem.variantId];
        const lineTotal = linePrice ? (
          formatOrderMoney(linePrice.lineTotalNum, prices!.currency)
        ) : (
          <GlobalProductPrice usdAmount={retail_price * quantity} />
        );

        return (
          <article key={cartItem.variantId} className={styles.item}>
            {image ? (
              <CustomShopLink href={productHref} className={styles.thumbnail}>
                <Image
                  src={image}
                  className='aspect-square h-auto w-full rounded-lg object-cover object-top'
                  width={76}
                  height={76}
                  alt={title}
                />
              </CustomShopLink>
            ) : (
              <div
                aria-hidden='true'
                className={`${styles.thumbnail} aspect-square rounded-lg bg-white/5`}
              />
            )}

            <div
              className={`${styles.details} flex min-w-0 flex-col gap-1 text-left [overflow-wrap:anywhere]`}
            >
              <CustomShopLink href={productHref}>
                <h2 className='text-base font-semibold leading-snug underline-offset-4 hover:underline sm:text-lg'>
                  {title}
                </h2>
              </CustomShopLink>

              <SizeAndColorElem options={options} className='text-sm text-white/80' />
              <p className='text-sm text-white/80'>
                {linePrice ? (
                  formatOrderMoney(linePrice.unitPriceNum, prices!.currency)
                ) : (
                  <GlobalProductPrice usdAmount={retail_price} />
                )}{' '}
                each
              </p>
              {isUnavailable && (
                <div role='status' className='mt-1 space-y-0.5 text-sm'>
                  <p className='font-bold text-amber-200'>No longer available</p>
                  <CustomShopLink
                    href={productHref}
                    className='inline-flex font-semibold text-blue-200 underline underline-offset-2'
                  >
                    Choose another available option
                  </CustomShopLink>
                </div>
              )}

              {isUnverified && (
                <p role='status' className='mt-1 text-sm font-semibold text-amber-200'>
                  Availability could not be verified. Please refresh before checkout.
                </p>
              )}
            </div>

            <div className={styles.actions}>
              <div className='flex min-w-0 max-w-full flex-wrap items-center gap-2'>
                <ItemQuantityComponent
                  cartItem={cartItem}
                  disableIncrement={isUnavailable}
                  onRequestRemove={(trigger) => requestRemove(cartItem.variantId, trigger)}
                />
                {renderRemoveButton(cartItem.variantId)}
              </div>
              <p className='ml-auto max-w-full text-right text-base font-semibold tabular-nums [overflow-wrap:anywhere]'>
                Total: {lineTotal}
              </p>
            </div>
          </article>
        );
      })}

      <AlertDialog
        open={pendingRemoveId !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoveId(null);
        }}
      >
        <AlertDialogContent
          className='bg-black/70 backdrop-blur-xl backdrop-saturate-150 border border-white/10 text-white shadow-2xl shadow-black/70 rounded-2xl max-w-md w-[90vw]'
          onCloseAutoFocus={(event) => {
            if (removeTrigger.current?.isConnected) {
              event.preventDefault();
              removeTrigger.current.focus();
            }
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Remove item?</AlertDialogTitle>
            <AlertDialogDescription className='text-gray-200'>
              This will remove the selected item from your cart. You can always add it again later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className='border border-white/25 bg-transparent text-white/80 hover:bg-white/5 hover:text-white rounded-lg px-4'>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              className='border border-red-400 bg-transparent text-red-400 hover:bg-red-500/15 hover:text-red-200 rounded-lg px-4 font-semibold'
              onClick={() => void handleConfirmRemove()}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export default CartItems;
