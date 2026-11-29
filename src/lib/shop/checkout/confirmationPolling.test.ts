import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmationPollingPlan, createConfirmationPollingAllowance } from './confirmationPolling';

const order = { orderToken: 'test-order', status: 'payment_saved' };

test('paid orders keep checking saved status after the payment flow finishes or pauses', () => {
  assert.deepEqual(confirmationPollingPlan({ ...order, status: 'completed' }, 'completed'), {
    phase: 'fulfillment',
    delay: 30_000,
    limit: 20,
  });
  assert.deepEqual(
    confirmationPollingPlan({ ...order, postPurchaseStage: 'awaiting_preparation' }, 'error'),
    {
      phase: 'fulfillment',
      delay: 30_000,
      limit: 20,
    },
  );
  assert.deepEqual(confirmationPollingPlan({ ...order, recoveryRequest: 'queued' }, 'error'), {
    phase: 'recovery',
    delay: 15_000,
    limit: 8,
  });
  assert.equal(confirmationPollingPlan({ ...order, status: 'refunded' }, 'error'), null);
  assert.equal(
    confirmationPollingPlan({ ...order, postPurchaseStage: 'delivered' }, 'completed'),
    null,
  );
});

test('unresolved payments keep the fast five-second polling plan', () => {
  assert.deepEqual(confirmationPollingPlan({ ...order, status: 'intent_created' }, 'processing'), {
    phase: 'payment',
    delay: 5000,
    limit: 24,
  });
});

const plans = [
  { phase: 'payment', delay: 5000, limit: 24 },
  { phase: 'recovery', delay: 15_000, limit: 8 },
  { phase: 'fulfillment', delay: 30_000, limit: 20 },
] as const;

test('automatic confirmation reads stop at each phase allowance', () => {
  const allowance = createConfirmationPollingAllowance();
  for (const plan of plans) {
    for (let count = 0; count < plan.limit; count++) {
      assert.equal(allowance.canRead(plan), true, `${plan.phase} read ${count + 1}`);
      assert.equal(allowance.canRead(plan), true, 'Checking does not spend an automatic read');
      assert.equal(allowance.takeRead(plan), true);
    }
    assert.equal(allowance.canRead(plan), false);
    assert.equal(allowance.takeRead(plan), false);
  }
  for (const plan of plans) {
    assert.equal(allowance.canRead({ ...plan }), false, 'Returning cannot refill a spent phase');
    assert.equal(allowance.takeRead({ ...plan }), false);
  }
});

test('switching phases preserves the reads already spent in each one', () => {
  const allowance = createConfirmationPollingAllowance();
  const [payment, recovery] = plans;
  assert.equal(allowance.takeRead(payment), true);
  assert.equal(allowance.takeRead(recovery), true);
  for (let count = 1; count < payment.limit; count++)
    assert.equal(allowance.takeRead({ ...payment }), true);
  assert.equal(allowance.canRead(payment), false);
  assert.equal(allowance.takeRead(payment), false);
  for (let count = 1; count < recovery.limit; count++)
    assert.equal(allowance.takeRead({ ...recovery }), true);
  assert.equal(allowance.canRead(recovery), false);
  assert.equal(allowance.takeRead(recovery), false);
});

test('an inactive plan cannot read or spend another phase allowance', () => {
  const allowance = createConfirmationPollingAllowance();
  const payment = plans[0];
  assert.equal(allowance.canRead(null), false);
  assert.equal(allowance.takeRead(null), false);
  assert.equal(allowance.canRead(payment), true);
  assert.equal(allowance.takeRead(payment), true);
  assert.equal(allowance.canRead(null), false);
  assert.equal(allowance.takeRead(null), false);
  for (let count = 1; count < payment.limit; count++)
    assert.equal(allowance.takeRead(payment), true);
  assert.equal(allowance.takeRead(payment), false);
});

test('changing the delay within a phase cannot renew its allowance', () => {
  const allowance = createConfirmationPollingAllowance();
  const payment = plans[0];
  for (let count = 0; count < payment.limit - 1; count++)
    assert.equal(allowance.takeRead(payment), true);
  const retimed = { ...payment, delay: 10_000 };
  assert.equal(allowance.canRead(retimed), true);
  assert.equal(allowance.takeRead(retimed), true);
  assert.equal(allowance.canRead(payment), false);
  assert.equal(allowance.takeRead(payment), false);
  assert.equal(allowance.canRead(retimed), false);
  assert.equal(allowance.takeRead(retimed), false);
});

test('a separate view starts with fresh allowances without refilling an earlier view', () => {
  const earlier = createConfirmationPollingAllowance();
  for (const plan of plans)
    for (let count = 0; count < plan.limit; count++) assert.equal(earlier.takeRead(plan), true);
  const fresh = createConfirmationPollingAllowance();
  for (const plan of plans) {
    assert.equal(earlier.canRead(plan), false);
    assert.equal(fresh.canRead(plan), true);
    assert.equal(fresh.takeRead(plan), true);
    assert.equal(earlier.takeRead(plan), false);
  }
});
