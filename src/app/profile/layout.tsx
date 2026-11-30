import ProfileLayoutShell from '@/components/UI/profile/ProfileLayoutShell';
import ServerAccountBoundary from '@/components/UI/Auth/ServerAccountBoundary';
import '../route-utilities.css';
import dynamic from 'next/dynamic';
const CometsContainer = dynamic(() => import('@/components/UI/general/CometsContainer'));

const ProfileLayout = ({ children }: { children: React.ReactNode }) => {
  return (
    <ServerAccountBoundary>
      <CometsContainer>
        <ProfileLayoutShell>{children}</ProfileLayoutShell>
      </CometsContainer>
    </ServerAccountBoundary>
  );
};

export default ProfileLayout;
