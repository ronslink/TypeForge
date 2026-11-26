/**
 * Organisations routes
 * School and company management with seat-based billing
 */

import { Hono } from 'hono';
import { requireAuth, getAuth, getDb } from '../middleware/index.js';
import {
  BOUNDED_JSON_BODY_POLICIES,
  boundedJsonBodyFailureResponse,
  readBoundedJsonBody,
} from '../bounded-json-body.js';
import { sendOrganisationInviteEmail } from '../email.js';
import { organisations, orgMembers, orgClasses, classMembers, orgInvitations, orgSettings, orgBilling, subscriptionSeats, users, dailyStats, streaks, typingSessions, keyMastery } from '@typeforge/db';
import { eq, and, or, sql, inArray, desc, isNull, gt } from 'drizzle-orm';
import Stripe from 'stripe';

const app = new Hono();

// Org seat pricing: $6/seat/month (in cents)
const SEAT_PRICE_CENTS = 600;
const SEAT_PRICE_ID = process.env.STRIPE_SEAT_PRICE_ID || 'price_seat_placeholder';
const ORG_MANAGER_ROLES = ['admin', 'teacher'] as const;

/**
 * GET /organisations/invitations/:token - Public lookup of an invitation by token
 */
app.get('/invitations/:token', async (c) => {
  const db = getDb(c);
  const token = c.req.param('token') as string;

  const [row] = await db
    .select({
      id: orgInvitations.id,
      orgId: orgInvitations.orgId,
      classId: orgInvitations.classId,
      email: orgInvitations.email,
      role: orgInvitations.role,
      expiresAt: orgInvitations.expiresAt,
      acceptedAt: orgInvitations.acceptedAt,
      orgName: organisations.name,
      className: orgClasses.name,
    })
    .from(orgInvitations)
    .innerJoin(organisations, eq(orgInvitations.orgId, organisations.id))
    .leftJoin(orgClasses, eq(orgInvitations.classId, orgClasses.id))
    .where(eq(orgInvitations.token, token))
    .limit(1);

  if (!row) {
    return c.json({ error: 'Invitation not found', code: 'NOT_FOUND' }, 404);
  }

  const isExpired = new Date(row.expiresAt).getTime() <= Date.now();
  return c.json({
    invitation: {
      id: row.id,
      orgId: row.orgId,
      orgName: row.orgName,
      classId: row.classId,
      className: row.className,
      email: row.email,
      role: row.role,
      expiresAt: row.expiresAt,
      acceptedAt: row.acceptedAt,
      status: row.acceptedAt ? 'accepted' : isExpired ? 'expired' : 'pending',
    },
  });
});

// All remaining org routes require authentication
app.use('*', requireAuth);

/**
 * POST /organisations/invitations/:token/accept - Accept an organisation invitation
 */
app.post('/invitations/:token/accept', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const token = c.req.param('token') as string;

  const [invite] = await db
    .select({
      id: orgInvitations.id,
      orgId: orgInvitations.orgId,
      classId: orgInvitations.classId,
      email: orgInvitations.email,
      role: orgInvitations.role,
      invitedBy: orgInvitations.invitedBy,
      expiresAt: orgInvitations.expiresAt,
      acceptedAt: orgInvitations.acceptedAt,
      orgName: organisations.name,
      classOrgId: orgClasses.orgId,
    })
    .from(orgInvitations)
    .innerJoin(organisations, eq(orgInvitations.orgId, organisations.id))
    .leftJoin(orgClasses, eq(orgInvitations.classId, orgClasses.id))
    .where(eq(orgInvitations.token, token))
    .limit(1);

  if (!invite) {
    return c.json({ error: 'Invitation not found', code: 'NOT_FOUND' }, 404);
  }

  // The token alone is not a credential. Bind acceptance to the invited mailbox
  // before any write: a forwarded or leaked invitation must not let a different
  // account join in the invitee's place, inherit the invited role, or consume
  // their seat. Checked before the already-accepted shortcut so even the state
  // of an invitation is not disclosed to a non-invitee.
  const [account] = await db
    .select({ email: users.email, emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.id, auth.userId))
    .limit(1);

  const accountEmail = account?.email.trim().toLowerCase() ?? null;
  const inviteEmail = invite.email.trim().toLowerCase();

  if (!accountEmail || accountEmail !== inviteEmail) {
    return c.json(
      {
        error: 'This invitation was issued to a different email address.',
        code: 'INVITATION_EMAIL_MISMATCH',
      },
      403
    );
  }

  // Email is the only thing binding the invitation, so only an attested address
  // can prove control of the mailbox it was sent to.
  if (!account?.emailVerified) {
    return c.json(
      {
        error: 'Verify your email address before accepting this invitation.',
        code: 'EMAIL_VERIFICATION_REQUIRED',
      },
      403
    );
  }

  // A class id is trusted only when it belongs to the inviting organisation.
  // Without this, an invitation carrying another org's class id would add the
  // member to a class they were never invited to. Fail closed before any write.
  if (invite.classId && invite.classOrgId !== invite.orgId) {
    return c.json(
      {
        error: 'Invitation references a class from another organisation.',
        code: 'INVITATION_CLASS_ORG_MISMATCH',
      },
      409
    );
  }

  if (invite.acceptedAt) {
    return c.json({
      accepted: true,
      alreadyAccepted: true,
      orgId: invite.orgId,
      orgName: invite.orgName,
      role: invite.role,
    });
  }

  if (new Date(invite.expiresAt).getTime() <= Date.now()) {
    return c.json({ error: 'Invitation has expired', code: 'INVITATION_EXPIRED' }, 410);
  }

  const [existingMembership] = await db
    .select()
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, invite.orgId), eq(orgMembers.userId, auth.userId)))
    .limit(1);

  if (!existingMembership) {
    if (invite.role === 'student') {
      const [billing] = await db
        .select({
          purchasedSeats: orgBilling.purchasedSeats,
        })
        .from(orgBilling)
        .where(eq(orgBilling.orgId, invite.orgId))
        .limit(1);

      const [seatCountRecord] = await db
        .select({ count: sql<number>`count(*)` })
        .from(subscriptionSeats)
        .where(
          and(
            eq(subscriptionSeats.orgId, invite.orgId),
            or(
              sql`${subscriptionSeats.revokedAt} IS NULL`,
              sql`${subscriptionSeats.reassignableAt} > NOW()`
            )
          )
        );
      const dynamicSeatCount = Number(seatCountRecord?.count || 0);

      if (billing && dynamicSeatCount >= billing.purchasedSeats) {
        return c.json(
          {
            error: 'No available student seats in this organisation.',
            code: 'NO_SEATS_AVAILABLE',
          },
          403
        );
      }

      const [expiredSeat] = await db
        .select()
        .from(subscriptionSeats)
        .where(
          and(
            eq(subscriptionSeats.orgId, invite.orgId),
            sql`${subscriptionSeats.revokedAt} IS NOT NULL`,
            sql`${subscriptionSeats.reassignableAt} <= NOW()`
          )
        )
        .limit(1);

      if (expiredSeat) {
        await db
          .update(subscriptionSeats)
          .set({
            userId: auth.userId,
            allocatedAt: new Date(),
            revokedAt: null,
            reassignableAt: null,
          })
          .where(eq(subscriptionSeats.id, expiredSeat.id));
      } else {
        await db.insert(subscriptionSeats).values({
          orgId: invite.orgId,
          userId: auth.userId,
          allocatedAt: new Date(),
        });
      }

      await db
        .update(orgBilling)
        .set({
          currentSeatCount: dynamicSeatCount + 1,
          updatedAt: new Date(),
        })
        .where(eq(orgBilling.orgId, invite.orgId));
    }

    await db.insert(orgMembers).values({
      orgId: invite.orgId,
      userId: auth.userId,
      role: invite.role,
      status: 'active',
      invitedEmail: invite.email,
      invitedBy: invite.invitedBy,
      joinedAt: new Date(),
    });
  } else if (existingMembership.status !== 'active') {
    await db
      .update(orgMembers)
      .set({ status: 'active', joinedAt: new Date(), updatedAt: new Date() })
      .where(eq(orgMembers.id, existingMembership.id));
  }

  if (invite.classId) {
    await db
      .insert(classMembers)
      .values({
        classId: invite.classId,
        userId: auth.userId,
      })
      .onConflictDoNothing();
  }

  await db
    .update(users)
    .set({
      accountType: 'institutional',
      role: invite.role === 'admin' ? 'org_admin' : invite.role === 'teacher' ? 'teacher' : 'learner',
      status: 'active',
      updatedAt: new Date(),
    })
    .where(eq(users.id, auth.userId));

  await db
    .update(orgInvitations)
    .set({ acceptedAt: new Date() })
    .where(eq(orgInvitations.id, invite.id));

  return c.json({
    accepted: true,
    orgId: invite.orgId,
    orgName: invite.orgName,
    role: invite.role,
    classId: invite.classId,
  });
});

/**
 * Initialize Stripe client
 */
function getStripe(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new Error('STRIPE_SECRET_KEY not configured');
  }
  return new Stripe(secretKey, { apiVersion: '2023-10-16' });
}

async function getOrgMembership(db: any, orgId: string, userId: string) {
  const [membership] = await db
    .select({ role: orgMembers.role, status: orgMembers.status })
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)))
    .limit(1);

  return membership;
}

async function markUserAsInstitutional(db: any, userId: string, role: 'org_admin' | 'teacher' = 'org_admin') {
  await db
    .update(users)
    .set({
      accountType: 'institutional',
      role,
      status: 'active',
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));
}

async function requireOrgManager(c: any, orgId: string) {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const membership = await getOrgMembership(db, orgId, auth.userId);

  if (!membership || membership.status !== 'active' || !ORG_MANAGER_ROLES.includes(membership.role)) {
    return c.json({ error: 'Insufficient organisation permissions', code: 'FORBIDDEN' }, 403);
  }

  await markUserAsInstitutional(db, auth.userId, membership.role === 'admin' ? 'org_admin' : 'teacher');

  return null;
}

/**
 * GET /organisations - List user's organisations
 */
app.get('/', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  
  // Get orgs where user is a member
  const memberships = await db
    .select({
      org: organisations,
      member: orgMembers,
    })
    .from(orgMembers)
    .innerJoin(organisations, eq(orgMembers.orgId, organisations.id))
    .where(eq(orgMembers.userId, auth.userId));
  
  return c.json({ organisations: memberships });
});

/**
 * POST /organisations - Create a new organisation
 */
app.post('/', async (c) => {
  try {
    const auth = getAuth(c)!;
    const db = getDb(c);
    
    const parsedBody = await readBoundedJsonBody(
      c.req.raw,
      BOUNDED_JSON_BODY_POLICIES.organisationCreation
    );
    if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
    const body = parsedBody.value as {
      name: string;
      slug: string;
      orgType?: typeof organisations.$inferInsert.orgType;
      countryCode?: string | null;
      website?: string | null;
    };
    const { name, slug, orgType, countryCode, website } = body;
    
    const [org] = await db.insert(organisations).values({
      name,
      slug,
      orgType: orgType ?? 'school',
      status: 'trial',
      homeRegion: auth.region,
      countryCode,
      website,
    }).returning();
    
    // Add creator as admin
    await db.insert(orgMembers).values({
      orgId: org!.id,
      userId: auth.userId,
      role: 'admin',
      status: 'active',
      joinedAt: new Date(),
    });

    await markUserAsInstitutional(db, auth.userId, 'org_admin');
    
    // Create default org settings
    await db.insert(orgSettings).values({
      orgId: org!.id,
    });
    
    // Initialize org billing record
    await db.insert(orgBilling).values({
      orgId: org!.id,
      seatPriceCents: SEAT_PRICE_CENTS,
      billingInterval: 'monthly',
      currentSeatCount: 1, // Creator counts as 1 seat
      purchasedSeats: 1,
    });
    
    return c.json({ organisation: org }, 201);
  } catch (err: any) {
    return c.json({ error: err.message, stack: err.stack }, 500);
  }
});

/**
 * GET /organisations/:id - Get organisation details
 */
app.get('/:id', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  
  const [org] = await db
    .select()
    .from(organisations)
    .where(eq(organisations.id, orgId))
    .limit(1);
  
  if (!org) {
    return c.json({ error: 'Organisation not found', code: 'NOT_FOUND' }, 404);
  }
  
  // Check membership
  const [membership] = await db
    .select()
    .from(orgMembers)
    .where(and(
      eq(orgMembers.orgId, orgId),
      eq(orgMembers.userId, auth.userId)
    ))
    .limit(1);
  
  if (!membership) {
    return c.json({ error: 'Access denied', code: 'FORBIDDEN' }, 403);
  }
  
  // Get settings
  const [settings] = await db
    .select()
    .from(orgSettings)
    .where(eq(orgSettings.orgId, orgId))
    .limit(1);
  
  // Get billing info
  const [billing] = await db
    .select()
    .from(orgBilling)
    .where(eq(orgBilling.orgId, orgId))
    .limit(1);
  
  return c.json({ 
    organisation: {
      ...org,
      settings,
      billing,
      userRole: membership.role,
    }
  });
});

/**
 * GET /organisations/:id/classes - List organisation classes
 */
app.get('/:id/classes', async (c) => {
  getAuth(c);
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  
  const classes = await db
    .select()
    .from(orgClasses)
    .where(and(eq(orgClasses.orgId, orgId), eq(orgClasses.archived, false)));
  
  return c.json({ classes });
});

/**
 * POST /organisations/:id/classes - Create a classroom
 */
app.post('/:id/classes', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;

  const parsedBody = await readBoundedJsonBody(
    c.req.raw,
    BOUNDED_JSON_BODY_POLICIES.organisationClassCreation
  );
  if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
  const body = parsedBody.value as {
    name?: string;
    description?: string | null;
    languageCode?: string | null;
    layoutId?: string | null;
  };

  if (!body.name || !body.name.trim()) {
    return c.json({ error: 'Class name is required', code: 'INVALID_CLASS_NAME' }, 400);
  }

  const [created] = await db
    .insert(orgClasses)
    .values({
      orgId,
      name: body.name.trim(),
      description: body.description?.trim() || null,
      teacherId: auth.userId,
      languageCode: body.languageCode || null,
      layoutId: body.layoutId || null,
    })
    .returning();

  return c.json({ class: created }, 201);
});

/**
 * DELETE /organisations/:id/classes/:classId - Archive a classroom
 */
app.delete('/:id/classes/:classId', async (c) => {
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const classId = c.req.param('classId') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;

  await db
    .update(orgClasses)
    .set({ archived: true, updatedAt: new Date() })
    .where(and(eq(orgClasses.id, classId), eq(orgClasses.orgId, orgId)));

  return c.json({ success: true, classId });
});

/**
 * PUT /organisations/:id/settings - Update organisation classroom policies
 */
app.put('/:id/settings', async (c) => {
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;

  const parsedBody = await readBoundedJsonBody(
    c.req.raw,
    BOUNDED_JSON_BODY_POLICIES.organisationSettingsUpdate
  );
  if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
  const body = parsedBody.value as {
    enforceLayout?: string | null;
    enforceLanguage?: string | null;
    placementTestCooldownHours?: number;
    placementTestsEnabled?: boolean;
    defaultUiLocale?: string;
    allowSelfEnrol?: boolean;
  };

  const [updated] = await db
    .insert(orgSettings)
    .values({
      orgId,
      enforceLayout: body.enforceLayout ?? null,
      enforceLanguage: body.enforceLanguage ?? null,
      placementTestCooldownHours: Math.max(0, Number(body.placementTestCooldownHours ?? 0)),
      placementTestsEnabled: body.placementTestsEnabled ?? true,
      defaultUiLocale: body.defaultUiLocale || 'en',
      allowSelfEnrol: body.allowSelfEnrol ?? false,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: orgSettings.orgId,
      set: {
        ...(body.enforceLayout !== undefined ? { enforceLayout: body.enforceLayout } : {}),
        ...(body.enforceLanguage !== undefined ? { enforceLanguage: body.enforceLanguage } : {}),
        ...(body.placementTestCooldownHours !== undefined
          ? { placementTestCooldownHours: Math.max(0, Number(body.placementTestCooldownHours)) }
          : {}),
        ...(body.placementTestsEnabled !== undefined
          ? { placementTestsEnabled: body.placementTestsEnabled }
          : {}),
        ...(body.defaultUiLocale !== undefined ? { defaultUiLocale: body.defaultUiLocale } : {}),
        ...(body.allowSelfEnrol !== undefined ? { allowSelfEnrol: body.allowSelfEnrol } : {}),
        updatedAt: new Date(),
      },
    })
    .returning();

  return c.json({ settings: updated });
});

/**
 * GET /organisations/:id/dashboard - Get statistical aggregates for org
 */
app.get('/:id/dashboard', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  
  const [membership] = await db
    .select()
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, auth.userId)))
    .limit(1);
    
  if (!membership) {
    return c.json({ error: 'Access denied', code: 'FORBIDDEN' }, 403);
  }

  // Dashboard learning metrics are student-only. Teachers/admins can manage the org,
  // but their practice stats should not skew classroom analytics.
  const allMembers = await db
    .select({ status: orgMembers.status, userId: orgMembers.userId, role: orgMembers.role })
    .from(orgMembers)
    .where(eq(orgMembers.orgId, orgId));

  const studentMembers = allMembers.filter(m => m.role === 'student');
  const totalMembers = studentMembers.length;
  const activeMembers = studentMembers.filter(m => m.status === 'active').length;
  const userIds = studentMembers.map(m => m.userId).filter(Boolean) as string[];

  let averageAccuracy = 0;
  let averageWpm = 0;
  let totalLessonsCompleted = 0;
  let atRiskCount = 0;

  if (userIds.length > 0) {
    const stats = await db.select({
        userId: dailyStats.userId,
        avgAccuracy: sql<number>`AVG(${dailyStats.avgAccuracy})`,
        avgWpm: sql<number>`AVG(${dailyStats.avgWpm})`,
        lessonsCompleted: sql<number>`SUM(${dailyStats.lessonsCompleted})`
      })
      .from(dailyStats)
      .where(inArray(dailyStats.userId, userIds))
      .groupBy(dailyStats.userId);

    if (stats.length > 0) {
      const totalAccuracy = stats.reduce((sum, s) => sum + (Number(s.avgAccuracy) || 0), 0);
      const totalWpm = stats.reduce((sum, s) => sum + (Number(s.avgWpm) || 0), 0);
      const totalLessons = stats.reduce((sum, s) => sum + (Number(s.lessonsCompleted) || 0), 0);
      averageAccuracy = Math.round(totalAccuracy / stats.length);
      averageWpm = Math.round(totalWpm / stats.length);
      totalLessonsCompleted = totalLessons;
      atRiskCount = stats.filter(s => (Number(s.avgAccuracy) || 0) < 70).length;
    }
  }

  // Get seat info
  const [billing] = await db
    .select({
      purchasedSeats: orgBilling.purchasedSeats,
      currentSeatCount: orgBilling.currentSeatCount,
      seatCooldownDays: orgBilling.seatCooldownDays,
      seatPriceCents: orgBilling.seatPriceCents,
    })
    .from(orgBilling)
    .where(eq(orgBilling.orgId, orgId))
    .limit(1);

  return c.json({ 
    stats: {
      totalMembers,
      activeMembers,
      averageAccuracy,
      averageWpm,
      totalLessonsCompleted,
      atRiskCount,
      seats: billing ? {
        used: billing.currentSeatCount,
        purchased: billing.purchasedSeats,
        cooldownDays: billing.seatCooldownDays,
        pricePerSeatCents: billing.seatPriceCents,
      } : null,
    }
  });
});

/**
 * GET /organisations/:id/members - List organisation members
 */
app.get('/:id/members', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  
  const [membership] = await db
    .select()
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, auth.userId)))
    .limit(1);
    
  if (!membership) {
    return c.json({ error: 'Access denied', code: 'FORBIDDEN' }, 403);
  }

  const rawMembers = await db
    .select({
      member: orgMembers,
      user: users,
    })
    .from(orgMembers)
    .innerJoin(users, eq(orgMembers.userId, users.id))
    .where(eq(orgMembers.orgId, orgId));

  const userIds = rawMembers.map(m => m.user.id);
  
  const stats = userIds.length > 0 
    ? await db.select({
        userId: dailyStats.userId,
        avgWpm: sql<number>`AVG(${dailyStats.avgWpm})`,
        avgAccuracy: sql<number>`AVG(${dailyStats.avgAccuracy})`,
        lessonsCompleted: sql<number>`SUM(${dailyStats.lessonsCompleted})`
      })
      .from(dailyStats)
      .where(inArray(dailyStats.userId, userIds))
      .groupBy(dailyStats.userId)
    : [];

  const userStreaks = userIds.length > 0
    ? await db.select()
      .from(streaks)
      .where(and(inArray(streaks.userId, userIds), eq(streaks.type, 'daily')))
    : [];

  const members = rawMembers.map(m => {
    const userStat = stats.find(s => s.userId === m.user.id);
    const userStreak = userStreaks.find(s => s.userId === m.user.id);
    return {
      id: m.user.id,
      name: m.user.displayName || m.user.firstName || m.user.email?.split('@')[0] || 'Unknown',
      email: m.user.email,
      status: m.member.status,
      lastActive: m.user.lastActiveAt,
      role: m.member.role,
      wpm: userStat ? Math.round(Number(userStat.avgWpm) || 0) : 0,
      accuracy: userStat ? Math.round(Number(userStat.avgAccuracy) || 0) : 0,
      lessonsCompleted: userStat ? Number(userStat.lessonsCompleted) || 0 : 0,
      streak: userStreak ? userStreak.currentStreak : 0,
    };
  });
  
  return c.json({ members });
});

/**
 * GET /organisations/:id/members/:userId/performance - Student drill-down
 */
app.get('/:id/members/:userId/performance', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const targetUserId = c.req.param('userId') as string;

  const [requesterMembership] = await db
    .select({ role: orgMembers.role, status: orgMembers.status })
    .from(orgMembers)
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, auth.userId)))
    .limit(1);

  if (!requesterMembership || requesterMembership.status !== 'active') {
    return c.json({ error: 'Access denied', code: 'FORBIDDEN' }, 403);
  }

  if (!ORG_MANAGER_ROLES.includes(requesterMembership.role as (typeof ORG_MANAGER_ROLES)[number])) {
    return c.json({ error: 'Insufficient organisation permissions', code: 'FORBIDDEN' }, 403);
  }

  const [student] = await db
    .select({
      id: users.id,
      name: users.displayName,
      firstName: users.firstName,
      email: users.email,
      lastActive: users.lastActiveAt,
      memberStatus: orgMembers.status,
      role: orgMembers.role,
    })
    .from(orgMembers)
    .innerJoin(users, eq(orgMembers.userId, users.id))
    .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, targetUserId)))
    .limit(1);

  if (!student) {
    return c.json({ error: 'Student not found in organisation', code: 'NOT_FOUND' }, 404);
  }

  if (student.role !== 'student') {
    return c.json({ error: 'Performance drill-down is only available for students', code: 'NOT_STUDENT' }, 400);
  }

  const [summary] = await db
    .select({
      sessions: sql<number>`COUNT(*)`,
      avgWpm: sql<number>`AVG(${typingSessions.wpm})`,
      avgAccuracy: sql<number>`AVG(${typingSessions.accuracy})`,
      bestWpm: sql<number>`MAX(${typingSessions.wpm})`,
      totalMinutes: sql<number>`SUM(COALESCE(${typingSessions.durationSeconds}, 0)) / 60`,
      totalErrors: sql<number>`SUM(${typingSessions.errors})`,
    })
    .from(typingSessions)
    .where(and(eq(typingSessions.userId, targetUserId), eq(typingSessions.status, 'completed')));

  const recentSessions = await db
    .select({
      id: typingSessions.id,
      lessonId: typingSessions.lessonId,
      languageCode: typingSessions.languageCode,
      layoutId: typingSessions.layoutId,
      completedAt: typingSessions.completedAt,
      durationSeconds: typingSessions.durationSeconds,
      wpm: typingSessions.wpm,
      accuracy: typingSessions.accuracy,
      errors: typingSessions.errors,
      consistency: typingSessions.consistency,
    })
    .from(typingSessions)
    .where(and(eq(typingSessions.userId, targetUserId), eq(typingSessions.status, 'completed')))
    .orderBy(desc(typingSessions.completedAt))
    .limit(12);

  const trendRows = await db
    .select({
      date: dailyStats.date,
      languageCode: dailyStats.languageCode,
      totalSessions: dailyStats.totalSessions,
      totalMinutes: dailyStats.totalMinutes,
      avgWpm: dailyStats.avgWpm,
      avgAccuracy: dailyStats.avgAccuracy,
      bestWpm: dailyStats.bestWpm,
      lessonsCompleted: dailyStats.lessonsCompleted,
    })
    .from(dailyStats)
    .where(eq(dailyStats.userId, targetUserId))
    .orderBy(desc(dailyStats.date))
    .limit(14);

  const weakKeys = await db
    .select({
      key: keyMastery.key,
      layoutId: keyMastery.layoutId,
      masteryLevel: keyMastery.masteryLevel,
      totalAttempts: keyMastery.totalAttempts,
      correctAttempts: keyMastery.correctAttempts,
      avgDwellTime: keyMastery.avgDwellTime,
      lastPracticedAt: keyMastery.lastPracticedAt,
    })
    .from(keyMastery)
    .where(eq(keyMastery.userId, targetUserId))
    .orderBy(keyMastery.masteryLevel)
    .limit(10);

  return c.json({
    student: {
      id: student.id,
      name: student.name || student.firstName || student.email?.split('@')[0] || 'Unknown',
      email: student.email,
      status: student.memberStatus,
      lastActive: student.lastActive,
    },
    summary: {
      sessions: Number(summary?.sessions || 0),
      avgWpm: Math.round(Number(summary?.avgWpm || 0)),
      avgAccuracy: Math.round(Number(summary?.avgAccuracy || 0)),
      bestWpm: Math.round(Number(summary?.bestWpm || 0)),
      totalMinutes: Math.round(Number(summary?.totalMinutes || 0)),
      totalErrors: Number(summary?.totalErrors || 0),
    },
    recentSessions,
    trend: trendRows.reverse(),
    weakKeys,
  });
});

/**
 * GET /organisations/:id/invitations - List pending invitations for an organisation
 */
app.get('/:id/invitations', async (c) => {
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;

  const rows = await db
    .select({
      id: orgInvitations.id,
      email: orgInvitations.email,
      role: orgInvitations.role,
      classId: orgInvitations.classId,
      className: orgClasses.name,
      invitedAt: orgInvitations.createdAt,
      expiresAt: orgInvitations.expiresAt,
    })
    .from(orgInvitations)
    .leftJoin(orgClasses, eq(orgInvitations.classId, orgClasses.id))
    .where(
      and(
        eq(orgInvitations.orgId, orgId),
        isNull(orgInvitations.acceptedAt),
        gt(orgInvitations.expiresAt, new Date())
      )
    )
    .orderBy(desc(orgInvitations.createdAt));

  return c.json({ invitations: rows });
});

/**
 * DELETE /organisations/:id/invitations/:invitationId - Cancel a pending invitation
 */
app.delete('/:id/invitations/:invitationId', async (c) => {
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const invitationId = c.req.param('invitationId') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;

  await db
    .delete(orgInvitations)
    .where(and(eq(orgInvitations.id, invitationId), eq(orgInvitations.orgId, orgId)));

  return c.json({ success: true, invitationId });
});

/**
 * POST /organisations/:id/invite - Invite a member
 */
app.post('/:id/invite', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;

  const parsedBody = await readBoundedJsonBody(
    c.req.raw,
    BOUNDED_JSON_BODY_POLICIES.organisationInvitation
  );
  if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
  const body = parsedBody.value as {
    email: string;
    role?: NonNullable<typeof orgInvitations.$inferInsert.role>;
    classId?: string | null;
  };
  const { email, role, classId } = body;

  // Check if we have available seats
  const [billing] = await db
    .select({
      currentSeatCount: orgBilling.currentSeatCount,
      purchasedSeats: orgBilling.purchasedSeats,
    })
    .from(orgBilling)
    .where(eq(orgBilling.orgId, orgId))
    .limit(1);

  if (billing && billing.currentSeatCount >= billing.purchasedSeats) {
    return c.json({
      error: 'No available seats. Please purchase more seats.',
      code: 'NO_SEATS_AVAILABLE',
      currentSeats: billing.currentSeatCount,
      purchasedSeats: billing.purchasedSeats,
    }, 403);
  }

  // Create invitation
  const [invitation] = await db.insert(orgInvitations).values({
    orgId,
    classId: classId || null,
    email,
    role: role ?? 'student',
    invitedBy: auth.userId,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
  }).returning();

  // Send invitation email via Resend
  const [orgRow] = await db
    .select({ name: organisations.name })
    .from(organisations)
    .where(eq(organisations.id, orgId))
    .limit(1);

  let className: string | null = null;
  if (classId) {
    const [classRow] = await db
      .select({ name: orgClasses.name })
      .from(orgClasses)
      .where(and(eq(orgClasses.id, classId), eq(orgClasses.orgId, orgId)))
      .limit(1);
    className = classRow?.name ?? null;
  }

  const emailResult = await sendOrganisationInviteEmail({
    to: email,
    orgName: orgRow?.name || 'your institution',
    role: invitation!.role,
    className,
    token: invitation!.token,
  });

  return c.json({
    invitation,
    emailSent: emailResult.sent,
  }, 201);
});

/**
 * POST /organisations/:id/billing/seats - Create Stripe subscription for org seat licensing
 */
app.post('/:id/billing/seats', async (c) => {
  getAuth(c);
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;
  
  const parsedBody = await readBoundedJsonBody(
    c.req.raw,
    BOUNDED_JSON_BODY_POLICIES.organisationSeatCheckout
  );
  if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
  const body = parsedBody.value as {
    seatCount: number;
    cooldownDays?: number;
    successUrl?: string;
    cancelUrl?: string;
  };
  const { seatCount, cooldownDays = 180, successUrl, cancelUrl } = body;
  
  if (!seatCount || seatCount < 1) {
    return c.json({ error: 'Seat count must be at least 1', code: 'INVALID_SEAT_COUNT' }, 400);
  }
  
  if (cooldownDays !== 90 && cooldownDays !== 180) {
    return c.json({ error: 'Cooldown days must be 90 or 180', code: 'INVALID_COOLDOWN' }, 400);
  }
  
  const priceId = (cooldownDays === 90
    ? process.env.STRIPE_SEAT_PRICE_ID_90
    : process.env.STRIPE_SEAT_PRICE_ID_180)?.trim();
    
  const priceCents = cooldownDays === 90 ? 600 : 800;
  const appUrl = (process.env.APP_URL || 'https://www.typingscholar.com').replace(/\/+$/, '');

  if (!priceId || priceId.toLowerCase().includes('placeholder') || !process.env.STRIPE_SECRET_KEY?.trim()) {
    return c.json({
      error: 'Billing is temporarily unavailable. Please try again later.',
      code: 'BILLING_NOT_CONFIGURED',
    }, 503);
  }

  try {
    const stripe = getStripe();

    // Get org details
    const [org] = await db
      .select({ name: organisations.name, stripeCustomerId: organisations.stripeCustomerId })
      .from(organisations)
      .where(eq(organisations.id, orgId))
      .limit(1);

    if (!org) {
      return c.json({ error: 'Organisation not found', code: 'NOT_FOUND' }, 404);
    }

    // Get or create Stripe customer
    let customerId = org.stripeCustomerId;

    if (!customerId) {
      const customer = await stripe.customers.create({
        name: org.name,
        metadata: {
          orgId,
          type: 'organisation',
        },
      });
      customerId = customer.id;

      // Store customer ID
      await db
        .update(organisations)
        .set({ stripeCustomerId: customerId })
        .where(eq(organisations.id, orgId));
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId as string,
      line_items: [
        {
          price: priceId,
          quantity: seatCount,
        },
      ],
      mode: 'subscription',
      success_url: successUrl || `${appUrl}/org/${orgId}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: cancelUrl || `${appUrl}/org/${orgId}/billing/cancel`,
      metadata: {
        orgId,
        type: 'org_seats',
        seatCount: seatCount.toString(),
      },
      subscription_data: {
        metadata: {
          orgId,
          type: 'org_seats',
          seatCount: seatCount.toString(),
          cooldownDays: cooldownDays.toString(),
        },
      },
    });
    
    // Update billing record with pending seat count and cooldown settings
    await db
      .update(orgBilling)
      .set({
        pendingSeatCount: seatCount,
        seatCooldownDays: cooldownDays,
        seatPriceCents: priceCents,
        updatedAt: new Date(),
      })
      .where(eq(orgBilling.orgId, orgId));
    
    return c.json({
      checkoutUrl: session.url,
      sessionId: session.id,
      seatCount,
      cooldownDays,
      monthlyCost: (seatCount * priceCents) / 100,
    });
  } catch (error: any) {
    console.error('Stripe checkout error:', error);
    return c.json({ error: error.message || 'Failed to initialize Stripe checkout' }, 500);
  }
});

/**
 * POST /organisations/:id/billing/seats/upgrade - Add seats with prorated billing
 */
app.post('/:id/billing/seats/upgrade', async (c) => {
  getAuth(c);
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;
  
  const parsedBody = await readBoundedJsonBody(
    c.req.raw,
    BOUNDED_JSON_BODY_POLICIES.organisationSeatUpgrade
  );
  if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
  const body = parsedBody.value as { additionalSeats?: number };
  const { additionalSeats } = body;
  
  if (!additionalSeats || additionalSeats < 1) {
    return c.json({ error: 'Must add at least 1 seat', code: 'INVALID_SEAT_COUNT' }, 400);
  }
  
  // Get current billing info
  const [billing] = await db
    .select({
      stripeSubscriptionId: orgBilling.stripeSubscriptionId,
      currentSeatCount: orgBilling.currentSeatCount,
      purchasedSeats: orgBilling.purchasedSeats,
    })
    .from(orgBilling)
    .where(eq(orgBilling.orgId, orgId))
    .limit(1);
  
  if (!billing?.stripeSubscriptionId) {
    return c.json({ error: 'No active subscription found', code: 'NO_SUBSCRIPTION' }, 404);
  }

  if (billing.stripeSubscriptionId.startsWith('mock_session_')) {
    return c.json({
      error: 'A paid subscription is required. Please complete checkout.',
      code: 'BILLING_REQUIRES_CHECKOUT',
    }, 409);
  }
  
  // Get current subscription
  const stripe = getStripe();
  const subscription = await stripe.subscriptions.retrieve(billing.stripeSubscriptionId);
  
  // Find the seat item
  const seatItem = subscription.items.data.find(
    (item) => 
      item.price.id === (process.env.STRIPE_SEAT_PRICE_ID_90 || 'price_seat_90_placeholder') ||
      item.price.id === (process.env.STRIPE_SEAT_PRICE_ID_180 || 'price_seat_180_placeholder') ||
      item.price.id === (process.env.STRIPE_SEAT_PRICE_ID || SEAT_PRICE_ID)
  );
  
  if (!seatItem) {
    return c.json({ error: 'Seat subscription item not found', code: 'ITEM_NOT_FOUND' }, 404);
  }
  
  // Update subscription quantity (prorated)
  const newQuantity = (seatItem.quantity || 1) + additionalSeats;
  
  await stripe.subscriptionItems.update(seatItem.id, {
    quantity: newQuantity,
    proration_behavior: 'create_prorations',
  });
  
  // Update billing record
  await db
    .update(orgBilling)
    .set({
      purchasedSeats: newQuantity,
      updatedAt: new Date(),
    })
    .where(eq(orgBilling.orgId, orgId));
  
  return c.json({
    success: true,
    previousSeats: seatItem.quantity || 1,
    newSeats: newQuantity,
    additionalSeats,
    proratedCharge: true,
  });
});

/**
 * POST /organisations/:id/billing/seats/downgrade - Remove seats at end of billing period
 */
app.post('/:id/billing/seats/downgrade', async (c) => {
  getAuth(c);
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;
  
  const parsedBody = await readBoundedJsonBody(
    c.req.raw,
    BOUNDED_JSON_BODY_POLICIES.organisationSeatDowngrade
  );
  if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
  const body = parsedBody.value as { targetSeats?: number };
  const { targetSeats } = body;
  
  if (!targetSeats || targetSeats < 1) {
    return c.json({ error: 'Must keep at least 1 seat', code: 'INVALID_SEAT_COUNT' }, 400);
  }
  
  // Get current billing info
  const [billing] = await db
    .select({
      stripeSubscriptionId: orgBilling.stripeSubscriptionId,
      currentSeatCount: orgBilling.currentSeatCount,
      purchasedSeats: orgBilling.purchasedSeats,
    })
    .from(orgBilling)
    .where(eq(orgBilling.orgId, orgId))
    .limit(1);
  
  if (!billing?.stripeSubscriptionId) {
    return c.json({ error: 'No active subscription found', code: 'NO_SUBSCRIPTION' }, 404);
  }

  if (billing.stripeSubscriptionId.startsWith('mock_session_')) {
    return c.json({
      error: 'A paid subscription is required. Please complete checkout.',
      code: 'BILLING_REQUIRES_CHECKOUT',
    }, 409);
  }
  
  if (targetSeats >= billing.purchasedSeats) {
    return c.json({ error: 'Target seats must be less than current purchased seats', code: 'INVALID_DOWNGRADE' }, 400);
  }
  
  if (targetSeats < billing.currentSeatCount) {
    return c.json({ 
      error: `Cannot reduce to ${targetSeats} seats when ${billing.currentSeatCount} seats are in use`,
      code: 'SEATS_IN_USE',
      currentSeatCount: billing.currentSeatCount,
    }, 400);
  }
  
  // Get current subscription
  const stripe = getStripe();
  const subscription = await stripe.subscriptions.retrieve(billing.stripeSubscriptionId);
  
  // Find the seat item
  const seatItem = subscription.items.data.find(
    (item) => 
      item.price.id === (process.env.STRIPE_SEAT_PRICE_ID_90 || 'price_seat_90_placeholder') ||
      item.price.id === (process.env.STRIPE_SEAT_PRICE_ID_180 || 'price_seat_180_placeholder') ||
      item.price.id === (process.env.STRIPE_SEAT_PRICE_ID || SEAT_PRICE_ID)
  );
  
  if (!seatItem) {
    return c.json({ error: 'Seat subscription item not found', code: 'ITEM_NOT_FOUND' }, 404);
  }
  
  // Schedule quantity update at period end
  await stripe.subscriptionItems.update(seatItem.id, {
    quantity: targetSeats,
    proration_behavior: 'none', // No proration for downgrades at period end
  });
  
  // Update billing record
  await db
    .update(orgBilling)
    .set({
      purchasedSeats: targetSeats,
      updatedAt: new Date(),
    })
    .where(eq(orgBilling.orgId, orgId));
  
  return c.json({
    success: true,
    previousSeats: billing.purchasedSeats,
    newSeats: targetSeats,
    effectiveAt: 'end_of_period',
    nextBillingDate: new Date(subscription.current_period_end * 1000),
  });
});

/**
 * GET /organisations/:id/seats - Get current seat usage vs purchased
 */
app.get('/:id/seats', async (c) => {
  const auth = getAuth(c)!;
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  
  // Check membership
  const [membership] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.orgId, orgId),
      eq(orgMembers.userId, auth.userId)
    ))
    .limit(1);
  
  if (!membership) {
    return c.json({ error: 'Access denied', code: 'FORBIDDEN' }, 403);
  }
  
  // Get billing info
  const [billing] = await db
    .select({
      currentSeatCount: orgBilling.currentSeatCount,
      purchasedSeats: orgBilling.purchasedSeats,
      pendingSeatCount: orgBilling.pendingSeatCount,
      seatPriceCents: orgBilling.seatPriceCents,
      billingInterval: orgBilling.billingInterval,
      stripeSubscriptionId: orgBilling.stripeSubscriptionId,
      seatCooldownDays: orgBilling.seatCooldownDays,
    })
    .from(orgBilling)
    .where(eq(orgBilling.orgId, orgId))
    .limit(1);
  
  if (!billing) {
    return c.json({ error: 'Billing info not found', code: 'NOT_FOUND' }, 404);
  }
  
  // Count active student members for seat display. Staff members manage seats; they
  // are not student seats.
  const memberCount = await db
    .select({ count: sql<number>`count(*)` })
    .from(orgMembers)
    .where(and(
      eq(orgMembers.orgId, orgId),
      eq(orgMembers.status, 'active'),
      eq(orgMembers.role, 'student')
    ));
  
  const activeMembers = memberCount[0]?.count || 0;
  
  // Get detailed seat assignments
  const seatDetails = await db
    .select({
      seat: subscriptionSeats,
      user: users,
    })
    .from(subscriptionSeats)
    .leftJoin(users, eq(subscriptionSeats.userId, users.id))
    .where(eq(subscriptionSeats.orgId, orgId));
  
  const [seatCountRecord] = await db
    .select({ count: sql<number>`count(*)` })
    .from(subscriptionSeats)
    .where(and(
      eq(subscriptionSeats.orgId, orgId),
      or(
        sql`${subscriptionSeats.revokedAt} IS NULL`,
        sql`${subscriptionSeats.reassignableAt} > NOW()`
      )
    ));
  const dynamicSeatCount = Number(seatCountRecord?.count || 0);
  
  // Sync the cached count
  await db.update(orgBilling)
    .set({ currentSeatCount: dynamicSeatCount })
    .where(eq(orgBilling.orgId, orgId));

  return c.json({
    seats: {
      activeMembers,
      purchased: billing.purchasedSeats,
      pending: billing.pendingSeatCount || 0,
      available: Math.max(0, billing.purchasedSeats - dynamicSeatCount),
      pricePerSeat: billing.seatPriceCents / 100,
      interval: billing.billingInterval,
      monthlyTotal: (billing.purchasedSeats * billing.seatPriceCents) / 100,
      hasActiveSubscription: !!billing.stripeSubscriptionId,
      seatCooldownDays: billing.seatCooldownDays,
    },
    seatAssignments: seatDetails,
  });
});

/**
 * POST /organisations/:id/seats/assign - Assign a seat to a user
 */
app.post('/:id/seats/assign', async (c) => {
  getAuth(c);
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;
  
  const parsedBody = await readBoundedJsonBody(
    c.req.raw,
    BOUNDED_JSON_BODY_POLICIES.organisationSeatAssignment
  );
  if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
  const body = parsedBody.value as {
    userId: string;
    role?: string;
  };
  const { userId, role = 'learner' } = body;
  
  // Check available seats
  const [billing] = await db
    .select({
      currentSeatCount: orgBilling.currentSeatCount,
      purchasedSeats: orgBilling.purchasedSeats,
    })
    .from(orgBilling)
    .where(eq(orgBilling.orgId, orgId))
    .limit(1);
  
  if (!billing) {
    return c.json({ error: 'Billing info not found', code: 'NOT_FOUND' }, 404);
  }
  
  // Calculate dynamic seat usage
  const [seatCountRecord] = await db
    .select({ count: sql<number>`count(*)` })
    .from(subscriptionSeats)
    .where(and(
      eq(subscriptionSeats.orgId, orgId),
      or(
        sql`${subscriptionSeats.revokedAt} IS NULL`,
        sql`${subscriptionSeats.reassignableAt} > NOW()`
      )
    ));
  const dynamicSeatCount = Number(seatCountRecord?.count || 0);
  
  if (dynamicSeatCount >= billing.purchasedSeats) {
    return c.json({ 
      error: 'No available seats',
      code: 'NO_SEATS_AVAILABLE',
    }, 403);
  }
  
  // Check if user is already a member
  const [existingMember] = await db
    .select()
    .from(orgMembers)
    .where(and(
      eq(orgMembers.orgId, orgId),
      eq(orgMembers.userId, userId)
    ))
    .limit(1);
  
  if (existingMember) {
    return c.json({ error: 'User is already a member', code: 'ALREADY_MEMBER' }, 409);
  }
  
  // Add member
  await db.insert(orgMembers).values({
    orgId,
    userId,
    role: role as NonNullable<typeof orgMembers.$inferInsert.role>,
    status: 'active',
    joinedAt: new Date(),
  });
  
  // Try to claim a cooled-down seat first
  const [expiredSeat] = await db.select()
    .from(subscriptionSeats)
    .where(and(
      eq(subscriptionSeats.orgId, orgId),
      sql`${subscriptionSeats.revokedAt} IS NOT NULL`,
      sql`${subscriptionSeats.reassignableAt} <= NOW()`
    ))
    .limit(1);

  if (expiredSeat) {
    await db.update(subscriptionSeats).set({
      userId,
      allocatedAt: new Date(),
      revokedAt: null,
      reassignableAt: null,
    }).where(eq(subscriptionSeats.id, expiredSeat.id));
  } else {
    await db.insert(subscriptionSeats).values({
      orgId,
      userId,
      allocatedAt: new Date(),
    });
  }
  
  // Update seat count cache
  await db
    .update(orgBilling)
    .set({
      currentSeatCount: dynamicSeatCount + 1,
      updatedAt: new Date(),
    })
    .where(eq(orgBilling.orgId, orgId));
  
  return c.json({
    success: true,
    userId,
    role,
    seatAssigned: true,
  }, 201);
});

/**
 * DELETE /organisations/:id/seats/:userId - Remove a seat assignment
 */
app.delete('/:id/seats/:userId', async (c) => {
  getAuth(c);
  const db = getDb(c);
  const orgId = c.req.param('id') as string;
  const targetUserId = c.req.param('userId') as string;
  const permissionError = await requireOrgManager(c, orgId);
  if (permissionError) return permissionError;
  
  // Get current billing info
  const [billing] = await db
    .select({ 
      currentSeatCount: orgBilling.currentSeatCount,
      seatCooldownDays: orgBilling.seatCooldownDays 
    })
    .from(orgBilling)
    .where(eq(orgBilling.orgId, orgId))
    .limit(1);
  
  if (!billing) {
    return c.json({ error: 'Billing info not found', code: 'NOT_FOUND' }, 404);
  }
  
  // Remove member
  await db
    .delete(orgMembers)
    .where(and(
      eq(orgMembers.orgId, orgId),
      eq(orgMembers.userId, targetUserId)
    ));
  
  // Mark seat as revoked and set cooldown
  const cooldownDays = billing.seatCooldownDays || 180;
  const reassignableAt = new Date(Date.now() + cooldownDays * 24 * 60 * 60 * 1000);

  await db
    .update(subscriptionSeats)
    .set({
      revokedAt: new Date(),
      reassignableAt,
    })
    .where(and(
      eq(subscriptionSeats.orgId, orgId),
      eq(subscriptionSeats.userId, targetUserId)
    ));
  
  // We do NOT decrement the cached seat count immediately because the seat is in cooldown.
  // The seat is still considered "active" towards the quota.
  await db
    .update(orgBilling)
    .set({
      updatedAt: new Date(),
    })
    .where(eq(orgBilling.orgId, orgId));
  
  return c.json({
    success: true,
    userId: targetUserId,
    seatRemoved: true,
  });
});

export default app;
