import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type { CartVariant } from '@/stores/shop_stores/cartStore';
import {
  createCartAvailabilityMap,
  getCartVerificationIdentity,
  getCartItemAvailability,
  hasCheckoutBlockingCartItems,
} from './cartAvailability';
import {
  CART_AVAILABILITY_INPUT_LIMITS,
  mapCartAvailabilityProducts,
  parseCartAvailabilityInput,
} from '@/actions/shop/cart/cartAvailabilityInput';

describe('cart availability display', () => {
  function cartItem(variantId: string): CartVariant {
    return {
      variantId,
      quantity: 1,
      title: `Item ${variantId}`,
      slug: `item-${variantId}`,
      itemDetail: {
        _id: variantId,
        image_uris: [],
        retail_price: 20,
        is_default: false,
        title: `Variant ${variantId}`,
        options: [],
      },
    };
  }

  test('blocks checkout while any persisted cart row is not verified as available', () => {
    const cart = [cartItem('available'), cartItem('stale')];
    const availability = createCartAvailabilityMap(cart, 'available');

    assert.equal(hasCheckoutBlockingCartItems(cart, availability), false);

    availability.stale = { status: 'unavailable' };
    assert.equal(hasCheckoutBlockingCartItems(cart, availability), true);

    availability.stale = { status: 'unverified' };
    assert.equal(hasCheckoutBlockingCartItems(cart, availability), true);
  });

  test('fails closed when a cart row has no availability result yet', () => {
    const cart = [cartItem('pending')];

    assert.deepEqual(getCartItemAvailability({}, 'pending'), { status: 'checking' });
    assert.equal(hasCheckoutBlockingCartItems(cart, {}), true);
  });

  test('creates an entry for every persisted row without changing the cart data', () => {
    const cart = [cartItem('one'), cartItem('two')];
    const before = structuredClone(cart);

    assert.deepEqual(createCartAvailabilityMap(cart, 'unverified'), {
      one: { status: 'unverified' },
      two: { status: 'unverified' },
    });
    assert.deepEqual(cart, before);
  });

  test('changes verification identity when quantity or exact variant evidence changes', () => {
    const original = cartItem('one');
    const originalIdentity = getCartVerificationIdentity([original]);

    assert.notEqual(getCartVerificationIdentity([{ ...original, quantity: 2 }]), originalIdentity);
    assert.notEqual(
      getCartVerificationIdentity([
        {
          ...original,
          itemDetail: { ...original.itemDetail, sku: 'changed-sku' },
        },
      ]),
      originalIdentity,
    );
    assert.notEqual(
      getCartVerificationIdentity([
        {
          ...original,
          itemDetail: { ...original.itemDetail, sku_seller: 'storefront-sku' },
        },
      ]),
      originalIdentity,
    );
    assert.notEqual(
      getCartVerificationIdentity([
        {
          ...original,
          itemDetail: { ...original.itemDetail, supplierSku: 'supplier-sku' },
        },
      ]),
      originalIdentity,
    );
  });
});

describe('cart availability input', () => {
  function cartItem(variantId: string, overrides: Partial<CartVariant> = {}): CartVariant {
    return {
      variantId,
      quantity: 1,
      title: 'Product',
      slug: 'product',
      itemDetail: {
        _id: variantId,
        product: 'product-1',
        image_uris: [],
        retail_price: 10,
        is_default: false,
        title: 'Variant',
        options: [],
      },
      ...overrides,
    };
  }

  test('normalizes bounded cart availability selectors', () => {
    const rows = parseCartAvailabilityInput([
      cartItem(' variant-1 ', {
        itemDetail: { ...cartItem('variant-1').itemDetail, _id: 'variant-1' },
      }),
    ]);

    assert.deepEqual(
      rows.map(({ productId, variantId, quantity }) => ({ productId, variantId, quantity })),
      [{ productId: 'product-1', variantId: 'variant-1', quantity: 1 }],
    );
  });

  test('rejects too many rows, excessive line quantities, and excessive total quantity', () => {
    assert.throws(
      () =>
        parseCartAvailabilityInput(
          Array.from({ length: CART_AVAILABILITY_INPUT_LIMITS.maxRows + 1 }, (_, index) =>
            cartItem(`variant-${index}`),
          ),
        ),
      /row limit/,
    );
    assert.throws(
      () =>
        parseCartAvailabilityInput([
          cartItem('variant-1', {
            quantity: CART_AVAILABILITY_INPUT_LIMITS.maxLineQuantity + 1,
          }),
        ]),
      /invalid quantity/,
    );
    assert.throws(
      () =>
        parseCartAvailabilityInput(
          Array.from({ length: 5 }, (_, index) =>
            cartItem(`variant-${index}`, {
              quantity: CART_AVAILABILITY_INPUT_LIMITS.maxLineQuantity,
            }),
          ),
        ),
      /quantity limit/,
    );
  });

  test('rejects oversized, duplicate, and conflicting cart identities', () => {
    assert.throws(
      () =>
        parseCartAvailabilityInput([
          cartItem('x'.repeat(CART_AVAILABILITY_INPUT_LIMITS.maxIdentifierLength + 1)),
        ]),
      /variant identity/,
    );
    assert.throws(
      () => parseCartAvailabilityInput([cartItem('variant-1'), cartItem('variant-1')]),
      /duplicated/,
    );
    assert.throws(
      () =>
        parseCartAvailabilityInput([
          cartItem('variant-1'),
          cartItem('variant-1', {
            itemDetail: { ...cartItem('variant-1').itemDetail, product: 'product-2' },
          }),
        ]),
      /conflicting product identities/,
    );
    assert.throws(
      () =>
        parseCartAvailabilityInput([
          cartItem('variant-1', {
            itemDetail: { ...cartItem('variant-1').itemDetail, _id: 'variant-2' },
          }),
        ]),
      /conflicting identity data/,
    );
  });

  test('bounds concurrent live cart product resolutions', async () => {
    let active = 0;
    let peak = 0;
    const values = Array.from({ length: 12 }, (_, index) => index);

    const results = await mapCartAvailabilityProducts(values, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return value * 2;
    });

    assert.deepEqual(
      results,
      values.map((value) => value * 2),
    );
    assert.ok(peak <= CART_AVAILABILITY_INPUT_LIMITS.maxConcurrentProductResolutions);
  });
});
