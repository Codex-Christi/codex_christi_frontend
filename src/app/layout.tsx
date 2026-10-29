import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import './globals.css';
import dynamic from 'next/dynamic';
import { getMainSiteBaseUrl } from '@/lib/siteBaseUrls';
import CloudflareWebAnalytics from '@/components/UI/general/CloudflareWebAnalytics';

// Dynamic Components

const AllRootProviders = dynamic(() => import('@/components/UI/Providers/AllRootProviders'));

const nicoMoji = localFont({
  src: '../res/fonts/Nico-Moji-latin.woff2',
  variable: '--font-nico',
  display: 'swap',
  preload: false,
});

const OCR_ext = localFont({
  src: '../res/fonts/OCR-ext-latin.woff2',
  variable: '--font-ocr',
  display: 'swap',
  preload: false,
});

const InterFont = localFont({
  src: '../res/fonts/Inter-latin.var.woff2',
  variable: '--font-inter',
  display: 'swap',
  preload: false,
});

const TradeWinds = localFont({
  src: '../res/fonts/Trade-Winds.ttf',
  variable: '--font-trade-winds',
  display: 'swap',
  preload: false,
});

export const metadata: Metadata = {
  metadataBase: new URL(getMainSiteBaseUrl()),
  title: 'Codex Christi',
  description: 'A Hub for Christian Creatives to connect, share, and glorify God.',
  icons: {
    icon: [
      { url: '/media/favicons/brand-32.png', sizes: '32x32', type: 'image/png' },
      { url: '/media/favicons/brand.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
    apple: [{ url: '/media/favicons/brand-180.png', sizes: '180x180', type: 'image/png' }],
  },
  manifest: '/media/favicons/site.webmanifest',
};

export const viewport: Viewport = {
  themeColor: '#000000',
  initialScale: 1,
  viewportFit: 'cover',
  width: 'device-width',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Main HTML Document
  return (
    <html lang='en'>
      {/* !w-screen */}
      <body
        className={[
          nicoMoji.variable,
          OCR_ext.variable,
          InterFont.variable,
          TradeWinds.variable,
        ].join(' ')}
      >
        {children}
        <AllRootProviders />
        <CloudflareWebAnalytics />
      </body>
    </html>
  );
}
