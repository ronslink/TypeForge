import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { AuthState } from '@typeforge/auth';
import { createTestDatabase, type TestDatabase } from '@typeforge/db/testing';
import { organisations, orgBilling, orgMembers, plans, subscriptions, users } from '@typeforge/db';
import billingRoutes from './billing.js';
import organisationRoutes from './organisations.js';

// Exercise real routes and database writes without contacting Stripe.
const stripe = vi.hoisted(() => ({
  createCustomer: vi.fn(),
  createCheckout: vi.fn(),
  retrieveSubscription: vi.fn(),
  updateSubscriptionItem: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: function Stripe() {
    return {
      customers: { create: stripe.createCustomer },
      checkout: { sessions: { create: stripe.createCheckout } },
      subscriptions: { retrieve: stripe.retrieveSubscription },
      subscriptionItems: { update: stripe.updateSubscriptionItem },
    };
  },
}));

let testDb: TestDatabase;
let userId: string;
let orgId: string;

function post(path: string, body: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('db', testDb.db);
    const auth: AuthState = {
      userId,
      user: null,
      isAuthenticated: true,
      isEmailVerified: true,
      region: 'EU',
      role: 'org_admin',
    };
    c.set('auth', auth);
    await next();
  });
  app.route('/billing', billingRoutes);
  app.route('/organisations', organisationRoutes);
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function billingState() {
  return {
    subscriptions: await testDb.db.select().from(subscriptions),
    plans: await testDb.db.select().from(plans),
    organisation: await testDb.db.select().from(orgBilling),
    userCustomers: await testDb.db.select({ id: users.stripeCustomerId }).from(users),
    orgCustomers: await testDb.db
      .select({ id: organisations.stripeCustomerId })
      .from(organisations),
  };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  const [user] = await testDb.db
    .insert(users)
    .values({
      clerkId: 'user_billing_test',
      email: 'billing@example.test',
      homeRegion: 'EU',
      role: 'org_admin',
      stripeCustomerId: 'cus_individual_test',
    })
    .returning({ id: users.id });
  userId = user!.id;
  const [org] = await testDb.db
    .insert(organisations)
    .values({
      name: 'Billing Test School',
      slug: 'billing-test-school',
      homeRegion: 'EU',
      stripeCustomerId: 'cus_organisation_test',
    })
    .returning({ id: organisations.id });
  orgId = org!.id;
  await testDb.db.insert(orgMembers).values({ orgId, userId, role: 'admin', status: 'active' });
}, 120_000);

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_billing_regression');
  vi.stubEnv('STRIPE_PRICE_MONTHLY', 'price_monthly_test');
  vi.stubEnv('STRIPE_PRICE_ANNUAL', 'price_annual_test');
  vi.stubEnv('STRIPE_SEAT_PRICE_ID_90', 'price_seats_90_test');
  vi.stubEnv('STRIPE_SEAT_PRICE_ID_180', 'price_seats_180_test');
  stripe.createCheckout.mockResolvedValue({
    id: 'cs_test_billing',
    url: 'https://checkout.stripe.com/c/pay/cs_test_billing',
  });
  stripe.retrieveSubscription.mockResolvedValue({
    id: 'sub_paid_test',
    current_period_end: 1_800_000_000,
    items: { data: [{ id: 'si_paid_test', price: { id: 'price_seats_90_test' }, quantity: 5 }] },
  });
  stripe.updateSubscriptionItem.mockResolvedValue({});
  await testDb.db.delete(subscriptions);
  await testDb.db.delete(plans);
  await testDb.db.delete(orgBilling);
  await testDb.db.insert(orgBilling).values({
    orgId,
    stripeSubscriptionId: 'sub_paid_test',
    purchasedSeats: 5,
    currentSeatCount: 2,
    seatCooldownDays: 90,
    seatPriceCents: 600,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await testDb?.close();
});

const checkouts = [
  {
    name: 'individual monthly',
    path: () => '/billing/checkout',
    body: { interval: 'monthly' },
    priceEnv: 'STRIPE_PRICE_MONTHLY',
    priceId: 'price_monthly_test',
    quantity: 1,
    organisation: false,
  },
  {
    name: 'individual annual',
    path: () => '/billing/checkout',
    body: { interval: 'annual' },
    priceEnv: 'STRIPE_PRICE_ANNUAL',
    priceId: 'price_annual_test',
    quantity: 1,
    organisation: false,
  },
  {
    name: 'organisation 90-day seats',
    path: () => `/organisations/${orgId}/billing/seats`,
    body: { seatCount: 10, cooldownDays: 90 },
    priceEnv: 'STRIPE_SEAT_PRICE_ID_90',
    priceId: 'price_seats_90_test',
    quantity: 10,
    organisation: true,
  },
  {
    name: 'organisation 180-day seats',
    path: () => `/organisations/${orgId}/billing/seats`,
    body: { seatCount: 10, cooldownDays: 180 },
    priceEnv: 'STRIPE_SEAT_PRICE_ID_180',
    priceId: 'price_seats_180_test',
    quantity: 10,
    organisation: true,
  },
];

describe.each(checkouts)('$name checkout', (checkout) => {
  it.each([
    { name: 'missing secret key', secret: true, value: undefined },
    { name: 'blank secret key', secret: true, value: '   ' },
    { name: 'missing price', secret: false, value: undefined },
    { name: 'blank price', secret: false, value: '   ' },
    { name: 'placeholder price', secret: false, value: 'price_test_placeholder' },
  ])('rejects $name without changing billing state', async ({ secret, value }) => {
    vi.stubEnv(secret ? 'STRIPE_SECRET_KEY' : checkout.priceEnv, value);
    const before = await billingState();

    const response = await post(checkout.path(), checkout.body);

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'BILLING_NOT_CONFIGURED' });
    expect(await billingState()).toEqual(before);
    expect(stripe.createCustomer).not.toHaveBeenCalled();
    expect(stripe.createCheckout).not.toHaveBeenCalled();
  });

  it('creates a real checkout without activating a subscription or granting seats', async () => {
    const response = await post(checkout.path(), checkout.body);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      sessionId: 'cs_test_billing',
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_billing',
    });
    expect(stripe.createCheckout).toHaveBeenCalledOnce();
    expect(stripe.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'subscription',
        customer: checkout.organisation ? 'cus_organisation_test' : 'cus_individual_test',
        line_items: [{ price: checkout.priceId, quantity: checkout.quantity }],
      })
    );
    const state = await billingState();
    expect(state.subscriptions).toEqual([]);
    expect(state.plans).toEqual([]);
    expect(state.organisation[0]).toMatchObject({
      purchasedSeats: 5,
      stripeSubscriptionId: 'sub_paid_test',
      pendingSeatCount: checkout.organisation ? 10 : null,
    });
  });

  it('leaves billing state unchanged when Stripe refuses checkout', async () => {
    stripe.createCheckout.mockRejectedValueOnce(new Error('Stripe unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = await billingState();

    const response = await post(checkout.path(), checkout.body);

    expect(response.status).toBe(500);
    expect(await billingState()).toEqual(before);
  });
});

it('does not reactivate an existing cancelled subscription when Stripe is unconfigured', async () => {
  const [plan] = await testDb.db
    .insert(plans)
    .values({
      name: 'Individual',
      slug: 'individual',
      planType: 'individual',
      interval: 'monthly',
    })
    .returning({ id: plans.id });
  await testDb.db.insert(subscriptions).values({
    entityType: 'user',
    entityId: userId,
    planId: plan!.id,
    stripeSubscriptionId: 'sub_cancelled_test',
    status: 'cancelled',
  });
  vi.stubEnv('STRIPE_SECRET_KEY', undefined);
  const before = await billingState();

  const response = await post('/billing/checkout', { interval: 'monthly' });

  expect(response.status).toBe(503);
  expect(await billingState()).toEqual(before);
});

describe.each([
  { action: 'upgrade', body: { additionalSeats: 2 }, quantity: 7, proration: 'create_prorations' },
  { action: 'downgrade', body: { targetSeats: 3 }, quantity: 3, proration: 'none' },
])('organisation seat $action', ({ action, body, quantity, proration }) => {
  it('rejects a legacy mock subscription without changing purchased seats', async () => {
    await testDb.db
      .update(orgBilling)
      .set({ stripeSubscriptionId: 'mock_session_legacy' })
      .where(eq(orgBilling.orgId, orgId));
    const before = await billingState();

    const response = await post(`/organisations/${orgId}/billing/seats/${action}`, body);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'BILLING_REQUIRES_CHECKOUT' });
    expect(await billingState()).toEqual(before);
    expect(stripe.retrieveSubscription).not.toHaveBeenCalled();
    expect(stripe.updateSubscriptionItem).not.toHaveBeenCalled();
  });

  it('continues to update paid subscriptions through Stripe', async () => {
    const response = await post(`/organisations/${orgId}/billing/seats/${action}`, body);

    expect(response.status).toBe(200);
    expect(stripe.retrieveSubscription).toHaveBeenCalledWith('sub_paid_test');
    expect(stripe.updateSubscriptionItem).toHaveBeenCalledWith('si_paid_test', {
      quantity,
      proration_behavior: proration,
    });
    expect((await billingState()).organisation[0]?.purchasedSeats).toBe(quantity);
  });
});
