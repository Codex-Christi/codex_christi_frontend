import {
  ClipboardList,
  DatabaseZap,
  Home,
  KeyRound,
  PackageSearch,
  RotateCcw,
  ScrollText,
  Settings,
  ShoppingBag,
  Store,
  Truck,
  Webhook,
} from 'lucide-react';
import { ADMIN_DELIVERY_RECONCILIATION_PATH, ADMIN_ORDER_DETAILS_PREFIX } from '@/lib/admin/admin-paths';
import type {
  AdminDashboardAccess,
  AdminDashboardNavigationGroup,
  AdminDashboardNavigationItem,
  AdminDashboardPageConfig,
} from './adminDashboardTypes';

export const adminDashboardNavigationGroups: AdminDashboardNavigationGroup[] = [
  {
    id: 'core',
    label: 'Core',
    items: [
      {
        title: 'Admin Dashboard',
        description: 'Main admin hub',
        href: '/admin',
        icon: Home,
        section: 'admin',
      },
      {
        title: 'My Admin Password',
        href: '/admin/security',
        icon: KeyRound,
        section: 'admin-password',
      },
    ],
  },
  {
    id: 'shop',
    label: 'Shop Ops',
    items: [
      {
        title: 'Shop Overview',
        description: 'Payments, recovery, fulfillment, and catalog',
        href: '/admin/shop',
        icon: ShoppingBag,
        requiredAccess: 'canAccessShopOverview',
        section: 'shop',
      },
      {
        title: 'Paid Order Recovery',
        description: 'Recover paid checkout rows',
        href: '/admin/shop/paid-order-recovery',
        icon: ClipboardList,
        requiredAccess: 'canAccessShopTools',
        section: 'shop-paid-order-recovery',
      },
      {
        title: 'PayPal reconciliation',
        description: 'PayPal truth checks',
        href: '/admin/shop/paypal-reconciliation',
        icon: RotateCcw,
        requiredAccess: 'canAccessShopTools',
        section: 'shop-payment-reconciliation',
      },
      {
        title: 'Delivery & reconciliation',
        description: 'Progress and tracking for released orders',
        href: ADMIN_DELIVERY_RECONCILIATION_PATH,
        icon: PackageSearch,
        requiredAccess: 'canAccessShopTools',
        section: 'shop-delivery-reconciliation',
      },
      {
        title: 'PayPal Webhooks',
        description: 'Ledger webhook trust bindings',
        href: '/admin/shop/paypal-webhooks',
        icon: Webhook,
        requiredAccess: 'canAccessShopTools',
        section: 'shop-paypal-webhooks',
      },
      {
        title: 'Storefront Health',
        description: 'Product availability and search previews',
        href: '/admin/shop/storefront-data-health',
        icon: Store,
        requiredAccess: 'canAccessShopTools',
        section: 'shop-storefront-data-health',
      },
      {
        title: 'Delivery Checker',
        description: 'Product delivery by country',
        href: '/admin/shop/storefront-data-health/products',
        icon: Truck,
        requiredAccess: 'canAccessShopTools',
        section: 'shop-delivery-checker',
      },
    ],
  },
  {
    id: 'admin-ops',
    label: 'Admin Ops',
    items: [
      {
        title: 'Admin Ops',
        description: 'Admin users, scopes, and transfers',
        href: '/admin/admin-ops',
        icon: Settings,
        requiredAccess: 'canAccessAdminOps',
        section: 'admin-ops',
      },
      {
        title: 'Notification Recipients',
        description: 'Operational email routing',
        href: '/admin/admin-ops/notification-recipients',
        icon: DatabaseZap,
        requiredAccess: 'canAccessAdminOps',
        section: 'admin-notification-recipients',
      },
      {
        title: 'Security Records',
        description: 'Activity and retention cleanup',
        href: '/admin/admin-ops/security-records',
        icon: ScrollText,
        requiredAccess: 'canAccessAuditLogs',
        section: 'admin-security-records',
      },
    ],
  },
];

const defaultPageConfig: AdminDashboardPageConfig = {
  section: 'admin',
  title: 'Admin Dashboard',
  subtitle: 'Operational overview across Codex Christi admin tools',
  searchPlaceholder: 'Search admin tools, orders, audit logs, recipients...',
};

const pageConfigs: Array<[prefix: string, config: AdminDashboardPageConfig]> = [
  [
    '/admin/security',
    {
      section: 'admin-password',
      title: 'My Admin Password',
      subtitle: 'Admin account security',
      searchPlaceholder: 'Search admin tools',
    },
  ],
  [
    ADMIN_ORDER_DETAILS_PREFIX,
    {
      section: 'shop-paid-order-recovery',
      title: 'Order details',
      subtitle: 'Payment, fulfillment, delivery, and activity',
      searchPlaceholder: 'Search order tokens, support refs, customers...',
    },
  ],
  [
    '/admin/shop/paid-order-recovery',
    {
      section: 'shop-paid-order-recovery',
      title: 'Paid Order Recovery',
      subtitle: 'Provider-neutral queue for paid, paused, failed, and recoverable orders',
      searchPlaceholder: 'Search order tokens, customers, support refs...',
    },
  ],
  [
    '/admin/shop/paypal-reconciliation',
    {
      section: 'shop-payment-reconciliation',
      title: 'PayPal Reconciliation',
      subtitle: 'Payment truth checks before fulfillment recovery',
      searchPlaceholder: 'Search PayPal order tokens, capture IDs, customers...',
    },
  ],
  [
    ADMIN_DELIVERY_RECONCILIATION_PATH,
    {
      section: 'shop-delivery-reconciliation',
      title: 'Delivery & reconciliation',
      subtitle: 'Saved fulfillment and delivery evidence for released orders',
      searchPlaceholder: 'Find an order by reference',
    },
  ],
  [
    '/admin/shop/paypal-webhooks',
    {
      section: 'shop-paypal-webhooks',
      title: 'PayPal Ledger Webhooks',
      subtitle: 'Env and DB trust bindings for ledger transaction webhook verification',
      searchPlaceholder: 'Search webhook IDs, env variables, targets...',
    },
  ],
  [
    '/admin/shop/storefront-data-health/products',
    {
      section: 'shop-delivery-checker',
      title: 'Delivery Checker',
      subtitle: 'Product images and delivery availability by country',
      searchPlaceholder: 'Find storefront products',
    },
  ],
  [
    '/admin/shop/storefront-data-health/variant-publication-issues',
    {
      section: 'shop-storefront-data-health',
      title: 'Product Options Needing Attention',
      subtitle: 'Saved option problems and supplier evidence',
      searchPlaceholder: 'Search product IDs, variant IDs, SKUs, issue evidence...',
    },
  ],
  [
    '/admin/shop/storefront-data-health',
    {
      section: 'shop-storefront-data-health',
      title: 'Storefront Health',
      subtitle: 'Product availability and search previews',
      searchPlaceholder: 'Search SKUs, product titles, catalog records...',
    },
  ],
  [
    '/admin/shop',
    {
      section: 'shop',
      title: 'Shop Operations',
      subtitle: 'Payments, recovery, fulfillment, and shop support tooling',
      searchPlaceholder: 'Search orders, support refs, customers...',
    },
  ],
  [
    '/admin/admin-ops/notification-recipients',
    {
      section: 'admin-notification-recipients',
      title: 'Notification Recipients',
      subtitle: 'Default recipients and per-group notification routing',
      searchPlaceholder: 'Search recipient emails, groups, admin names...',
    },
  ],
  [
    '/admin/admin-ops/security-records',
    {
      section: 'admin-security-records',
      title: 'Admin Security Records',
      subtitle: 'Admin activity and security record maintenance',
      searchPlaceholder: 'Search actions, actor IDs, targets, records...',
    },
  ],
  [
    '/admin/admin-ops',
    {
      section: 'admin-ops',
      title: 'Admin Operations',
      subtitle: 'Operational admin access, scopes, recipients, and master-admin transfer',
      searchPlaceholder: 'Search admin users, scopes, notification groups...',
    },
  ],
];

export function getAdminDashboardPageConfig(pathname: string | null): AdminDashboardPageConfig {
  if (!pathname) return defaultPageConfig;

  return pageConfigs.find(([prefix]) => pathname.startsWith(prefix))?.[1] ?? defaultPageConfig;
}

export function getPermittedAdminNavigationGroups(access: AdminDashboardAccess) {
  return adminDashboardNavigationGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => canShowNavigationItem(item, access)),
    }))
    .filter((group) => group.items.length > 0);
}

function canShowNavigationItem(item: AdminDashboardNavigationItem, access: AdminDashboardAccess) {
  return item.requiredAccess ? access[item.requiredAccess] : true;
}
