'use client';

import Image from 'next/image';
import Link from 'next/link';
import { PowerIcon, SearchIcon } from 'lucide-react';
import { Button } from '../primitives/button';
import { logoutUser } from '@/actions/logout';
import ProfileMenuLinks from './ProfileMenuLinks';

const ProfileSidebar = () => {
  // Main JSX
  return (
    <div className='w-[315.48px] bg-[#0d0d0d] shadow text-white flex flex-col gap-16 py-4 h-svh sticky top-0 xl:w-[500px]'>
      <Image
        className='-ml-1.5 mr-4'
        src='/media/img/general/logo.svg'
        priority
        width={100}
        height={100}
        alt='Codex Christi'
      />

      <div className='flex flex-col gap-10 p-4 overflow-y-auto h-full max-w-full'>
        <div className='max-w-full'>
          <form>
            <label
              className='flex items-center border border-white p-4 py-1 rounded-full'
              htmlFor='search'
            >
              <SearchIcon className='shrink-0' />

              <input
                className='input p-0 w-full border-none border-transparent'
                placeholder='Search'
                type='text'
                id='search'
              />
            </label>
          </form>
        </div>

        <ProfileMenuLinks />

        <Button
          className='flex items-center gap-4 bg-rose-500 text-white hover:bg-rose-500/80'
          type='button'
          name={'Log out User button'}
          onClick={async () => await logoutUser()}
        >
          <PowerIcon strokeWidth={1.2} />
          Logout
        </Button>

        <div className='space-y-4 text-[#C1C1C1]'>
          <div className='flex flex-wrap gap-4'>
            <Link href=''>Terms</Link> | <Link href=''>About</Link> |
            <Link href=''>Help</Link> |<Link href=''>Privacy</Link> |
            <Link href=''>Cookies</Link>
          </div>

          <p>&copy; Codex Christi {new Date().getFullYear()}</p>
        </div>
      </div>
    </div>
  );
};

export default ProfileSidebar;
