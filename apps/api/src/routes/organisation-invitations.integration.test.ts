/**
 * Regression coverage for binding an invitation acceptance to its invitee.
 *
 * The accept route used to treat the invitation token as a bearer credential:
 * whichever account presented it was inserted into `org_members` with the
 * invited role, allocated a seat, added to the invited class and had its
 * `users.role` / `accountType` rewritten. A forwarded or leaked invitation was
 * therefore an organisation-takeover and role-escalation path.
 *
 * These tests pin acceptance to the invited mailbox, require that mailbox to be
 * verified, and prove that every rejected acceptance writes nothing at all.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import type { AuthState } from '@typeforge/auth';
import { createTestDatabase, type TestDatabase } from '@typeforge/db/testing';
import {
  classMembers,
  orgBilling,
  orgClasses,
  orgInvitations,
  orgMembers,
  organisations,
  subscriptionSeats,
  users,
} from '@typeforge/db';
import organisationRoutes from './organisations.js';

const SETUP_TIMEOUT = 120_000;

let testDb: TestDatabase;
let orgId: string;
let otherOrgId: string;
let ownClassId: string;
let foreignClassId: string;
let inviteeId: string;
let unverifiedId: string;
let impostorId: string;
let classGuardId: string;

function buildApp(authUserId: string): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('db', testDb.db);
    const auth: AuthState = {
      userId: authUserId,
      user: null,
      isAuthenticated: true,
      isEmailVerified: true,
      region: 'EU',
      role: 'learner',
    };
    c.set('auth', auth);
    await next();
  });
  app.route('/api/v1/organisations', organisationRoutes);
  app.onError((error, c) =>
    c.json({ error: 'Internal Server Error', code: 'INTERNAL_ERROR', detail: error.message }, 500)
  );
  return app;
}

function acceptInvitation(token: string, authUserId: string) {
  return buildApp(authUserId).request(`/api/v1/organisations/invitations/${token}/accept`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
}

async function createInvitation(input: {
  token: string;
  email: string;
  role?: 'admin' | 'teacher' | 'student' | 'viewer';
  classId?: string | null;
}): Promise<void> {
  await testDb.db.insert(orgInvitations).values({
    orgId,
    email: input.email,
    role: input.role ?? 'student',
    classId: input.classId ?? null,
    token: input.token,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
}

/** Every row acceptance could create or modify, for before/after comparison. */
async function acceptanceState() {
  return {
    members: await testDb.db.select().from(orgMembers),
    seats: await testDb.db.select().from(subscriptionSeats),
    classMembers: await testDb.db.select().from(classMembers),
    billing: await testDb.db.select().from(orgBilling),
    accounts: await testDb.db
      .select({
        id: users.id,
        email: users.email,
        role: users.role,
        accountType: users.accountType,
      })
      .from(users)
      .orderBy(users.id),
  };
}

async function acceptedAt(token: string) {
  const [row] = await testDb.db
    .select({ acceptedAt: orgInvitations.acceptedAt })
    .from(orgInvitations)
    .where(eq(orgInvitations.token, token))
    .limit(1);
  return row!.acceptedAt;
}

async function insertUser(input: {
  clerkId: string;
  email: string;
  emailVerified: boolean;
}): Promise<string> {
  const [row] = await testDb.db
    .insert(users)
    .values({
      clerkId: input.clerkId,
      email: input.email,
      emailVerified: input.emailVerified,
      homeRegion: 'EU',
      role: 'learner',
    })
    .returning({ id: users.id });
  return row!.id;
}

beforeAll(async () => {
  testDb = await createTestDatabase();

  const [org] = await testDb.db
    .insert(organisations)
    .values({ name: 'Invitation Test School', slug: 'invitation-test-school', homeRegion: 'EU' })
    .returning({ id: organisations.id });
  orgId = org!.id;

  const [otherOrg] = await testDb.db
    .insert(organisations)
    .values({ name: 'Other Test School', slug: 'invitation-test-other', homeRegion: 'EU' })
    .returning({ id: organisations.id });
  otherOrgId = otherOrg!.id;

  const [ownClass] = await testDb.db
    .insert(orgClasses)
    .values({ orgId, name: 'Invitation Test Class', teacherId: null })
    .returning({ id: orgClasses.id });
  ownClassId = ownClass!.id;

  const [foreignClass] = await testDb.db
    .insert(orgClasses)
    .values({ orgId: otherOrgId, name: 'Another Organisation Class', teacherId: null })
    .returning({ id: orgClasses.id });
  foreignClassId = foreignClass!.id;

  inviteeId = await insertUser({
    clerkId: 'user_invitee',
    email: 'invitee@example.test',
    emailVerified: true,
  });
  unverifiedId = await insertUser({
    clerkId: 'user_unverified_invitee',
    email: 'unverified-invitee@example.test',
    emailVerified: false,
  });
  impostorId = await insertUser({
    clerkId: 'user_impostor',
    email: 'impostor@example.test',
    emailVerified: true,
  });
  classGuardId = await insertUser({
    clerkId: 'user_class_guard',
    email: 'class-guard@example.test',
    emailVerified: true,
  });

  // Ten purchased seats and no live seat rows yet. The accept path recomputes
  // the cached count from `subscription_seats`, so one acceptance must yield a
  // cached count of exactly one.
  await testDb.db.insert(orgBilling).values({
    orgId,
    purchasedSeats: 10,
    currentSeatCount: 0,
    seatPriceCents: 600,
  });
}, SETUP_TIMEOUT);

afterAll(async () => {
  await testDb?.close();
});

describe('organisation invitation acceptance binding (integration)', () => {
  it('refuses acceptance by a different account without writing anything', async () => {
    const token = 'invite-wrong-account';
    await createInvitation({
      token,
      email: 'invitee@example.test',
      role: 'student',
      classId: ownClassId,
    });
    const before = await acceptanceState();

    const response = await acceptInvitation(token, impostorId);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'INVITATION_EMAIL_MISMATCH' });

    // No membership, no seat allocation, no class membership and no billing
    // change: compare every table the handler can touch.
    expect(await acceptanceState()).toEqual(before);
    expect(await acceptedAt(token)).toBeNull();
  });

  it('does not let a different account claim a manager invitation', async () => {
    const token = 'invite-wrong-account-admin';
    await createInvitation({ token, email: 'invitee@example.test', role: 'admin' });
    const before = await acceptanceState();

    const response = await acceptInvitation(token, impostorId);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'INVITATION_EMAIL_MISMATCH' });

    expect(await acceptanceState()).toEqual(before);
    expect(await acceptedAt(token)).toBeNull();

    const [impostor] = await testDb.db
      .select({ role: users.role, accountType: users.accountType })
      .from(users)
      .where(eq(users.id, impostorId));
    expect(impostor).toMatchObject({ role: 'learner', accountType: 'individual' });
  });

  it('refuses a matching but unverified email address', async () => {
    const token = 'invite-unverified-email';
    await createInvitation({
      token,
      email: 'unverified-invitee@example.test',
      role: 'student',
      classId: ownClassId,
    });
    const before = await acceptanceState();

    const response = await acceptInvitation(token, unverifiedId);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'EMAIL_VERIFICATION_REQUIRED' });
    expect(await acceptanceState()).toEqual(before);
    expect(await acceptedAt(token)).toBeNull();
  });

  it('accepts for the invited and verified account', async () => {
    // Mixed case and surrounding whitespace prove the comparison normalises
    // both sides rather than requiring byte equality.
    const token = 'invite-correct-email';
    await createInvitation({
      token,
      email: '  INVITEE@EXAMPLE.TEST ',
      role: 'student',
      classId: ownClassId,
    });

    const response = await acceptInvitation(token, inviteeId);
    const body = (await response.json()) as {
      accepted: boolean;
      orgId: string;
      role: string;
      classId: string | null;
    };

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ accepted: true, orgId, role: 'student', classId: ownClassId });

    const [member] = await testDb.db
      .select()
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, inviteeId)));
    expect(member).toMatchObject({ role: 'student', status: 'active' });

    const [seat] = await testDb.db
      .select()
      .from(subscriptionSeats)
      .where(and(eq(subscriptionSeats.orgId, orgId), eq(subscriptionSeats.userId, inviteeId)));
    expect(seat).toBeDefined();

    const invitedClassMembers = await testDb.db
      .select()
      .from(classMembers)
      .where(and(eq(classMembers.classId, ownClassId), eq(classMembers.userId, inviteeId)));
    expect(invitedClassMembers).toHaveLength(1);

    const [account] = await testDb.db
      .select({ role: users.role, accountType: users.accountType })
      .from(users)
      .where(eq(users.id, inviteeId));
    expect(account).toMatchObject({ role: 'learner', accountType: 'institutional' });

    const [billing] = await testDb.db
      .select({ currentSeatCount: orgBilling.currentSeatCount })
      .from(orgBilling)
      .where(eq(orgBilling.orgId, orgId));
    expect(billing!.currentSeatCount).toBe(1);

    expect(await acceptedAt(token)).not.toBeNull();
  });

  it('refuses an invitation whose class belongs to another organisation', async () => {
    // The invite-creation route does not validate that `classId` belongs to the
    // inviting org, so this row shape is reachable in production.
    const token = 'invite-foreign-class';
    await createInvitation({
      token,
      email: 'class-guard@example.test',
      role: 'student',
      classId: foreignClassId,
    });
    const before = await acceptanceState();

    const response = await acceptInvitation(token, classGuardId);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'INVITATION_CLASS_ORG_MISMATCH' });

    expect(await acceptanceState()).toEqual(before);
    expect(await acceptedAt(token)).toBeNull();
  });
});
