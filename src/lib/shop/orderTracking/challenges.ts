import 'server-only';
import {
  checkoutEmail,
  checkoutString,
  CheckoutRequestError,
} from '@/lib/shop/checkout/serverRequest';
import type {
  reserveRecoveryChallenge,
  consumeRecoveryChallenge,
} from '@/lib/shop/checkout/checkoutRecovery/recoveryChallenges';
import { trackingChallengeScope, trackingReference, type TrackingPending } from './access';

export type TrackingIdentity = { browserId: string; viewerId: string | null };
type Dependencies = {
  reserve: typeof reserveRecoveryChallenge;
  consume: typeof consumeRecoveryChallenge;
  send: (email: string, code: string) => Promise<void>;
};

export function createTrackingChallenges(deps: Dependencies) {
  return {
    async request(input: Record<string, unknown>, identity: TrackingIdentity) {
      const email = checkoutEmail(input.email);
      const reference = trackingReference(input.reference);
      const pending = { ...identity, email, reference, expiresAt: Date.now() + 10 * 60_000 };
      const scope = trackingChallengeScope(pending);
      const challenge = await deps.reserve(email, scope);
      if (!challenge.otp && !challenge.hasActiveChallenge)
        throw new CheckoutRequestError('Please wait before requesting another code.', 429);
      if (challenge.otp) {
        try {
          await deps.send(email, challenge.otp);
        } catch (error) {
          await deps.consume(email, challenge.otp, scope);
          throw error;
        }
      }
      return {
        pending: { ...pending, expiresAt: challenge.expiresAt.getTime() },
        retryAfter: Math.max(1, challenge.cooldown),
        expiresInSeconds: Math.max(
          0,
          Math.ceil((challenge.expiresAt.getTime() - Date.now()) / 1000),
        ),
      };
    },
    async verify(
      pending: TrackingPending,
      input: Record<string, unknown>,
      identity: () => Promise<TrackingIdentity>,
    ) {
      const sameIdentity = async () => {
        const current = await identity();
        if (
          pending.expiresAt <= Date.now() ||
          current.browserId !== pending.browserId ||
          current.viewerId !== pending.viewerId
        )
          throw new CheckoutRequestError(
            'Your access changed. Request a new code to continue.',
            403,
            'TRACKING_ACCESS_REQUIRED',
          );
      };
      await sameIdentity();
      const code = checkoutString(input.code, 6);
      if (!/^\d{6}$/u.test(code)) throw new CheckoutRequestError('Enter the six-digit code.');
      const result = await deps.consume(pending.email, code, trackingChallengeScope(pending));
      if (result !== 'verified')
        throw new CheckoutRequestError(
          result === 'limited'
            ? 'Too many incorrect attempts. Request a new code.'
            : 'This code is incorrect or expired. Check the code or request a new one.',
          result === 'limited' ? 429 : 400,
        );
      await sameIdentity();
    },
  };
}
