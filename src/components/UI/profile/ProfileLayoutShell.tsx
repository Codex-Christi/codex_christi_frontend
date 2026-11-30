'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import ProfileSidebar from './ProfileSidebar';

export default function ProfileLayoutShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isSettings = pathname === '/profile/settings' || pathname.startsWith('/profile/settings/');

  if (isSettings) return <div className='min-w-0 w-full'>{children}</div>;

  return (
    <div className='md:flex md:items-start'>
      <div className='hidden lg:contents'>
        <ProfileSidebar />
      </div>
      {children}
    </div>
  );
}
