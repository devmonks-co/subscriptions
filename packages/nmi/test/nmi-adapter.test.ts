import { expect, it } from 'vitest';

import { capabilitiesOf } from '../../core/src/provider.js';
import { nmi } from '../src/index.js';

const provider = () => nmi({ account: 'merchant_1' });

it('NMI is a drive provider', () => {
  const { actions, kind } = capabilitiesOf(provider());

  expect([...actions].sort()).toEqual(
    ['archiveProduct', 'cancel', 'changeProduct', 'checkout', 'createProduct', 'listProducts', 'setPrice', 'updateProduct'].sort(),
  );
  expect(kind).toBe('drive');
});

it('NMI stub says it is not built', () => {
  const { webhook, readState, catalog, catalogAdmin, pricing, billing } = provider();
  const calls = [
    () => webhook.verify(new Request('https://example.com/webhook', { method: 'POST' })),
    () => webhook.eventId({}),
    () => webhook.customersIn({}),
    () => readState('customer_1'),
    () => catalog.listProducts(),
    () => catalogAdmin.createProduct(),
    () => catalogAdmin.updateProduct(),
    () => catalogAdmin.archiveProduct(),
    () => pricing.setPrice('plan_1', 4599, 'USD'),
    () => billing.checkout({ user: { id: 'user_1', email: 'user@example.com', emailVerified: true }, customer: undefined, externalProductId: 'plan_1' }),
    () => billing.cancel({ customer: 'customer_1', externalId: 'sub_1' }),
    () => billing.changeProduct({ customer: 'customer_1', externalId: 'sub_1', externalProductId: 'plan_2' }),
  ];

  for (const call of calls) expect(call).toThrow(/NMI adapter is not built yet/);
});
