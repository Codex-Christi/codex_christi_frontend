export type ShopNavigationLink = {
  textValue: string;
  href: string;
  iconSrc: string;
  iconClassName?: string;
  isCategoryHomePath?: boolean;
};

export const categories: ShopNavigationLink[] = [
  {
    textValue: 'ALL',
    href: '/categories',
    isCategoryHomePath: true,
    iconSrc: '/media/img/shop/navigation/categories.svg',
  },
  {
    textValue: 'Headwears',
    href: '/headwears',
    iconSrc: '/media/img/shop/navigation/headwears.svg',
    iconClassName: '!rotate-180',
  },
  { textValue: 'T-shirts', href: '/t-shirts', iconSrc: '/media/img/shop/navigation/t-shirts.svg' },
  { textValue: 'Jackets', href: '/jackets', iconSrc: '/media/img/shop/navigation/jackets.svg' },
  { textValue: 'Hoodies', href: '/hoodies', iconSrc: '/media/img/shop/navigation/hoodies.svg' },
  {
    textValue: 'Sneakers',
    href: '/sneakers',
    iconSrc: '/media/img/shop/navigation/sneakers.svg',
    iconClassName: '!rotate-[180deg]',
  },
  {
    textValue: 'Stationery',
    href: '/stationery',
    iconSrc: '/media/img/shop/navigation/stationery.svg',
  },
];

export const helperLinks: ShopNavigationLink[] = [
  {
    textValue: 'Bulk order(s)',
    href: '/bulk-order',
    iconSrc: '/media/img/shop/navigation/bulk-order.svg',
  },
  {
    textValue: 'Track order(s)',
    href: '/track-order',
    iconSrc: '/media/img/shop/navigation/track-order.svg',
  },
  {
    textValue: 'Contact us',
    href: '/contact-us',
    iconSrc: '/media/img/shop/navigation/contact-us.svg',
  },
];

export const launchMerchLink: ShopNavigationLink = {
  textValue: 'Launch-merch',
  href: '/launch-merch',
  iconSrc: '/media/img/shop/navigation/launch-merch.svg',
};
