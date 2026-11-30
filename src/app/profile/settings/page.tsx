import type { Metadata } from 'next';
import ConnectedProfileSettings from '@/components/UI/profile/Settings/ConnectedProfileSettings';
import { getSettingsCapabilities } from '@/lib/account-security/capabilities';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Settings | Codex Christi',
  description: 'Manage your profile and account security.',
};

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { section } = await searchParams;
  const initialSection = section === 'security' || section === 'preferences' ? section : 'profile';
  return (
    <ConnectedProfileSettings
      capabilities={getSettingsCapabilities()}
      initialSection={initialSection}
    />
  );
}
