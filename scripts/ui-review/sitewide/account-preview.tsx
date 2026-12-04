import React from 'react';
import { createRoot } from 'react-dom/client';
import { Toaster } from 'sonner';
import FormContainer from '@/components/UI/Auth/FormContainer';
import AuthRoutesProvider from '@/components/UI/Auth/AuthRoutesProvider';
import { getAuthRoutes } from '@/lib/auth/domain-routing';
import SignIn from '@/components/UI/Auth/SignIn/SignIn';
import SignUp from '@/components/UI/Auth/SignUp';
import Forgot from '@/components/UI/Auth/ForgotPassword/ForgotPassword';
import Reset from '@/components/UI/Auth/ResetPassword/ResetPassword';
import Verify from '@/components/UI/Auth/VerifyOTP/VerifyOTP';
import Unavailable from '@/components/UI/Auth/AuthUnavailable';
import MainNav from '@/components/UI/general/MainNav';
import ShopNav from '@/components/UI/Shop/Nav/Navbar';
import ProfileLayoutShell from '@/components/UI/profile/ProfileLayoutShell';
import ProfilePage from '@/components/UI/profile/ProfilePageMainComponent';
import Settings, {
  type SettingsSection,
} from '@/components/UI/profile/Settings/ProfileSettingsPage';
import Account from '@/app/shop/account-overview/_components/account-overview-tabs';
import AccountLayout from '@/app/shop/account-overview/layout';
import CometsContainer from '@/components/UI/general/CometsContainer';
import Shipping from '@/app/shop/account-overview/shipping-address/_components/shipping-address';
import WishlistContent from '@/components/UI/Shop/Wishlist/WishlistContent';
import WishlistStyles from '@/components/UI/Shop/Wishlist/Wishlist.module.css';
import Footer from '@/components/UI/Shop/Footer';
import { accountActions } from './account-actions';
const q = new URLSearchParams(location.search),
  view = q.get('view') || 'signin',
  shop = q.get('shop') === '1';
const auth: Readonly<Partial<Record<string, React.ComponentType>>> = {
  signin: SignIn,
  signup: SignUp,
  forgot: Forgot,
  reset: Reset,
  verify: Verify,
  unavailable: () => <Unavailable retryTo='/profile' isRetrying={q.get('state') === 'busy'} />,
};
const requestedSection = q.get('section');
const initialSection: SettingsSection =
  requestedSection === 'security' || requestedSection === 'preferences'
    ? requestedSection
    : 'profile';

function Page() {
  const AuthView = Object.hasOwn(auth, view) ? auth[view] : undefined;
  if (AuthView) {
    return (
      <>
        {shop ? <ShopNav /> : <MainNav />}
        <AuthRoutesProvider routes={getAuthRoutes('localhost', shop)}>
          <FormContainer>
            <AuthView />
          </FormContainer>
        </AuthRoutesProvider>
        {shop && <Footer />}
      </>
    );
  }
  if (view === 'profile')
    return (
      <CometsContainer>
        <ProfileLayoutShell>
          <ProfilePage />
        </ProfileLayoutShell>
      </CometsContainer>
    );
  if (view === 'settings')
    return (
      <CometsContainer>
        <Settings
          actions={accountActions}
          capabilities={{ emailChange: true, passwordChange: true }}
          initialSection={initialSection}
        />
      </CometsContainer>
    );
  if (view === 'wishlist')
    return (
      <>
        <ShopNav />
        <main className={WishlistStyles.page}>
          <WishlistContent />
        </main>
        <Footer />
      </>
    );
  return (
    <CometsContainer cometMotion='static'>
      <ShopNav />
      <AccountLayout>{view === 'shipping' ? <Shipping /> : <Account />}</AccountLayout>
      <Footer />
    </CometsContainer>
  );
}
createRoot(document.getElementById('root')!).render(
  <>
    <Page />
    <Toaster theme='dark' richColors position='bottom-center' />
  </>,
);
