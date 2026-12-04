import 'server-only';
import countries from '@/datasets/storefront-country-index.json';
import { getCountryISO3FromISO2 } from '@/lib/utils/shop/geo/storefrontCountryIndex';
import { CURRENCY_COOKIE } from '@/lib/utils/shop/globalFXProductPrice/cookies/currencyCookie';

const localeCountries = JSON.stringify(
  Object.fromEntries(countries.map(({ alpha2 }) => [alpha2, getCountryISO3FromISO2(alpha2)])),
).replaceAll('<', '\\u003c');

// Run from the HTML parser, not from Next's shared client bundle. Only fixed code and
// bundled country codes go here; the product lookup and URL are escaped HTML attributes.
export const initialProductOptionsScript = String.raw`(() => {
  const script = document.currentScript;
  if (!script) return;
  const { productOptionsId, productOptionsUrl } = script.dataset;
  const productPath = '/product/' + encodeURIComponent(productOptionsId);
  const path = location.pathname.replace(/\/$/, '');
  if (path !== productPath && path !== '/shop' + productPath) return;

  let country;
  try {
    const cookie = document.cookie.split(/;\s*/).find((part) => part.startsWith(${JSON.stringify(CURRENCY_COOKIE + '=')}));
    if (cookie) {
      const state = JSON.parse(decodeURIComponent(cookie.slice(${CURRENCY_COOKIE.length + 1})));
      if (state?.v !== 1 || typeof state.iso3 !== 'string' ||
          !Number.isFinite(state.updatedAt) || state.updatedAt <= 0 ||
          (state.fx !== undefined && (!state.fx || !Number.isFinite(state.fx.multiplier) ||
            typeof state.fx.currency !== 'string'))) return;
      country = state.iso3.trim().toUpperCase();
    } else {
      const locale = (navigator.languages?.[0] || navigator.language || '').toUpperCase();
      const region = locale.match(/[-_]([A-Z]{2})$/)?.[1];
      country = ${localeCountries}[region] || 'USA';
    }
    if (!/^[A-Z]{3}$/.test(country)) return;
  } catch {
    return;
  }

  const controller = new AbortController();
  const expiresAt = performance.now() + 8_000;
  const release = () => {
    clearTimeout(deadline);
    removeEventListener('pagehide', discard);
    delete script.productOptionsRequest;
  };
  const discard = () => {
    release();
    controller.abort();
  };
  const deadline = setTimeout(discard, 8_000);
  addEventListener('pagehide', discard, { once: true });
  const response = fetch(productOptionsUrl + '?country=' + encodeURIComponent(country), {
    cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
  });
  void response.catch(() => {});
  script.productOptionsRequest = { country, controller, response, release, expiresAt };
})();`;
