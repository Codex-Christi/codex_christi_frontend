'use client';

import type { ComponentType, ReactNode } from 'react';
import type { FloatingDropdownProps } from '@/components/UI/Shop/Index/CountryDropDownClientFloating';
import { CircleFlag } from 'react-circle-flags';
import { useCurrencyCookie } from '@/lib/utils/shop/globalFXProductPrice/currencyCookieStore';
import { getStorefrontCountryIdentity } from '@/lib/utils/shop/geo/storefrontCountryIndex';
import { getDefaultISO3 } from '@/lib/utils/shop/geo/getDefaultISO3.client';

export function NavCountryFlag({ fallback }: { fallback: ReactNode }) {
  const iso3 = useCurrencyCookie((state) => state.iso3);
  const country = getStorefrontCountryIdentity(iso3 || 'USA');
  return country ? (
    <CircleFlag countryCode={country.alpha2.toLowerCase()} height={20} title={country.name} />
  ) : (
    fallback
  );
}

export default function NavCountryDropdownLoaded({
  Picker,
  triggerClassName,
  initiallyOpen = false,
  onCountryChange,
}: {
  Picker: ComponentType<FloatingDropdownProps>;
  triggerClassName: string;
  initiallyOpen?: boolean;
  onCountryChange?: () => void;
}) {
  const defaultISO3 = getDefaultISO3();

  return (
    <Picker
      triggerLabel='Choose storefront country'
      onCountryChange={onCountryChange}
      initialIso3={defaultISO3}
      initiallyOpen={initiallyOpen}
      slim
      chevronClassName='ml-0 size-5 shrink-0 opacity-100 text-white'
      classNames={{
        trigger: triggerClassName,
      }}
    />
  );
}
