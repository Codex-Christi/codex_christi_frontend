import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CheckoutPaymentIntent,
  LinkHttpMethod,
  OrderStatus,
  type Order,
} from '@paypal/paypal-server-sdk';
import { classifyPayPalCheckoutOrder } from './paypalCheckoutRecoveryServer';
import { awaitingPayPalApproval } from './paypalCheckoutRecoveryTestSupport';

const row = { orderToken: 'saved-checkout', paypalOrderId: 'PAYPAL-SAVED' };
const awaiting = awaitingPayPalApproval(row);

test('reopens only a matching unpaid order with a hosted PayPal approval link', () => {
  assert.equal(classifyPayPalCheckoutOrder(awaiting, row), 'resumable');
  assert.equal(
    classifyPayPalCheckoutOrder(
      {
        ...awaiting,
        status: OrderStatus.Created,
        links: [{ ...awaiting.links![0], rel: 'approve' }],
      },
      row,
    ),
    'resumable',
  );
  for (const change of [
    { id: 'OTHER-ORDER' },
    { intent: CheckoutPaymentIntent.Capture },
    { purchaseUnits: [{ customId: 'other-checkout' }] },
    { purchaseUnits: [] },
    { links: [] },
    {
      links: [
        {
          rel: 'payer-action',
          href: 'https://www.sandbox.paypal.com/3ds',
          method: LinkHttpMethod.Get,
        },
      ],
    },
    {
      links: [
        { ...awaiting.links![0], href: 'https://example.test/checkoutnow?token=PAYPAL-SAVED' },
      ],
    },
    {
      links: [
        { ...awaiting.links![0], href: 'https://www.sandbox.paypal.com/checkoutnow?token=OTHER' },
      ],
    },
  ] satisfies Array<Partial<Order>>) {
    assert.equal(classifyPayPalCheckoutOrder({ ...awaiting, ...change }, row), 'uncertain');
  }
});

test('provider progress never permits a resume or replacement even with a hosted approval URL', () => {
  for (const status of [OrderStatus.Approved, OrderStatus.Completed, OrderStatus.Saved]) {
    assert.equal(classifyPayPalCheckoutOrder({ ...awaiting, status }, row), 'progressed');
  }
  for (const status of [OrderStatus.Created, OrderStatus.Voided]) {
    for (const payments of [{ authorizations: [{}] }, { captures: [{}] }, { refunds: [{}] }]) {
      assert.equal(
        classifyPayPalCheckoutOrder(
          {
            ...awaiting,
            status,
            purchaseUnits: [{ customId: row.orderToken, payments }],
          },
          row,
        ),
        'progressed',
      );
    }
  }
});

test('a matching voided order without payment records is closed; missing state is uncertain', () => {
  assert.equal(
    classifyPayPalCheckoutOrder({ ...awaiting, status: OrderStatus.Voided, links: [] }, row),
    'closed_unpaid',
  );
  assert.equal(classifyPayPalCheckoutOrder({ ...awaiting, status: undefined }, row), 'uncertain');
});
