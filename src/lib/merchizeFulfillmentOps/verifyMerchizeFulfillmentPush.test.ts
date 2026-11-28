import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyMerchizePushVerificationEvidence } from './verifyMerchizeFulfillmentPush';

test('requires independent provider evidence after push acknowledgement', () => {
  assert.deepEqual(
    classifyMerchizePushVerificationEvidence(
      { success: true, data: { push_to_fulfillment_progress: 'validating' } },
      { success: true, data: { pushed: false, is_failed: false } },
      { success: true, data: [] },
    ),
    { state: 'pending', progress: 'validating' },
  );
});

test('does not verify a push from the body of an unsuccessful provider read', () => {
  assert.equal(classifyMerchizePushVerificationEvidence(
    { success: false, data: { push_to_fulfillment_progress: 'pushed' } },
    { success: false, data: { is_pushed: true } },
    { success: true, data: [] },
  ).state, 'pending');
});

test('accepts either documented provider pushed flag during retry verification', () => {
  assert.deepEqual(
    classifyMerchizePushVerificationEvidence(
      { success: true, data: { push_to_fulfillment_progress: 'validating' } },
      { success: true, data: { is_pushed: true, is_failed: false } },
      { success: true, data: [] },
    ),
    { state: 'verified', progress: 'validating' },
  );
});

test('recognizes provider failure history instead of retrying another push', () => {
  assert.deepEqual(
    classifyMerchizePushVerificationEvidence(
      { success: true, data: { push_to_fulfillment_progress: 'validating' } },
      { success: true, data: { pushed: false, is_failed: false } },
      {
        success: true,
        data: [{ event: 'manual_push_fulfillment_failed' }],
      },
    ),
    { state: 'failed', progress: 'validating' },
  );
});
