import Image from 'next/image';
import type { ShopNavigationLink } from './subNavLinks';

export default function ShopNavigationIcon({
  link,
  size = 36,
  className = '',
}: {
  link: ShopNavigationLink;
  size?: number;
  className?: string;
}) {
  return (
    <Image
      src={link.iconSrc}
      alt=''
      aria-hidden='true'
      width={size}
      height={size}
      unoptimized
      className={`${link.iconClassName ?? ''} ${className}`.trim()}
    />
  );
}
