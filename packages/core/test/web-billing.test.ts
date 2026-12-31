import { expect, it } from 'vitest';

import type { NeutralPurchase } from '../src/index.js';
import { appStorePurchase, startBilling } from './support/billing.js';
import { adminEmail, productId } from './support/core.js';
import { describeEachDialect } from './support/dialects.js';
import { call, signUp } from './support/http.js';
import { mirrorProvider } from './support/providers.js';

describeEachDialect((context) => {
  const rows = () => context().tables.rows('purchase');

  /** A mirror provider that lists an App Store subscription, its product mapped to `pro_yearly`. */
  const startWithAppStore = async () => {
    const mirror = { ...mirrorProvider(), readState: () => Promise.resolve({ status: 'ok' as const, purchases: [appStorePurchase] }) };
    const billing = await startBilling(context(), [mirror]);
    await context().tables.insert('providerProduct', {
      provider: mirror.id,
      account: mirror.account,
      externalProductId: appStorePurchase.externalProductId,
      productId: billing.yearly,
    });
    return billing;
  };

  /** A member with a renewing monthly web subscription, stored by a sync, and `price_monthly` mapped beside `price_yearly`. */
  const startSubscribed = async () => {
    const billing = await startBilling(context());
    const { auth, member, readState } = billing;
    await context().tables.insert('providerProduct', {
      provider: 'fake',
      account: 'project_1',
      externalProductId: 'price_monthly',
      productId: await productId(context(), 'pro_monthly'),
    });
    const web: NeutralPurchase = { ...appStorePurchase, externalId: 'sub_web', channel: 'web', externalProductId: 'price_monthly' };
    const list = (changes: Partial<NeutralPurchase>) => readState.mockResolvedValue({ status: 'ok', purchases: [{ ...web, ...changes }] });
    list({});
    await call(auth, 'POST', '/subscriptions/sync', member.cookie);
    const [row] = await rows();
    const purchaseId = String(row?.id);
    const cancelRow = (cookie = member.cookie) => call(auth, 'POST', '/subscriptions/cancel', cookie, { purchaseId });
    const changePlan = () => call(auth, 'POST', '/subscriptions/change-product', member.cookie, { purchaseId, externalProductId: 'price_yearly' });
    const askCost = (cookie = member.cookie, externalProductId = 'price_yearly') =>
      call(auth, 'POST', '/subscriptions/preview-change', cookie, { purchaseId, externalProductId });
    return { ...billing, row, purchaseId, list, cancelRow, changePlan, askCost };
  };

  const lines = async (type: string) => (await context().tables.rows('purchaseEvent')).filter((line) => line.type === type);

  it('Cancel stops the renewal', async () => {
    const { member, cancel, cancelRow, list, purchaseId } = await startSubscribed();
    cancel.mockImplementation(() => {
      list({ willRenew: false });
      return Promise.resolve({ status: 'ok' });
    });

    const response = await cancelRow();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      purchase: { id: purchaseId, willRenew: false, accessEndsAt: appStorePurchase.accessEndsAt?.toISOString() },
    });
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ customer: member.id, externalId: 'sub_web' });
    expect(await lines('cancelled')).toEqual([expect.objectContaining({ purchaseId, actorId: member.id })]);
  });

  it('Plan changed', async () => {
    const { member, changePlan, changeProduct, list, purchaseId } = await startSubscribed();
    changeProduct.mockImplementation(() => {
      list({ externalProductId: 'price_yearly' });
      return Promise.resolve({ status: 'ok' });
    });

    const response = await changePlan();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ purchase: { id: purchaseId, externalProductId: 'price_yearly', productKey: 'pro_yearly' } });
    expect(changeProduct).toHaveBeenCalledExactlyOnceWith({ customer: member.id, externalId: 'sub_web', externalProductId: 'price_yearly' });
    expect(await rows()).toHaveLength(1);
    expect(await lines('plan_changed')).toHaveLength(1);
  });

  it("Another user's row refused", async () => {
    const { auth, cancel, cancelRow } = await startSubscribed();
    const other = await signUp(auth, 'other@example.com');

    const response = await cancelRow(other.cookie);

    expect(response.status).toBe(404);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('Read after a cancel fails', async () => {
    const { cancel, cancelRow, readState, purchaseId } = await startSubscribed();
    readState.mockResolvedValue({ status: 'unavailable' });

    const response = await cancelRow();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ purchase: { id: purchaseId, willRenew: true } });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('Failed payment on a plan change', async () => {
    const { changePlan, changeProduct, row } = await startSubscribed();
    changeProduct.mockResolvedValue({ status: 'refused', reason: 'payment_failed' });

    const response = await changePlan();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ type: 'payment_failed' });
    expect(await rows()).toEqual([row]);
  });

  it('Provider down during a plan change', async () => {
    const { changePlan, changeProduct } = await startSubscribed();
    changeProduct.mockResolvedValue({ status: 'unavailable' });

    const response = await changePlan();

    expect(response.status).toBe(503);
    expect(changeProduct).toHaveBeenCalledTimes(1);
  });

  it('Cost of a plan change', async () => {
    const { member, askCost, previewChange, changeProduct, row } = await startSubscribed();
    const preview = { currency: 'USD', payNow: 6900, tax: 1101, creditUsed: 300, newCredit: 0, renewsAt: new Date('2027-12-31T10:00:00Z'), renewal: 7900 };
    previewChange.mockResolvedValue({ status: 'ok', preview });

    const response = await askCost();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ preview: { ...preview, renewsAt: '2027-12-31T10:00:00.000Z' } });
    expect(previewChange).toHaveBeenCalledExactlyOnceWith({ customer: member.id, externalId: 'sub_web', externalProductId: 'price_yearly' });
    expect(changeProduct).not.toHaveBeenCalled();
    expect(await rows()).toEqual([row]);
  });

  it('Cost refused where the change is', async () => {
    const { auth, member, askCost, previewChange, list } = await startSubscribed();
    const other = await signUp(auth, 'other@example.com');

    expect((await askCost(other.cookie)).status).toBe(404);
    expect((await askCost(member.cookie, 'price_unknown')).status).toBe(404);
    list({ billingIssue: true });
    await call(auth, 'POST', '/subscriptions/sync', member.cookie);
    expect((await askCost()).status).toBe(409);
    expect(previewChange).not.toHaveBeenCalled();
  });

  it('Provider that cannot say the cost', async () => {
    const { askCost, provider } = await startSubscribed();
    Object.assign(provider.billing, { previewChange: undefined });

    const response = await askCost();

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ type: 'provider_action_not_supported' });
  });

  it('Checkout answers a URL', async () => {
    const { member, start, checkout } = await startBilling(context());

    const response = await start();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: 'https://pay.example.com/1' });
    expect(checkout).toHaveBeenCalledExactlyOnceWith({
      user: { id: member.id, email: 'member@example.com', emailVerified: false },
      customer: undefined,
      externalProductId: 'price_yearly',
    });
  });

  it('Checkout of an unmapped price refused', async () => {
    const { member, start, checkout } = await startBilling(context());

    const response = await start(member.cookie, 'price_unknown');

    expect(response.status).toBe(404);
    expect(checkout).not.toHaveBeenCalled();
  });

  it('Checkout at a mirror provider refused', async () => {
    const { member, start } = await startWithAppStore();

    const response = await start(member.cookie, appStorePurchase.externalProductId, mirrorProvider().id);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ type: 'provider_action_not_supported' });
  });

  it('Checkout refused while the user pays in the App Store', async () => {
    const { start, checkout } = await startWithAppStore();
    expect(await rows()).toEqual([]);

    const response = await start();

    const [row] = await rows();
    expect(row?.externalId).toBe(appStorePurchase.externalId);
    expect(response.status).toBe(409);
    const body = (await response.json()) as { type: string; message: string };
    expect(body.type).toBe('already_subscribed');
    expect(body.message).toContain(`App Store purchase ${String(row?.id)}`);
    expect(checkout).not.toHaveBeenCalled();
  });

  it('Checkout refused while a payment is failing', async () => {
    const { member, start } = await startBilling(context());
    await context().tables.insert('purchase', {
      ...appStorePurchase,
      channel: 'web',
      externalProductId: 'price_yearly',
      accessEndsAt: new Date(Date.now() - 1000),
      willRenew: false,
      billingIssue: true,
      userId: member.id,
      provider: 'fake',
      account: 'project_1',
    });

    const response = await start();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ type: 'already_subscribed' });
  });

  it('Checkout allowed beside a grant', async () => {
    const { auth, member, start } = await startBilling(context());
    const admin = await signUp(auth, adminEmail);
    const grant = await call(auth, 'POST', '/subscriptions/admin/grant', admin.cookie, { userId: member.id, product: 'admin_pro', reason: 'support' });
    expect(grant.status).toBe(200);

    const response = await start();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: 'https://pay.example.com/1' });
  });

  it('Checkout stopped when a provider cannot be read', async () => {
    const down = { ...mirrorProvider(), readState: () => Promise.resolve({ status: 'unavailable' as const }) };
    const { start, checkout } = await startBilling(context(), [down]);

    const response = await start();

    expect(response.status).toBe(503);
    expect(checkout).not.toHaveBeenCalled();
  });

  it('Checkout allowed beside a sandbox purchase', async () => {
    const { member, start } = await startBilling(context());
    await context().tables.insert('purchase', {
      ...appStorePurchase,
      environment: 'sandbox',
      channel: 'web',
      externalProductId: 'price_yearly',
      billingIssue: true,
      userId: member.id,
      provider: 'fake',
      account: 'project_1',
    });

    const response = await start();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: 'https://pay.example.com/1' });
  });

  it('Link to fix a payment', async () => {
    const { auth, member, start, readState, managementLink } = await startBilling(context());
    await start();
    readState.mockResolvedValue({
      status: 'ok',
      purchases: [{ ...appStorePurchase, externalId: 'sub_web', channel: 'web', externalProductId: 'price_yearly', billingIssue: true }],
    });
    await call(auth, 'POST', '/subscriptions/sync', member.cookie);
    const [row] = await rows();

    const response = await call(auth, 'POST', '/subscriptions/manage', member.cookie, { purchaseId: row?.id });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: 'https://pay.example.com/manage' });
    expect(managementLink).toHaveBeenCalledExactlyOnceWith({ customer: `cus_${member.id}`, externalId: 'sub_web', fixPayment: true });
  });
});
