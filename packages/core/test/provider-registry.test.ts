import { describe, expect, it } from 'vitest';

import { subscriptions, type Provider } from '../src/index.js';
import { capabilitiesOf } from '../src/provider.js';
import { describeEachDialect } from './support/dialects.js';
import { driveProvider, mirrorProvider } from './support/providers.js';

describeEachDialect((context) => {
  it('Provider without a required group refused', () => {
    const withoutReadState = {
      id: 'fake',
      account: 'project_1',
      webhook: { verify: () => true, eventId: () => 'evt_1', customersIn: () => [] },
    } as Partial<Provider> as Provider;

    expect(() => subscriptions({ db: context().db, products: [], providers: [withoutReadState] })).toThrow(
      /provider fake has no readState/,
    );
  });

  it('Duplicate provider id refused', () => {
    const provider = (account: string): Provider => ({
      id: 'fake',
      account,
      webhook: { verify: () => true, eventId: () => 'evt_1', customersIn: () => [] },
      readState: () => Promise.resolve({ status: 'unknown_customer' }),
    });

    expect(() =>
      subscriptions({ db: context().db, products: [], providers: [provider('project_1'), provider('project_2')] }),
    ).toThrow(/two providers with id fake/);
  });

  it('Reserved provider id refused', () => {
    const admin: Provider = {
      id: 'admin',
      account: 'default',
      webhook: { verify: () => true, eventId: () => 'evt_1', customersIn: () => [] },
      readState: () => Promise.resolve({ status: 'unknown_customer' }),
    };

    expect(() => subscriptions({ db: context().db, products: [], providers: [admin] })).toThrow(/admin.*reserved for grants/);
  });
});

describe('capabilities', () => {
  it('Capabilities of a mirror provider', () => {
    expect(capabilitiesOf(mirrorProvider())).toEqual({ actions: ['listProducts'], kind: 'mirror' });
  });

  it('Capabilities of a drive provider', () => {
    const { actions, kind } = capabilitiesOf(driveProvider());

    expect([...actions].sort()).toEqual(
      ['archiveProduct', 'cancel', 'changeProduct', 'checkout', 'createProduct', 'listProducts', 'setPrice', 'updateProduct'].sort(),
    );
    expect(kind).toBe('drive');
  });
});
