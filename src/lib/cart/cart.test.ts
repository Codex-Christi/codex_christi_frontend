import assert from 'node:assert/strict';
import test, { type TestContext, describe } from 'node:test';
import {
  workAsyncStorage,
  type WorkStore,
} from 'next/dist/server/app-render/work-async-storage.external';
import { workUnitAsyncStorage } from 'next/dist/server/app-render/work-unit-async-storage.external';
import { createRequestStoreForAPI } from 'next/dist/server/async-storage/request-store';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/shop/cart/route';
import { obfuscateBrowserText } from '@/lib/crypto/browserObfuscatedStorage';
import { finalizeCanonicalOrderSnapshot } from '@/lib/paypal/orderSnapshot/canonicalize';
import {
  CANONICAL_ORDER_SNAPSHOT_HASH_ALGORITHM,
  CANONICAL_ORDER_SNAPSHOT_VERSION,
} from '@/lib/paypal/orderSnapshot/types';
import { getCanonicalPaymentProjectionState } from '@/lib/paypal/txLedger/canonicalPaymentProjectionState';
import { buildAuthSessionCookies } from '@/lib/session/session-cookies';
import { CartController, type CartView } from './controller';
import {
  consumeCartPurchase,
  createCartDocument,
  editCart,
  MAX_CART_QUANTITY,
  mergeGuestCart,
  normalizeCartDocument,
  normalizeCartLine,
  normalizeCartLines,
  projectCart,
  reconcileCart,
  resolveCartConflict,
  settleCartWrite,
} from './model';
import { cartDjangoRequest, parseCartMutation, readRemoteCart } from './protocol';
import { getCapturedCartPurchase } from './purchase';
import { CartRepository } from './repository';
import {
  CART_KEY_FIXTURE,
  cartLine,
  deferred,
  MemoryCartDriver,
  MemoryLegacyStorage,
  memoryRepository,
} from './test-support';
import { cartTransport, CartTransportError } from './transport';
import type { CartDocument, CartFlight, CartVariant } from './types';

describe('cart model', () => {
  function account(lines: CartVariant[] = []) {
    return reconcileCart(createCartDocument('user:alice', 'account'), lines);
  }

  function quantity(document: CartDocument, variantId = 'shirt-m') {
    return projectCart(document).find((item) => item.variantId === variantId)?.quantity ?? 0;
  }

  function sending(document: CartDocument, kind: CartFlight['kind'] = 'update'): CartDocument {
    const edit = document.edits['shirt-m'];
    const flight: CartFlight = {
      editId: edit.id,
      variantId: 'shirt-m',
      quantity: edit.quantity,
      baseQuantity: edit.baseQuantity ?? 0,
      kind,
      phase: 'sending',
    };
    return { ...document, flights: { ...document.flights, 'shirt-m': flight } };
  }

  test('invalid quantities and mismatched variant metadata never enter the cart', () => {
    const guest = createCartDocument('guest', 'guest');
    for (const value of [-1, 0, 0.5, Number.NaN, Infinity, MAX_CART_QUANTITY + 1]) {
      assert.equal(normalizeCartLine(cartLine('shirt-m', value)), null);
      assert.throws(() =>
        editCart(guest, { type: 'add', line: cartLine('shirt-m', value) }, 'edit'),
      );
    }
    assert.equal(normalizeCartLine({ ...cartLine(), variantId: '../shirt' }), null);
    for (const reserved of ['constructor', 'toString', '__proto__'])
      assert.equal(normalizeCartLine(cartLine(reserved)), null);
    assert.equal(
      normalizeCartLine({ ...cartLine(), itemDetail: { ...cartLine().itemDetail, _id: 'other' } }),
      null,
    );
    const full = editCart(
      guest,
      { type: 'add', line: cartLine('shirt-m', MAX_CART_QUANTITY) },
      'edit',
    );
    assert.throws(() => editCart(full, { type: 'add', line: cartLine() }, 'overflow'));
  });

  test('recovery keeps valid saved lines and coalesces duplicates without trusting arbitrary fields', () => {
    const recovered = normalizeCartLines([
      cartLine('shirt-m', 2),
      { variantId: 'damaged', quantity: 1, itemDetail: null },
      { ...cartLine('shirt-m', 3), injected: 'discard' },
      {
        ...cartLine('hat'),
        itemDetail: { ...cartLine('hat').itemDetail, retail_price: Number.NaN },
      },
    ]);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].quantity, 5);
    assert.equal('injected' in recovered[0], false);
  });

  test('guest commands apply immediately and cancelling an unsent addition leaves no remote tombstone', () => {
    let guest = editCart(
      createCartDocument('guest', 'guest'),
      { type: 'add', line: cartLine('shirt-m', 2) },
      'a',
    );
    guest = editCart(guest, { type: 'setQuantity', variantId: 'shirt-m', quantity: 1 }, 'b');
    assert.equal(quantity(guest), 1);
    guest = editCart(guest, { type: 'remove', variantId: 'shirt-m' }, 'c');
    assert.deepEqual(projectCart(guest), []);
    assert.deepEqual(guest.edits, {});
    assert.throws(() =>
      editCart(guest, { type: 'setQuantity', variantId: 'shirt-m', quantity: 2 }, 'd'),
    );
  });

  test('an addition before the first server read is combined once, not added on every refresh', () => {
    let document = editCart(
      createCartDocument('user:alice', 'account'),
      { type: 'add', line: cartLine('shirt-m', 2) },
      'a',
    );
    assert.equal(quantity(document), 2);
    document = reconcileCart(document, [cartLine('shirt-m', 3)]);
    assert.equal(quantity(document), 5);
    assert.equal(document.edits['shirt-m'].baseQuantity, 3);
    assert.equal(document.edits['shirt-m'].merge, undefined);
    document = reconcileCart(document, [cartLine('shirt-m', 3)]);
    assert.equal(quantity(document), 5);
  });

  test('removing a pre-hydration contribution does not delete the unknown account cart', () => {
    let document = editCart(
      createCartDocument('user:alice', 'account'),
      { type: 'add', line: cartLine('shirt-m', 2) },
      'a',
    );
    document = editCart(document, { type: 'remove', variantId: 'shirt-m' }, 'b');
    document = reconcileCart(document, [cartLine('shirt-m', 3)]);
    assert.equal(quantity(document), 3);
    assert.deepEqual(document.edits, {});
  });

  test('remote refreshes retain pending decreases and removals instead of restoring larger quantities', () => {
    let document = account([cartLine('shirt-m', 4), cartLine('hat', 2)]);
    document = editCart(document, { type: 'setQuantity', variantId: 'shirt-m', quantity: 1 }, 'a');
    document = editCart(document, { type: 'remove', variantId: 'hat' }, 'b');
    document = reconcileCart(document, [
      cartLine('shirt-m', 4),
      cartLine('hat', 2),
      cartLine('bag'),
    ]);
    assert.equal(quantity(document), 1);
    assert.equal(quantity(document, 'hat'), 0);
    assert.equal(quantity(document, 'bag'), 1);
    assert.equal(document.edits.hat.quantity, 0);
  });

  test('different-item remote changes merge automatically while the same-item change becomes a conflict', () => {
    let document = editCart(
      account([cartLine('shirt-m', 3)]),
      { type: 'setQuantity', variantId: 'shirt-m', quantity: 2 },
      'a',
    );
    document = reconcileCart(document, [cartLine('shirt-m', 4), cartLine('hat', 2)]);
    assert.equal(quantity(document), 2);
    assert.equal(quantity(document, 'hat'), 2);
    assert.deepEqual(document.edits['shirt-m'].conflict, { remoteQuantity: 4 });
    const local = resolveCartConflict(document, 'shirt-m', 'local', 'choice');
    assert.equal(local.edits['shirt-m'].baseQuantity, 4);
    assert.equal(local.edits['shirt-m'].conflict, undefined);
    assert.equal(quantity(reconcileCart(local, [cartLine('shirt-m', 4)])), 2);
    assert.deepEqual(reconcileCart(local, [cartLine('shirt-m', 5)]).edits['shirt-m'].conflict, {
      remoteQuantity: 5,
    });
    const remote = resolveCartConflict(document, 'shirt-m', 'remote', 'choice');
    assert.equal(quantity(remote), 4);
    assert.equal(remote.edits['shirt-m'], undefined);
  });

  test('a successful write acknowledges its sent version and preserves an edit made while it was in flight', () => {
    let document = editCart(account([cartLine()]), { type: 'add', line: cartLine() }, 'first');
    document = sending(document);
    const flight = document.flights['shirt-m'];
    document = editCart(document, { type: 'add', line: cartLine() }, 'newer');
    document = settleCartWrite(document, flight, [cartLine('shirt-m', 2)]);
    assert.equal(quantity(document), 3);
    assert.equal(document.edits['shirt-m'].id, 'newer');
    assert.equal(document.edits['shirt-m'].baseQuantity, 2);
    assert.deepEqual(document.flights, {});
  });

  test('an in-flight addition followed by removal survives acknowledgement as a pending removal', () => {
    let document = editCart(account(), { type: 'add', line: cartLine() }, 'add');
    document = sending(document, 'add');
    const flight = document.flights['shirt-m'];
    document = editCart(document, { type: 'remove', variantId: 'shirt-m' }, 'remove');
    document = settleCartWrite(document, flight, [cartLine()]);
    assert.equal(quantity(document), 0);
    assert.equal(document.edits['shirt-m'].quantity, 0);
    assert.equal(document.edits['shirt-m'].baseQuantity, 1);
  });

  test('a stale response from a replaced flight cannot alter the current document', () => {
    const document = sending(
      editCart(account([cartLine()]), { type: 'add', line: cartLine() }, 'current'),
    );
    assert.equal(
      settleCartWrite(document, { ...document.flights['shirt-m'], editId: 'old' }, []),
      document,
    );
  });

  test('an uncertain additive write remains recorded and requires reconciliation rather than blind replay', () => {
    let document = sending(
      editCart(account(), { type: 'add', line: cartLine('shirt-m', 2) }, 'a'),
      'add',
    );
    document.flights['shirt-m'] = { ...document.flights['shirt-m'], phase: 'uncertain' };
    document = reconcileCart(document, [cartLine('shirt-m', 2)]);
    assert.equal(document.flights['shirt-m'].phase, 'uncertain');
    assert.equal(document.edits['shirt-m'].id, 'a');
    assert.deepEqual(document.edits['shirt-m'].conflict, { remoteQuantity: 2 });
  });

  test('a mismatched write readback is visible as a conflict instead of losing the local quantity', () => {
    let document = sending(editCart(account([cartLine()]), { type: 'add', line: cartLine() }, 'a'));
    document = settleCartWrite(document, document.flights['shirt-m'], [cartLine('shirt-m', 4)]);
    assert.equal(quantity(document), 2);
    assert.equal(document.flights['shirt-m'].phase, 'uncertain');
    assert.deepEqual(document.edits['shirt-m'].conflict, { remoteQuantity: 4 });
  });

  test('guest import is recorded once and the same saved contribution cannot inflate a later refresh', () => {
    const guest = editCart(
      createCartDocument('guest', 'guest-one'),
      { type: 'add', line: cartLine('shirt-m', 2) },
      'guest-edit',
    );
    let document = mergeGuestCart(account([cartLine('shirt-m', 3)]), guest, () => 'merge');
    assert.equal(quantity(document), 5);
    document = mergeGuestCart(document, guest, () => 'duplicate');
    assert.equal(quantity(document), 5);
    assert.deepEqual(document.importedGuestIds, ['guest-one']);
    assert.equal(quantity(reconcileCart(document, [cartLine('shirt-m', 3)])), 5);
    assert.throws(() =>
      mergeGuestCart(createCartDocument('guest', 'guest-two'), guest, () => 'invalid'),
    );
  });

  test('an empty guest cart does not consume the import identity before later guest additions', () => {
    const document = account([cartLine('shirt-m', 3)]);
    let guest = createCartDocument('guest', 'empty-guest');
    assert.equal(
      mergeGuestCart(document, guest, () => 'empty'),
      document,
    );
    guest = editCart(guest, { type: 'add', line: cartLine('shirt-m', 2) }, 'guest-add');
    assert.equal(quantity(mergeGuestCart(document, guest, () => 'merge')), 5);
  });

  test('clear records only known lines, preserving a different item added remotely afterwards', () => {
    let document = editCart(account([cartLine(), cartLine('hat')]), { type: 'clear' }, 'clear');
    document = reconcileCart(document, [cartLine(), cartLine('hat'), cartLine('bag')]);
    assert.deepEqual(
      projectCart(document).map((item) => item.variantId),
      ['bag'],
    );
    assert.equal(document.edits['shirt-m'].quantity, 0);
    assert.equal(document.edits.hat.quantity, 0);
  });

  test('purchase consumption removes the purchased quantity once and retains later additions and other lines', () => {
    let document = editCart(
      createCartDocument('guest', 'guest'),
      { type: 'add', line: cartLine('shirt-m', 2) },
      'initial',
    );
    const purchased = [{ variantId: 'shirt-m', quantity: 2, lineage: document.lineage['shirt-m'] }];
    document = editCart(document, { type: 'add', line: cartLine('shirt-m', 3) }, 'later-add');
    document = editCart(document, { type: 'add', line: cartLine('hat', 4) }, 'hat');
    document = consumeCartPurchase(document, 'order-one', purchased, () => 'consume');
    assert.equal(quantity(document), 3);
    assert.equal(quantity(document, 'hat'), 4);
    assert.equal(
      consumeCartPurchase(document, 'order-one', purchased, () => 'duplicate'),
      document,
    );
  });

  test('purchase cleanup cannot remove a new incarnation of a removed and re-added item', () => {
    let document = editCart(
      createCartDocument('guest', 'guest'),
      { type: 'add', line: cartLine('shirt-m', 2) },
      'initial',
    );
    const purchased = [{ variantId: 'shirt-m', quantity: 2, lineage: document.lineage['shirt-m'] }];
    document = editCart(document, { type: 'remove', variantId: 'shirt-m' }, 'remove');
    document = editCart(document, { type: 'add', line: cartLine() }, 'replacement');
    document = consumeCartPurchase(document, 'order-one', purchased, () => 'consume');
    assert.equal(quantity(document), 1);
    assert.equal(document.lineage['shirt-m'], 'replacement');
  });

  test('persisted account documents are scoped, validated, and retain only matching checkout snapshots', () => {
    const document = editCart(
      account([cartLine()]),
      { type: 'add', line: cartLine('hat', 2) },
      'hat',
    );
    const stored = {
      ...document,
      edits: { ...document.edits, bad: { quantity: 'two' } },
      lineage: undefined,
      checkoutSnapshots: {
        valid: {
          owner: document.owner,
          cartId: document.cartId,
          lines: [{ variantId: 'shirt-m', quantity: 1 }],
        },
        other: {
          owner: 'user:bob',
          cartId: document.cartId,
          lines: [{ variantId: 'shirt-m', quantity: 1 }],
        },
      },
    };
    assert.equal(normalizeCartDocument(stored, 'user:bob'), null);
    const recovered = normalizeCartDocument(stored, 'user:alice');
    assert.ok(recovered);
    assert.equal(quantity(recovered, 'hat'), 2);
    assert.equal(recovered.edits.bad, undefined);
    assert.deepEqual(Object.keys(recovered.checkoutSnapshots), ['valid']);
    assert.ok(recovered.lineage['shirt-m']);
  });
});

describe('cart repository', () => {
  test('legacy carts migrate once across repository instances while preserving their recovery copy', async () => {
    const driver = new MemoryCartDriver();
    const legacy = new MemoryLegacyStorage();
    const original = await obfuscateBrowserText(
      JSON.stringify({
        state: { variants: [cartLine('shirt-m', 2), { quantity: 'damaged' }] },
        version: 0,
      }),
      CART_KEY_FIXTURE,
      'cart-storage',
    );
    legacy.setItem('cart-storage', original);
    const repository = memoryRepository(driver, legacy);
    assert.equal(projectCart(await repository.read('guest'))[0].quantity, 2);
    await repository.update('guest', (document) =>
      editCart(document, { type: 'add', line: cartLine('hat') }, 'add-hat'),
    );
    const reloaded = memoryRepository(driver, legacy);
    assert.deepEqual(
      projectCart(await reloaded.read('guest')).map((line) => [line.variantId, line.quantity]),
      [
        ['shirt-m', 2],
        ['hat', 1],
      ],
    );
    assert.equal(legacy.getItem('cart-storage'), original);
  });

  test('a decryption failure preserves the original instead of recording a completed migration', async () => {
    const driver = new MemoryCartDriver();
    const legacy = new MemoryLegacyStorage();
    legacy.setItem('cart-storage', 'ob1.unreadable.ciphertext');
    await assert.rejects(memoryRepository(driver, legacy).read('guest'), /original copy is safe/);
    assert.equal(legacy.getItem('cart-storage'), 'ob1.unreadable.ciphertext');
    assert.equal(driver.records.has('migration:cart-storage:v1'), false);
    assert.equal(driver.records.has('cart:guest'), false);
  });
  test('legacy migration waits for the original runtime key and can retry without losing the existing cart', async () => {
    const driver = new MemoryCartDriver();
    const legacy = new MemoryLegacyStorage();
    const original = await obfuscateBrowserText(
      JSON.stringify({ state: { variants: [cartLine('shirt-m', 2)] }, version: 0 }),
      CART_KEY_FIXTURE,
      'cart-storage',
    );
    legacy.setItem('cart-storage', original);
    let unavailable = true;
    const repository = new CartRepository(driver, () => legacy, undefined, async () => {
      if (unavailable) throw new Error('Runtime configuration unavailable.');
      return CART_KEY_FIXTURE;
    });
    await assert.rejects(repository.read('guest'), /original copy is safe/);
    assert.equal(legacy.getItem('cart-storage'), original);
    assert.equal(driver.records.has('migration:cart-storage:v1'), false);
    assert.equal(driver.records.has('cart:guest'), false);
    unavailable = false;
    assert.equal(projectCart(await repository.read('guest'))[0].quantity, 2);
    assert.equal(legacy.getItem('cart-storage'), original);
  });

  test('transactions combine independent tab edits and same-item increments from fresh stored state', async () => {
    const driver = new MemoryCartDriver();
    const firstTab = memoryRepository(driver);
    const secondTab = memoryRepository(driver);
    await Promise.all([firstTab.read('guest'), secondTab.read('guest')]);
    await Promise.all([
      firstTab.update('guest', (document) =>
        editCart(document, { type: 'add', line: cartLine() }, 'first'),
      ),
      secondTab.update('guest', (document) =>
        editCart(document, { type: 'add', line: cartLine('hat', 2) }, 'second'),
      ),
    ]);
    await Promise.all([
      firstTab.update('guest', (document) =>
        editCart(document, { type: 'add', line: cartLine() }, 'third'),
      ),
      secondTab.update('guest', (document) =>
        editCart(document, { type: 'add', line: cartLine() }, 'fourth'),
      ),
    ]);
    assert.deepEqual(
      projectCart(await firstTab.read('guest')).map((line) => [line.variantId, line.quantity]),
      [
        ['shirt-m', 3],
        ['hat', 2],
      ],
    );
  });

  test('concurrent sign-in adoption combines guest quantities once and atomically creates a fresh guest cart', async () => {
    const driver = new MemoryCartDriver();
    const firstTab = memoryRepository(driver);
    const secondTab = memoryRepository(driver);
    await firstTab.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    await firstTab.update('guest', (document) =>
      editCart(document, { type: 'add', line: cartLine('shirt-m', 2) }, 'guest'),
    );
    const guestId = (await firstTab.read('guest')).cartId;
    await Promise.all([firstTab.adoptGuest('user:alice'), secondTab.adoptGuest('user:alice')]);
    const account = await firstTab.read('user:alice');
    assert.equal(projectCart(account)[0].quantity, 5);
    assert.deepEqual(account.importedGuestIds, [guestId]);
    const guest = await firstTab.read('guest');
    assert.notEqual(guest.cartId, guestId);
    assert.deepEqual(projectCart(guest), []);
    assert.equal(projectCart(await secondTab.adoptGuest('user:alice'))[0].quantity, 5);
  });

  test('account carts remain isolated and malformed stored documents are preserved for recovery', async () => {
    const driver = new MemoryCartDriver();
    const repository = memoryRepository(driver);
    await repository.update('user:alice', (document) =>
      editCart(document, { type: 'add', line: cartLine() }, 'alice'),
    );
    await repository.update('user:bob', (document) =>
      editCart(document, { type: 'add', line: cartLine('hat') }, 'bob'),
    );
    assert.equal(projectCart(await repository.read('user:alice'))[0].variantId, 'shirt-m');
    assert.equal(projectCart(await repository.read('user:bob'))[0].variantId, 'hat');
    const damaged = { ...createCartDocument('user:alice', 'saved'), version: 99 };
    driver.records.set('cart:user:alice', damaged);
    await assert.rejects(repository.read('user:alice'), /original copy has been preserved/);
    assert.deepEqual(driver.records.get('cart:user:alice'), damaged);
  });

  test('unchanged refreshes and duplicate purchase cleanup do not rewrite or announce the cart', async () => {
    const driver = new MemoryCartDriver();
    let announcements = 0;
    const repository = new CartRepository(
      driver,
      () => undefined,
      () => {
        announcements += 1;
      },
    );
    const original = await repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    announcements = 0;
    const unchanged = await repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    assert.equal(unchanged.revision, original.revision);
    assert.equal(announcements, 0);

    const purchased = [{ variantId: 'shirt-m', quantity: 1, lineage: original.lineage['shirt-m'] }];
    const consumed = await repository.update('user:alice', (document) =>
      consumeCartPurchase(document, 'order-one', purchased, () => 'consume'),
    );
    const repeated = await repository.update('user:alice', (document) =>
      consumeCartPurchase(document, 'order-one', purchased, () => 'duplicate'),
    );
    assert.equal(repeated.revision, consumed.revision);
    assert.equal(projectCart(repeated)[0].quantity, 2);
    assert.equal(announcements, 1);
  });

  test('empty account initialization has a stable stored identity without announcing an item change', async () => {
    const driver = new MemoryCartDriver();
    let announcements = 0;
    const repository = new CartRepository(
      driver,
      () => undefined,
      () => {
        announcements += 1;
      },
    );
    const adopted = await repository.adoptGuest('user:alice');
    assert.equal((await repository.read('user:alice')).cartId, adopted.cartId);
    assert.equal((await repository.adoptGuest('user:alice')).cartId, adopted.cartId);
    const untouched = await repository.update('user:bob', (document) => document);
    assert.equal((await repository.read('user:bob')).cartId, untouched.cartId);
    assert.equal(announcements, 0);
  });

  test('the IndexedDB lease serializes sync across tabs and releases after completion', async () => {
    const driver = new MemoryCartDriver();
    const firstTab = memoryRepository(driver);
    const secondTab = memoryRepository(driver);
    const started = deferred();
    const finish = deferred();
    const first = firstTab.withLease('user:alice', async (ownsLease) => {
      assert.equal(await ownsLease(), true);
      started.resolve();
      await finish.promise;
    });
    await started.promise;
    let overlapped = false;
    assert.equal(
      await secondTab.withLease('user:alice', async () => {
        overlapped = true;
      }),
      false,
    );
    assert.equal(overlapped, false);
    finish.resolve();
    assert.equal(await first, true);
    assert.equal(await secondTab.withLease('user:alice', async () => {}), true);
  });

  test('checkout ownership and captured lineages survive reload within their original account', async () => {
    const driver = new MemoryCartDriver();
    const repository = memoryRepository(driver);
    const document = await repository.update('user:alice', (document) =>
      editCart(document, { type: 'add', line: cartLine('shirt-m', 2) }, 'line-one'),
    );
    await repository.recordCheckout('order-one', {
      owner: document.owner,
      cartId: document.cartId,
      lines: projectCart(document).map((line) => ({
        variantId: line.variantId,
        quantity: line.quantity,
        lineage: document.lineage[line.variantId],
      })),
    });
    const reloaded = new CartRepository(driver, () => undefined);
    assert.equal(await reloaded.purchaseOwner('order-one'), 'user:alice');
    assert.equal(
      (await reloaded.read('user:alice')).checkoutSnapshots['order-one'].lines[0].lineage,
      'line-one',
    );
    assert.deepEqual((await reloaded.read('user:bob')).checkoutSnapshots, {});
  });

  test('recording a guest checkout concurrently with adoption binds it to the account atomically', async () => {
    const repository = memoryRepository();
    const guest = await repository.update('guest', (document) =>
      editCart(document, { type: 'add', line: cartLine('shirt-m', 2) }, 'guest-line'),
    );
    const snapshot = {
      owner: guest.owner,
      cartId: guest.cartId,
      lines: [{ variantId: 'shirt-m', quantity: 2, lineage: guest.lineage['shirt-m'] }],
    };
    const [, account] = await Promise.all([
      repository.recordCheckout('race-order', snapshot),
      repository.adoptGuest('user:alice'),
    ]);
    assert.equal(await repository.purchaseOwner('race-order'), 'user:alice');
    const stored = await repository.read('user:alice');
    assert.equal(stored.checkoutSnapshots['race-order'].cartId, account.cartId);
    assert.equal(
      stored.checkoutSnapshots['race-order'].lines[0].lineage,
      stored.lineage['shirt-m'],
    );
  });
});

describe('cart transport', () => {
  const ownerId = 'user-a';
  const line: CartVariant = {
    variantId: 'variant-m',
    quantity: 2,
    title: 'Saved hoodie',
    slug: 'saved-hoodie',
    itemDetail: {
      _id: 'variant-m',
      product: 'product-a',
      sku: 'HOODIE-M',
      title: 'Variant title',
      retail_price: 40,
      is_default: false,
      image_uris: [],
      options: [],
    },
  };

  function remoteItem() {
    return {
      variant_id: line.variantId,
      quantity: line.quantity,
      slug: line.slug,
      item_detail: line.itemDetail,
    };
  }

  test('Django snake-case records map into the shared cart model without trusting totals', () => {
    const items = readRemoteCart(
      { success: true, data: { user: ownerId, items: [remoteItem()], total_price: 'untrusted' } },
      ownerId,
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].variantId, line.variantId);
    assert.equal(items[0].quantity, 2);
    assert.equal(items[0].title, 'Variant title');
    assert.equal(items[0].itemDetail.product, 'product-a');
    assert.deepEqual(
      readRemoteCart(
        { success: true, data: { items: [{ variant_id: 'removed', quantity: 0 }] } },
        ownerId,
      ),
      [],
    );
  });

  test('unreadable, duplicate and wrong-account server records never silently become an empty cart', () => {
    const bad = [
      { success: false, data: { items: [] } },
      { success: true, data: { items: 'not-an-array' } },
      { success: true, data: { items: [{ ...remoteItem(), quantity: -1 }] } },
      { success: true, data: { items: [{ ...remoteItem(), item_detail: {} }] } },
      { success: true, data: { items: [remoteItem(), remoteItem()] } },
      { success: true, data: { user: 'user-b', items: [remoteItem()] } },
    ];
    for (const payload of bad) assert.throws(() => readRemoteCart(payload, ownerId));
  });

  test('existing Django endpoints receive only the documented mutation fields', () => {
    const add = cartDjangoRequest(parseCartMutation({ ownerId, action: 'add', item: line }));
    assert.equal(add.path, '/cart/add-items');
    assert.equal(add.init.method, 'POST');
    const added = JSON.parse(add.init.body).items[0];
    assert.equal(added.itemDetail.title, line.title);
    assert.equal(added.title, undefined);
    assert.equal(added.variantId, line.variantId);
    const update = cartDjangoRequest(parseCartMutation({ ownerId, action: 'update', item: line }));
    assert.equal(update.init.method, 'PATCH');
    assert.equal(update.path, '/cart/update-items');
    assert.deepEqual(JSON.parse(update.init.body), {
      items: [{ variantId: line.variantId, quantity: 2 }],
    });
    const remove = cartDjangoRequest(
      parseCartMutation({
        ownerId,
        action: 'remove',
        item: { variantId: line.variantId, quantity: 0 },
      }),
    );
    assert.equal(remove.path, '/cart/remove-items');
    assert.deepEqual(JSON.parse(remove.init.body), { items: [{ variantId: line.variantId }] });
  });

  test('invalid quantities and undocumented actions are rejected before remote writes', () => {
    for (const quantity of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648]) {
      assert.throws(() =>
        parseCartMutation({
          ownerId,
          action: 'update',
          item: { variantId: 'variant-m', quantity },
        }),
      );
    }
    for (const action of ['clear', 'replace', 'constructor', 'toString']) {
      assert.throws(() => parseCartMutation({ ownerId, action, item: line }));
    }
    assert.throws(() =>
      parseCartMutation({ ownerId: '../other-account', action: 'add', item: line }),
    );
  });

  test('browser reads stay same-origin and never contain bearer credentials', async (t) => {
    const fetchMock = t.mock.method(
      globalThis,
      'fetch',
      async (_url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('x-cart-owner'), ownerId);
        assert.equal(headers.get('authorization'), null);
        assert.equal(init?.credentials, 'same-origin');
        assert.equal(init?.cache, 'no-store');
        return Response.json({ success: true, ownerId, items: [line] });
      },
    );
    const result = await cartTransport.read(ownerId);
    assert.equal(result[0].quantity, 2);
    assert.equal(fetchMock.mock.calls[0].arguments[0], '/next-api/shop/cart');
  });

  test('an account switch or malformed successful read cannot hydrate another account cart', async (t) => {
    const responses = [
      { success: true, ownerId: 'user-b', items: [line] },
      { success: true, ownerId, items: [{ ...line, quantity: -3 }] },
    ];
    t.mock.method(globalThis, 'fetch', async () => Response.json(responses.shift()));
    for (let count = 0; count < 2; count += 1) {
      await assert.rejects(
        cartTransport.read(ownerId),
        (error: unknown) => error instanceof CartTransportError && !error.uncertain,
      );
    }
  });

  test('definite auth/validation rejections and pre-forward outages are distinguished from uncertain writes', async (t) => {
    let status = 401;
    let uncertain = false;
    t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ success: false, message: 'Not applied.', uncertain }, { status }),
    );
    for (status of [400, 401, 403, 409, 503]) {
      await assert.rejects(
        cartTransport.write(ownerId, 'add', line),
        (error: unknown) =>
          error instanceof CartTransportError && error.status === status && !error.uncertain,
      );
    }
    status = 502;
    uncertain = true;
    await assert.rejects(
      cartTransport.write(ownerId, 'add', line),
      (error: unknown) => error instanceof CartTransportError && error.uncertain,
    );
  });

  test('lost write responses stay uncertain and are never automatically replayed', async (t) => {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('Network lost');
    });
    await assert.rejects(
      cartTransport.write(ownerId, 'add', line),
      (error: unknown) => error instanceof CartTransportError && error.uncertain,
    );
    assert.equal(fetchMock.mock.callCount(), 1);
    await assert.rejects(
      cartTransport.read(ownerId),
      (error: unknown) => error instanceof CartTransportError && !error.uncertain,
    );
  });

  test('invalid successful acknowledgements are uncertain, while cancellation before send stays queued', async (t) => {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('invalid-json'));
    await assert.rejects(
      cartTransport.write(ownerId, 'update', line),
      (error: unknown) => error instanceof CartTransportError && error.uncertain,
    );
    assert.equal(fetchMock.mock.callCount(), 1);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      cartTransport.write(ownerId, 'add', line, controller.signal),
      (error: unknown) => error instanceof CartTransportError && !error.uncertain,
    );
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  test('update and remove browser payloads omit stale display metadata', async (t) => {
    const bodies: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ success: true, ownerId });
    });
    await cartTransport.write(ownerId, 'update', line);
    await cartTransport.write(ownerId, 'remove', { ...line, quantity: 0 });
    assert.deepEqual(bodies, [
      { ownerId, action: 'update', item: { variantId: line.variantId, quantity: 2 } },
      { ownerId, action: 'remove', item: { variantId: line.variantId } },
    ]);
  });
});

describe('cart controller', () => {
  function fixture(
    t: TestContext,
    driver = new MemoryCartDriver(),
    legacy = new MemoryLegacyStorage(),
  ) {
    const repository = memoryRepository(driver, legacy);
    const views: CartView[] = [];
    const references: CartView[] = [];
    const remote = new Map<string, CartVariant[]>();
    const writes: { owner: string; action: string; line: CartVariant }[] = [];
    let online = false;
    let readCount = 0;
    const transport = {
      read: async (owner: string) => {
        readCount += 1;
        return structuredClone(remote.get(owner) ?? []);
      },
      write: async (owner: string, action: 'add' | 'update' | 'remove', line: CartVariant) => {
        writes.push({ owner, action, line: structuredClone(line) });
        const items = remote.get(owner) ?? [];
        remote.set(
          owner,
          action === 'remove'
            ? items.filter((item) => item.variantId !== line.variantId)
            : [...items.filter((item) => item.variantId !== line.variantId), structuredClone(line)],
        );
      },
    };
    const controller = new CartController(
      repository,
      (view) => {
        views.push(structuredClone(view));
        references.push(view);
      },
      transport,
      () => online,
    );
    t.after(() => controller.dispose());
    return {
      controller,
      repository,
      driver,
      views,
      transport,
      remote,
      writes,
      current: () => views.at(-1)!,
      currentReference: () => references.at(-1)!,
      references,
      connected: (value = true) => {
        online = value;
      },
      readCount: () => readCount,
    };
  }

  test('an early command waits for activation and hydration before extending an existing saved cart', async (t) => {
    const driver = new MemoryCartDriver();
    const legacy = new MemoryLegacyStorage();
    legacy.setItem('cart-storage', JSON.stringify({ state: { variants: [cartLine('saved', 2)] } }));
    const gate = deferred();
    let delayed = false;
    driver.beforeRun = async () => {
      if (!delayed) {
        delayed = true;
        await gate.promise;
      }
    };
    const f = fixture(t, driver, legacy);
    const command = f.controller.command({ type: 'add', line: cartLine('new') });
    const activation = f.controller.activate('guest', false);
    gate.resolve();
    await Promise.all([activation, command]);
    assert.deepEqual(
      f.current().variants.map((line) => [line.variantId, line.quantity]),
      [
        ['saved', 2],
        ['new', 1],
      ],
    );
    assert.equal(f.current().hydrated, true);
  });

  test('sign-in imports guest quantities once and logout exposes a separate guest cart', async (t) => {
    const f = fixture(t);
    await f.controller.activate('guest', false);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    f.remote.set('alice', [cartLine('shirt-m', 3)]);
    await f.controller.activate('user:alice', true);
    f.connected();
    await f.controller.sync();
    assert.equal(f.current().variants[0].quantity, 5);
    assert.equal(f.remote.get('alice')?.[0].quantity, 5);
    assert.equal(f.writes.length, 1);
    f.connected(false);
    await f.controller.activate('guest', false);
    assert.deepEqual(f.current().variants, []);
    await f.controller.activate('user:alice', true);
    f.connected();
    await f.controller.sync();
    assert.equal(f.current().variants[0].quantity, 5);
    assert.equal(f.writes.length, 1);
  });

  test('unchanged storage, remote, and status refreshes retain the projected line references', async (t) => {
    const f = fixture(t);
    await f.repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    f.remote.set('alice', [cartLine('shirt-m', 3)]);
    await f.controller.activate('user:alice', true);
    const original = f.currentReference().variants;
    const start = f.references.length;
    await f.controller.refresh();
    f.connected();
    await f.controller.sync();
    f.connected(false);
    f.controller.schedule(0);
    assert.ok(f.references.slice(start).length > 2);
    assert.ok(f.references.slice(start).every((view) => view.variants === original));
    assert.equal(f.currentReference().variants[0], original[0]);
    assert.equal(f.writes.length, 0);
  });

  test('a clean account silently adopts remote quantities and metadata, without sharing references across accounts', async (t) => {
    const f = fixture(t);
    await f.repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    await f.controller.activate('user:alice', true);
    const initial = f.currentReference().variants;
    f.remote.set('alice', [cartLine('shirt-m', 4)]);
    f.connected();
    await f.controller.sync();
    const changedQuantity = f.currentReference().variants;
    assert.notEqual(changedQuantity, initial);
    assert.equal(changedQuantity[0].quantity, 4);
    assert.equal(f.current().conflicts.length, 0);
    assert.equal(f.writes.length, 0);

    const updated = cartLine('shirt-m', 4);
    updated.itemDetail.retail_price = 29;
    updated.itemDetail.image_uris = ['https://mainmedia.codexchristi.org/new-shirt.jpg'];
    f.remote.set('alice', [updated]);
    await f.controller.sync();
    const changedMetadata = f.currentReference().variants;
    assert.notEqual(changedMetadata, changedQuantity);
    assert.equal(changedMetadata[0].itemDetail.retail_price, 29);
    assert.equal(f.current().conflicts.length, 0);
    f.connected(false);
    await f.repository.update('user:bob', (document) => reconcileCart(document, [updated]));
    await f.controller.activate('user:bob', true);
    assert.deepEqual(f.currentReference().variants, changedMetadata);
    assert.notEqual(f.currentReference().variants, changedMetadata);
    assert.notEqual(f.currentReference().variants[0], changedMetadata[0]);
  });

  test('offline removals remain tombstones through reload and remove the remote item on reconnect', async (t) => {
    const f = fixture(t);
    await f.repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    f.remote.set('alice', [cartLine('shirt-m', 3)]);
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'remove', variantId: 'shirt-m' });
    const saved = await f.repository.read('user:alice');
    assert.equal(saved.edits['shirt-m'].quantity, 0);
    assert.deepEqual(f.current().variants, []);
    const reloaded = fixture(t, f.driver);
    reloaded.remote.set('alice', [cartLine('shirt-m', 3)]);
    await reloaded.controller.activate('user:alice', true);
    reloaded.connected();
    await reloaded.controller.sync();
    assert.deepEqual(reloaded.current().variants, []);
    assert.equal(reloaded.writes[0].action, 'remove');
    assert.deepEqual((await reloaded.repository.read('user:alice')).edits, {});
  });

  test('a newer local edit survives an in-flight write and is sent as its own successor', async (t) => {
    const f = fixture(t);
    await f.repository.update('user:alice', (document) => reconcileCart(document, [cartLine()]));
    f.remote.set('alice', [cartLine()]);
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'add', line: cartLine() });
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const secondStarted = deferred();
    const releaseSecond = deferred();
    const write = f.transport.write;
    let calls = 0;
    f.transport.write = async (...args) => {
      calls += 1;
      if (calls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      } else {
        secondStarted.resolve();
        await releaseSecond.promise;
      }
      return write(...args);
    };
    f.connected();
    const syncing = f.controller.sync();
    await firstStarted.promise;
    await f.controller.command({ type: 'add', line: cartLine() });
    releaseFirst.resolve();
    await secondStarted.promise;
    const pending = await f.repository.read('user:alice');
    assert.equal(projectCart(pending)[0].quantity, 3);
    assert.equal(pending.edits['shirt-m'].baseQuantity, 2);
    releaseSecond.resolve();
    await syncing;
    assert.deepEqual(
      f.writes.map((write) => write.line.quantity),
      [2, 3],
    );
    assert.equal(f.current().variants[0].quantity, 3);
    assert.deepEqual((await f.repository.read('user:alice')).edits, {});
  });

  test('a response from account A cannot replace account B after the session switches', async (t) => {
    const f = fixture(t);
    await f.repository.update('user:alice', (document) => reconcileCart(document, [cartLine()]));
    await f.repository.update('user:bob', (document) =>
      reconcileCart(document, [cartLine('hat', 7)]),
    );
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'add', line: cartLine() });
    const started = deferred();
    const response = deferred<CartVariant[]>();
    f.transport.read = async () => {
      started.resolve();
      return response.promise;
    };
    f.connected();
    const syncing = f.controller.sync();
    await started.promise;
    f.connected(false);
    await f.controller.activate('user:bob', true);
    response.resolve([cartLine('shirt-m', 99)]);
    await syncing;
    assert.equal(f.current().owner, 'user:bob');
    assert.deepEqual(
      f.current().variants.map((line) => [line.variantId, line.quantity]),
      [['hat', 7]],
    );
    assert.equal(projectCart(await f.repository.read('user:alice'))[0].quantity, 2);
    assert.deepEqual(f.writes, []);
  });

  test('a command queued during account A activation cannot become an account B edit', async (t) => {
    const driver = new MemoryCartDriver();
    const gate = deferred();
    let delayed = false;
    driver.beforeRun = async () => {
      if (!delayed) {
        delayed = true;
        await gate.promise;
      }
    };
    const f = fixture(t, driver);
    const first = f.controller.activate('user:alice', true);
    const queued = f.controller.command({ type: 'add', line: cartLine() }).catch(() => undefined);
    const second = f.controller.activate('user:bob', true);
    gate.resolve();
    await Promise.all([first, second, queued]);
    assert.equal(f.current().owner, 'user:bob');
    assert.deepEqual(f.current().variants, []);
    assert.deepEqual(projectCart(await f.repository.read('user:bob')), []);
  });

  test('an uncertain add is not blindly replayed after a reconnect or controller reload', async (t) => {
    const f = fixture(t);
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    let sends = 0;
    f.transport.write = async () => {
      sends += 1;
      throw new CartTransportError('The response was lost.', 0, true);
    };
    f.connected();
    await f.controller.sync();
    await f.controller.sync();
    assert.equal(sends, 1);
    assert.equal(f.current().syncStatus, 'uncertain');
    assert.equal(f.current().variants[0].quantity, 2);
    const reloaded = fixture(t, f.driver);
    await reloaded.controller.activate('user:alice', true);
    reloaded.connected();
    await reloaded.controller.sync();
    assert.equal(reloaded.writes.length, 0);
    assert.equal(reloaded.current().conflicts[0].uncertain, true);
  });

  test('a failed confirmation read cannot turn a successful add into a replayable operation', async (t) => {
    const f = fixture(t);
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    let reads = 0;
    f.transport.read = async () => {
      reads += 1;
      if (reads === 2)
        throw new CartTransportError('Confirmation could not be loaded.', 502, false);
      // A stale read after a successful write must not authorize repeating an additive POST.
      return [];
    };
    f.connected();
    await f.controller.sync();
    await f.controller.sync();
    assert.equal(f.writes.length, 1);
    assert.equal(f.current().syncStatus, 'uncertain');
    assert.equal(f.current().variants[0].quantity, 2);
  });

  test('a confirmed write with an interrupted read is acknowledged after a matching later read', async (t) => {
    const f = fixture(t);
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    const read = f.transport.read;
    let reads = 0;
    f.transport.read = async (...args) => {
      reads += 1;
      if (reads === 2) throw new CartTransportError('Readback disconnected.', 502, false);
      return read(...args);
    };
    f.connected();
    await f.controller.sync();
    assert.equal(f.current().syncStatus, 'uncertain');
    await f.controller.sync();
    assert.equal(f.current().syncStatus, 'synced');
    assert.equal(f.writes.length, 1);
    assert.deepEqual((await f.repository.read('user:alice')).flights, {});
  });

  test('same-item conflicts pause only that item while other pending changes continue syncing', async (t) => {
    const f = fixture(t);
    await f.repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'setQuantity', variantId: 'shirt-m', quantity: 2 });
    await f.controller.command({ type: 'add', line: cartLine('hat') });
    f.remote.set('alice', [cartLine('shirt-m', 4)]);
    f.connected();
    await f.controller.sync();
    assert.equal(f.current().conflicts.length, 1);
    assert.equal(f.current().conflicts[0].localQuantity, 2);
    assert.equal(f.current().conflicts[0].remoteQuantity, 4);
    assert.deepEqual(
      f.writes.map((write) => write.line.variantId),
      ['hat'],
    );
    f.connected(false);
    await f.controller.resolveConflict('shirt-m', 'local');
    f.connected();
    await f.controller.sync();
    assert.equal(f.remote.get('alice')?.find((line) => line.variantId === 'shirt-m')?.quantity, 2);
    assert.equal(f.current().conflicts.length, 0);
  });

  test('paid quantities are capped by the captured checkout and consumed only once', async (t) => {
    const f = fixture(t);
    await f.controller.activate('guest', false);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    await f.controller.recordCheckout('order-one', f.controller.checkoutSnapshot());
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 3) });
    await f.controller.command({ type: 'add', line: cartLine('hat', 4) });
    const paid = [
      { variantId: 'shirt-m', quantity: 999 },
      { variantId: 'hat', quantity: 4 },
    ];
    await f.controller.consumePurchase('order-one', paid);
    assert.deepEqual(
      f.current().variants.map((line) => [line.variantId, line.quantity]),
      [
        ['shirt-m', 3],
        ['hat', 4],
      ],
    );
    await f.controller.consumePurchase('order-one', paid);
    assert.equal(f.current().variants[0].quantity, 3);
    await f.controller.consumePurchase('unknown-legacy-order', [{ variantId: 'hat', quantity: 4 }]);
    assert.equal(f.current().variants[1].quantity, 4);
  });

  test('purchase cleanup preserves a removed and re-added line and never consumes another account cart', async (t) => {
    const f = fixture(t);
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    await f.controller.recordCheckout('order-one', f.controller.checkoutSnapshot());
    await f.controller.command({ type: 'remove', variantId: 'shirt-m' });
    await f.controller.command({ type: 'add', line: cartLine() });
    await f.controller.activate('user:bob', true);
    await f.controller.command({ type: 'add', line: cartLine('hat', 7) });
    await f.controller.consumePurchase('order-one', [{ variantId: 'shirt-m', quantity: 2 }]);
    assert.equal(f.current().owner, 'user:bob');
    assert.equal(f.current().variants[0].quantity, 7);
    assert.equal(projectCart(await f.repository.read('user:alice'))[0].quantity, 1);
  });

  test('storage failure is reported as memory-only and prevents remote uploads until recovery', async (t) => {
    const driver = new MemoryCartDriver();
    driver.fail = true;
    const f = fixture(t, driver);
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    assert.equal(f.current().variants[0].quantity, 2);
    assert.ok(f.current().storageError, 'a storage failure must remain visible to the UI');
    f.connected();
    await f.controller.sync();
    assert.equal(f.readCount(), 0);
    assert.deepEqual(f.writes, []);
    driver.fail = false;
    await f.controller.retry();
    assert.equal(f.current().storageError, null);
    assert.equal(f.remote.get('alice')?.[0].quantity, 2);
    assert.equal(f.writes.length, 1);
  });

  test('recovering storage merges a new guest contribution with a previously unreadable saved cart', async (t) => {
    const driver = new MemoryCartDriver();
    const legacy = new MemoryLegacyStorage();
    legacy.setItem(
      'cart-storage',
      JSON.stringify({ state: { variants: [cartLine('shirt-m', 2)] } }),
    );
    driver.fail = true;
    const f = fixture(t, driver, legacy);
    await f.controller.activate('guest', false);
    await f.controller.command({ type: 'add', line: cartLine() });
    assert.equal(f.current().variants[0].quantity, 1);
    driver.fail = false;
    await f.controller.retry();
    assert.equal(f.current().storageError, null);
    assert.equal(f.current().variants[0].quantity, 3);
    assert.equal(projectCart(await f.repository.read('guest'))[0].quantity, 3);
  });

  test('an in-memory removal made during a storage outage is not resurrected after recovery', async (t) => {
    const driver = new MemoryCartDriver();
    const f = fixture(t, driver);
    await f.controller.activate('guest', false);
    await f.controller.command({ type: 'add', line: cartLine() });
    driver.fail = true;
    await f.controller.command({ type: 'remove', variantId: 'shirt-m' });
    assert.deepEqual(f.current().variants, []);
    driver.fail = false;
    await f.controller.retry();
    assert.deepEqual(f.current().variants, []);
    assert.deepEqual(projectCart(await f.repository.read('guest')), []);
  });

  test('guest purchase bindings follow sign-in, consume only transferred quantities, and survive reload', async (t) => {
    const f = fixture(t);
    await f.repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    await f.controller.activate('guest', false);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    await f.controller.recordCheckout('guest-order', f.controller.checkoutSnapshot());
    await f.controller.command({ type: 'setQuantity', variantId: 'shirt-m', quantity: 1 });
    await f.controller.activate('user:alice', true);
    assert.equal(f.current().variants[0].quantity, 4);
    assert.equal(await f.repository.purchaseOwner('guest-order'), 'user:alice');
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    await f.controller.consumePurchase('guest-order', [{ variantId: 'shirt-m', quantity: 2 }]);
    assert.equal(f.current().variants[0].quantity, 5);
    await f.controller.consumePurchase('guest-order', [{ variantId: 'shirt-m', quantity: 2 }]);
    assert.equal(f.current().variants[0].quantity, 5);
    assert.equal(projectCart(await memoryRepository(f.driver).read('user:alice'))[0].quantity, 5);
  });

  test('a guest checkout response arriving after sign-in records its original snapshot in the adopted cart', async (t) => {
    const f = fixture(t);
    await f.controller.activate('guest', false);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    const captured = f.controller.checkoutSnapshot();
    await f.controller.activate('user:alice', true);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 3) });
    await f.controller.recordCheckout('late-guest-order', captured);
    await f.controller.consumePurchase('late-guest-order', [{ variantId: 'shirt-m', quantity: 2 }]);
    assert.equal(f.current().variants[0].quantity, 3);
  });

  test('guest adoption does not let an older checkout consume a removed and re-added item or account items', async (t) => {
    const f = fixture(t);
    await f.repository.update('user:alice', (document) =>
      reconcileCart(document, [cartLine('shirt-m', 3)]),
    );
    await f.controller.activate('guest', false);
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    await f.controller.recordCheckout('old-guest-order', f.controller.checkoutSnapshot());
    await f.controller.command({ type: 'remove', variantId: 'shirt-m' });
    await f.controller.command({ type: 'add', line: cartLine('shirt-m', 1) });
    await f.controller.activate('user:alice', true);
    await f.controller.consumePurchase('old-guest-order', [{ variantId: 'shirt-m', quantity: 2 }]);
    assert.equal(f.current().variants[0].quantity, 4);
  });

  test('purchase cleanup follows a concurrent adoption in another tab instead of consuming the replacement guest cart', async (t) => {
    const driver = new MemoryCartDriver();
    const guest = fixture(t, driver);
    const signedInTab = fixture(t, driver);
    await guest.controller.activate('guest', false);
    await guest.controller.command({ type: 'add', line: cartLine('shirt-m', 2) });
    await guest.controller.recordCheckout('adoption-race', guest.controller.checkoutSnapshot());
    const ownerRead = deferred();
    const release = deferred();
    let gated = false;
    driver.beforeRun = async (keys) => {
      if (!gated && keys.includes('purchase-owner:adoption-race')) {
        gated = true;
        ownerRead.resolve();
        await release.promise;
      }
    };
    const consuming = guest.controller.consumePurchase('adoption-race', [
      { variantId: 'shirt-m', quantity: 2 },
    ]);
    await ownerRead.promise;
    const adoption = signedInTab.controller.activate('user:alice', true);
    release.resolve();
    await Promise.all([consuming, adoption]);
    assert.deepEqual(projectCart(await guest.repository.read('user:alice')), []);
    assert.deepEqual(projectCart(await guest.repository.read('guest')), []);
  });
});

describe('cart purchase', () => {
  function paidOrder() {
    const canonicalOrderSnapshot = finalizeCanonicalOrderSnapshot({
      version: CANONICAL_ORDER_SNAPSHOT_VERSION,
      hashAlgorithm: CANONICAL_ORDER_SNAPSHOT_HASH_ALGORITHM,
      createdAt: '2026-10-27T00:00:00.000Z',
      destination: { countryIso3: 'USA', region: 'CA' },
      currency: 'USD',
      lines: [
        {
          lineId: 'product:variant',
          productId: 'product',
          variantId: 'variant',
          supplierProductId: 'supplier-product',
          supplierVariantId: 'supplier-variant',
          sku: 'SKU',
          sellerSku: null,
          title: 'Product',
          selectedOptions: [],
          imageUrl: 'https://example.test/product.jpg',
          quantity: 2,
          unitAmount: { currency: 'USD', value: '20.00' },
          lineAmount: { currency: 'USD', value: '40.00' },
          shippingAllocation: { currency: 'USD', value: '5.00' },
        },
      ],
      subtotal: { currency: 'USD', value: '40.00' },
      shipping: { currency: 'USD', value: '5.00' },
      total: { currency: 'USD', value: '45.00' },
    });
    return {
      orderToken: 'order-token',
      status: 'captured',
      canonicalOrderSnapshot,
      canonicalOrderSnapshotVersion: canonicalOrderSnapshot.version,
      canonicalOrderSnapshotHash: canonicalOrderSnapshot.hash,
      authorizePayload: { amount: { value: '45.00', currencyCode: 'USD' } },
      capturePayload: {
        id: 'capture-id',
        status: 'COMPLETED',
        finalCapture: true,
        amount: { value: '45.00', currencyCode: 'USD' },
      },
    };
  }

  test('purchase cleanup exposes only verified paid variant quantities, never cart metadata or customer data', () => {
    const row = {
      ...paidOrder(),
      cartSnapshot: [{ variantId: 'untrusted', quantity: 99 }],
      customerInfo: { email: 'private@example.test' },
    };
    assert.deepEqual(getCapturedCartPurchase(row, getCanonicalPaymentProjectionState(row)), {
      orderId: 'order-token',
      lines: [{ variantId: 'variant', quantity: 2 }],
    });
  });

  test('an authorization, pending capture, or mismatched payment cannot consume the cart', () => {
    const paid = paidOrder();
    for (const row of [
      { ...paid, status: 'authorized', capturePayload: null },
      { ...paid, capturePayload: { ...paid.capturePayload, status: 'PENDING' } },
      {
        ...paid,
        capturePayload: { ...paid.capturePayload, amount: { value: '0.01', currencyCode: 'USD' } },
      },
    ])
      assert.equal(getCapturedCartPurchase(row, getCanonicalPaymentProjectionState(row)), null);
  });

  test('legacy, partial, or altered canonical data never falls back to the raw cart snapshot', () => {
    const paid = paidOrder();
    const evidence = getCanonicalPaymentProjectionState(paid);
    for (const row of [
      {
        ...paid,
        canonicalOrderSnapshot: null,
        canonicalOrderSnapshotHash: null,
        canonicalOrderSnapshotVersion: null,
      },
      { ...paid, canonicalOrderSnapshotHash: null },
      { ...paid, canonicalOrderSnapshotVersion: null },
      { ...paid, canonicalOrderSnapshotHash: 'f'.repeat(64) },
      {
        ...paid,
        canonicalOrderSnapshot: {
          ...paid.canonicalOrderSnapshot,
          lines: [{ ...paid.canonicalOrderSnapshot.lines[0], quantity: 99 }],
        },
      },
    ]) {
      const legacyFallback = { ...row, cartSnapshot: paid.canonicalOrderSnapshot.lines };
      assert.equal(getCapturedCartPurchase(legacyFallback, evidence), null);
    }
  });
});

describe('cart server route', () => {
  function setup(t: TestContext) {
    for (const [key, value] of Object.entries({
      NODE_ENV: 'production',
      SESSION_SECRET: 'test-only-cart-boundary-secret-at-least-32-bytes',
      DJANGO_INTERNAL_BASE_URL: 'https://mock.invalid/api/v1',
    })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
  }

  async function cookieHeader() {
    const now = Math.floor(Date.now() / 1000);
    const token = (type: string) =>
      `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ token_type: type, user_id: 'user-a', iat: now - 1, exp: now + 300 })).toString('base64url')}.test`;
    const built = await buildAuthSessionCookies({
      accessToken: token('access'),
      refreshToken: token('refresh'),
    });
    return built.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  }

  function request(
    cookie = '',
    body?: unknown,
    ownerId = 'user-a',
    origin = 'https://codexchristi.org',
  ) {
    return new NextRequest('https://codexchristi.org/next-api/shop/cart', {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        host: 'codexchristi.org',
        'x-forwarded-proto': 'https',
        origin,
        cookie,
        'x-cart-owner': ownerId,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  function inRequest<T>(req: NextRequest, run: () => Promise<T>) {
    const store = createRequestStoreForAPI(
      req,
      req.nextUrl,
      { tags: [], expirationsByCacheKind: new Map() },
      undefined,
      undefined,
      undefined,
    );
    return workAsyncStorage.run({ route: '/test' } as WorkStore, () =>
      workUnitAsyncStorage.run(store, run),
    );
  }

  const remove = { ownerId: 'user-a', action: 'remove', item: { variantId: 'variant-m' } };

  test('owner changes and missing credentials are rejected before a Django cart request', async (t) => {
    setup(t);
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Must not send');
    });
    const req = request(await cookieHeader(), undefined, 'user-b');
    const mismatch = await inRequest(req, () => GET(req));
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.headers.get('cache-control'), 'private, no-store');
    const anonymous = request();
    assert.equal((await inRequest(anonymous, () => GET(anonymous))).status, 401);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  test('cross-origin writes and oversized bodies cannot reach the signed-in cart', async (t) => {
    setup(t);
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Must not send');
    });
    const foreign = request(await cookieHeader(), remove, 'user-a', 'https://evil.test');
    assert.equal((await inRequest(foreign, () => POST(foreign))).status, 403);
    const huge = request(await cookieHeader(), { ...remove, extra: 'x'.repeat(65536) });
    assert.equal((await inRequest(huge, () => POST(huge))).status, 413);
    const switched = request(await cookieHeader(), { ...remove, ownerId: 'user-b' });
    assert.equal((await inRequest(switched, () => POST(switched))).status, 409);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  test('Django cart writes use server-only authorization and return only a private acknowledgement', async (t) => {
    setup(t);
    t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
      assert.equal(String(url), 'https://mock.invalid/api/v1/cart/remove-items');
      assert.equal(new Headers(init?.headers).get('authorization')?.startsWith('Bearer '), true);
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init?.body)), { items: [{ variantId: 'variant-m' }] });
      return Response.json({ success: true });
    });
    const req = request(await cookieHeader(), remove);
    const response = await inRequest(req, () => POST(req));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await response.json(), { success: true, ownerId: 'user-a' });
  });

  test('a lost upstream response is uncertain and does not replay a mutation', async (t) => {
    setup(t);
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('private upstream diagnostics');
    });
    const req = request(await cookieHeader(), remove);
    const response = await inRequest(req, () => POST(req));
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.uncertain, true);
    assert.equal(JSON.stringify(body).includes('private upstream'), false);
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  test('permission rejection is definite, while malformed successful writes need reconciliation', async (t) => {
    setup(t);
    let response = Response.json({ success: false }, { status: 403 });
    t.mock.method(globalThis, 'fetch', async () => response);
    const denied = request(await cookieHeader(), remove);
    const deniedResponse = await inRequest(denied, () => POST(denied));
    assert.equal(deniedResponse.status, 403);
    assert.equal((await deniedResponse.json()).uncertain, false);
    response = Response.json({ message: 'missing success' });
    const malformed = request(await cookieHeader(), remove);
    const malformedResponse = await inRequest(malformed, () => POST(malformed));
    assert.equal(malformedResponse.status, 502);
    assert.equal((await malformedResponse.json()).uncertain, true);
  });
});
