export const token = 'synthetic-order-0001';
export const detailPath = '/shop/account-overview/order-history/' + token;
const time = '2026-11-20T11:30:00Z';
export const buyer = 'synthetic-buyer';
export const cart = [
  {
    variantId: 'fixture-M',
    quantity: 2,
    title: 'Test hoodie',
    slug: 'test-hoodie',
    itemDetail: {
      _id: 'fixture-M',
      product: 'fixture',
      title: 'Test hoodie',
      image_uris: [],
      retail_price: 17.5,
      is_default: true,
      options: [],
    },
  },
];
export const contact = {
  first_name: 'Test',
  last_name: 'Buyer',
  email: 'buyer@example.test',
  delivery_address: {
    shipping_address_line_1: '1 Example Road',
    shipping_address_line_2: '',
    shipping_city: 'Example',
    shipping_state: 'CA',
    shipping_country: 'USA',
    zip_code: '90001',
  },
};
export const quote = {
  countrySupport: {
    isCountrySupported: true,
    country: {
      country_iso2: 'US',
      country_iso3: 'USA',
      country_name: 'United States',
      currency: 'USD',
      currency_symbol: '$',
      merchize: true,
    },
  },
  finalPricesWithShippingFee: {
    currency: 'USD',
    multiplier: 1,
    retailPriceTotalNum: 35,
    shippingPriceNum: 7,
    totalPriceNum: 42,
    linePricesByVariantId: { 'fixture-M': { unitPriceNum: 17.5, lineTotalNum: 35 } },
  },
  reviewLines: [
    {
      productId: 'fixture',
      variantId: 'fixture-M',
      title: 'Test hoodie',
      quantity: 2,
      selectedOptions: [{ name: 'Size', value: 'M' }],
      unitAmount: '17.50',
      lineAmount: '35.00',
    },
  ],
  reviewItemsHash: 'fixture-hash',
};
export const parcel = {
  id: 'test-package',
  carrier: 'Example carrier',
  status: 'On the way',
  delivered: false,
  trackingNumber: 'TEST-TRACKING-WITH-A-LONG-UNBROKEN-REFERENCE-000000002',
  trackingUrl: 'https://tools.usps.com/tracking/synthetic',
};
export const order = {
  orderToken: token,
  reference: 'TEST-ORDER-0001',
  displayDate: time,
  createdAt: time,
  updatedAt: time,
  dateLabel: 'Paid',
  status: 'Shipped',
  postPurchaseStage: 'shipped',
  paidAmount: '$42.00',
  expectedAmount: '$42.00',
  shippingAmount: '$7.00',
  needsReview: false,
  refunded: false,
  receiptAvailable: true,
  detailsAvailable: true,
  detailsSource: 'purchase_snapshot',
  milestones: [],
  packages: [parcel],
  lines: [
    {
      id: 'test-line',
      title: 'Test hoodie',
      quantity: 2,
      options: 'Size: M',
      image: null,
      unitAmount: '$17.50',
      lineAmount: '$35.00',
    },
  ],
};
export function accountDetails() {
  return {
    session: {
      user_id: buyer,
      isAuthenticated: true,
      status: 'authenticated',
      expiresAt: Date.now() + 600000,
    },
    order,
    unavailable: false,
    updates: [
      {
        orderToken: token,
        reference: 'test-package',
        progress: null,
        tracking: 'On the way',
        progressCheckedAt: null,
        trackingCheckedAt: time,
        milestones: [],
        packages: [parcel],
      },
    ],
  };
}
export const confirmed = {
  flowStatus: 'completed',
  steps: [],
  receiptLink: '/fixture/receipt',
  receiptFileName: 'fixture.pdf',
  supportReference: token,
  shortSupportReference: 'synthetic',
  paidAmountLabel: order.paidAmount,
  updatedAt: time,
  needsManualReview: false,
  postPurchaseStage: 'shipped',
};
