'use client';

import { useEffect } from 'react';

export default function FaviconUpdater() {
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;

    const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');
    const updateFavicon = () => {
      const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
      if (icon) {
        icon.href = `/media/favicons/favicon-${colorScheme.matches ? 'dark' : 'light'}-mode.ico`;
      }
    };

    updateFavicon();
    colorScheme.addEventListener('change', updateFavicon);
    return () => colorScheme.removeEventListener('change', updateFavicon);
  }, []);

  return null;
}
