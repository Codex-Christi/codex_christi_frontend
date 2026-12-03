export const ADMIN_ROOT_PATH = '/admin';
export const ADMIN_UNLOCK_PATH = '/admin/unlock';
export const ADMIN_LOGOUT_PATH = '/admin/logout';
export const ADMIN_TRANSFER_ACCEPT_PATH = '/admin/transfer/accept';
export const ADMIN_PAID_ORDER_RECOVERY_PATH = '/admin/shop/paid-order-recovery';
export const ADMIN_ORDER_DETAILS_PREFIX = '/admin/shop/orders/';
export const ADMIN_DELIVERY_RECONCILIATION_PATH = '/admin/shop/delivery-reconciliation';

const orderBackLabels = new Map([
  ['/admin/shop', 'Back to shop overview'],
  [ADMIN_PAID_ORDER_RECOVERY_PATH, 'Back to paid order recovery'],
  [ADMIN_DELIVERY_RECONCILIATION_PATH, 'Back to delivery & reconciliation'],
  ['/admin/shop/paypal-reconciliation', 'Back to PayPal reconciliation'],
]);

export function getAdminOrderBackLink(value?: string | null) {
  const href = value && value.length <= 2048 ? getSafeAdminReturnPath(value) : null;
  const label = href ? orderBackLabels.get(href.split('?')[0]) : null;
  return href && label
    ? { href, label }
    : { href: ADMIN_PAID_ORDER_RECOVERY_PATH, label: 'Back to paid order recovery' };
}

export function adminOrderDetailsPath(orderToken: string, back?: string) {
  const path = ADMIN_ORDER_DETAILS_PREFIX + encodeURIComponent(orderToken);
  return back ? `${path}?${new URLSearchParams({ back: getAdminOrderBackLink(back).href })}` : path;
}

export function buildAdminTransferAcceptancePath(challengeId: string) {
  return `${ADMIN_TRANSFER_ACCEPT_PATH}?${new URLSearchParams({ invitation: challengeId })}`;
}

export function getSafeAdminReturnPath(value: string | null | undefined) {
  if (!value) return null;

  const trimmed = value.trim();

  if (!trimmed.startsWith(ADMIN_ROOT_PATH) || trimmed.startsWith('//')) {
    return null;
  }

  try {
    const parsed = new URL(trimmed, 'https://codexchristi.local');

    if (parsed.origin !== 'https://codexchristi.local') {
      return null;
    }

    if (parsed.pathname !== ADMIN_ROOT_PATH && !parsed.pathname.startsWith(`${ADMIN_ROOT_PATH}/`)) {
      return null;
    }

    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function sanitizeAdminReturnPath(
  value: string | null | undefined,
  fallback = ADMIN_ROOT_PATH,
) {
  return getSafeAdminReturnPath(value) ?? fallback;
}

export function getAdminUnlockDestination(returnPath: string | null | undefined) {
  const safeReturnPath = sanitizeAdminReturnPath(returnPath);
  const path = safeReturnPath.split('?')[0];
  return path === ADMIN_UNLOCK_PATH || path === ADMIN_LOGOUT_PATH
    ? ADMIN_ROOT_PATH
    : safeReturnPath;
}

export function buildAdminUnlockPath(returnPath: string | null | undefined) {
  return `${ADMIN_UNLOCK_PATH}?next=${encodeURIComponent(getAdminUnlockDestination(returnPath))}`;
}
