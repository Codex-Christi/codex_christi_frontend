import 'server-only';

import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { accountSecurityStore } from './store';
import { createAccountSecurityService } from './core';
import {
  patchAccountEmail,
  readSecurityProfile,
  requestAccountPasswordCode,
  resetAccountPassword,
  verifyCurrentAccountPassword,
} from './django';

export { AccountSecurityError } from './errors';
export type { AccountSecurityContext, SecurityChallengeSummary } from './core';

function codeSecret() {
  const secret = process.env.ACCOUNT_SECURITY_OTP_SECRET ?? process.env.SESSION_SECRET;
  if (!secret || Buffer.byteLength(secret) < 32)
    throw new Error('Account security is not configured.');
  return secret;
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
  );

async function send(email: string, subject: string, htmlbody: string) {
  const { sendMailFromPrimaryAgent } = await import('@/lib/zeptomail/sendMailFromPrimaryAgent');
  await sendMailFromPrimaryAgent({
    emailReceipents: [{ email_address: { address: email, name: 'Codex Christi member' } }],
    subject,
    htmlbody,
  });
}

const service = createAccountSecurityService({
  store: accountSecurityStore,
  readProfile: readSecurityProfile,
  verifyPassword: verifyCurrentAccountPassword,
  patchEmail: patchAccountEmail,
  requestPasswordCode: requestAccountPasswordCode,
  resetPassword: resetAccountPassword,
  now: () => new Date(),
  makeId: randomUUID,
  makeCode: () => randomInt(0, 1_000_000).toString().padStart(6, '0'),
  hashCode: (row, code) =>
    createHmac('sha256', codeSecret())
      .update(
        JSON.stringify([
          'account-email-v1',
          row.id,
          row.userId,
          row.bindingHash,
          row.currentEmail,
          row.targetEmail,
          code,
        ]),
      )
      .digest('hex'),
  sendEmailCode: (email, code) =>
    send(
      email,
      'Verify your new Codex Christi email',
      `<h1>Verify your new email address</h1><p>Enter this code in Codex Christi:</p><p style="font-size:32px;letter-spacing:0.18em;font-weight:bold">${escapeHtml(code)}</p><p>This code expires in ten minutes. Your current email stays active until you confirm your account password and finish the change.</p><p>If you did not request this, ignore this message. Never share this code.</p>`,
    ),
  notifyEmailChanged: (oldEmail, newEmail) =>
    send(
      oldEmail,
      'Your Codex Christi sign-in email changed',
      `<h1>Your sign-in email changed</h1><p>Your account now uses ${escapeHtml(newEmail)} to sign in.</p><p>If you did not make this change, visit Codex Christi directly and seek account recovery help.</p>`,
    ),
});

export const {
  startEmail,
  verifyEmailCode,
  confirmEmailPassword,
  commitEmail,
  cancelChallenge,
  startPassword,
  completePassword,
  getPendingChallenges,
  checkEmailChange,
  reconcilePassword,
} = service;
