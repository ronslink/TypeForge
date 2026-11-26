import { describe, expect, it, vi } from 'vitest';
import {
  isCanonicalAuthenticatedApiTarget,
  isReviewedAuthenticatedApiTarget,
} from './authenticated-api-target';
import { createAuthenticatedFetch } from './authenticated-fetch';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CLASS_ID = '22222222-2222-4222-8222-222222222222';
const INVITATION_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';

function organisationPath(suffix = ''): string {
  return `/api/v1/organisations/${ORG_ID}${suffix}`;
}

function invitationAcceptPath(token: string = INVITATION_ID): string {
  return `/api/v1/organisations/invitations/${token}/accept`;
}

function okJson(body: unknown = { ok: true }): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Every authenticated RPC path the web app calls today, taken from the
 * `api.api.v1...` chains in `src/routes`. The RPC client turns `[':param']`
 * segments into path segments and `param` values into the URL, so each entry
 * below is the exact string it hands to the shared authenticated fetch.
 * Query strings are appended by the RPC client and covered separately.
 */
const APP_AUTHENTICATED_PATHS = [
  ['GET /api/v1/organisations', '/api/v1/organisations'],
  ['POST /api/v1/organisations', '/api/v1/organisations'],
  ['GET /api/v1/organisations/:id', organisationPath()],
  ['GET /api/v1/organisations/:id/dashboard', organisationPath('/dashboard')],
  ['GET /api/v1/organisations/:id/members', organisationPath('/members')],
  [
    'GET /api/v1/organisations/:id/members/:userId/performance',
    organisationPath(`/members/${USER_ID}/performance`),
  ],
  ['GET /api/v1/organisations/:id/seats', organisationPath('/seats')],
  ['DELETE /api/v1/organisations/:id/seats/:userId', organisationPath(`/seats/${USER_ID}`)],
  ['POST /api/v1/organisations/:id/invite', organisationPath('/invite')],
  ['GET /api/v1/organisations/:id/classes', organisationPath('/classes')],
  ['POST /api/v1/organisations/:id/classes', organisationPath('/classes')],
  ['DELETE /api/v1/organisations/:id/classes/:classId', organisationPath(`/classes/${CLASS_ID}`)],
  ['GET /api/v1/organisations/:id/invitations', organisationPath('/invitations')],
  [
    'DELETE /api/v1/organisations/:id/invitations/:invitationId',
    organisationPath(`/invitations/${INVITATION_ID}`),
  ],
  ['PUT /api/v1/organisations/:id/settings', organisationPath('/settings')],
  ['POST /api/v1/organisations/:id/billing/seats', organisationPath('/billing/seats')],
  [
    'POST /api/v1/organisations/:id/billing/seats/upgrade',
    organisationPath('/billing/seats/upgrade'),
  ],
  ['POST /api/v1/organisations/invitations/:token/accept', invitationAcceptPath()],
  ['GET /api/v1/progress', '/api/v1/progress'],
  ['GET /api/v1/progress/stats', '/api/v1/progress/stats'],
  ['GET /api/v1/progress/lessons', '/api/v1/progress/lessons'],
  ['POST /api/v1/lessons/adaptive', '/api/v1/lessons/adaptive'],
  ['POST /api/v1/sessions', '/api/v1/sessions'],
  ['GET /api/v1/billing/subscription', '/api/v1/billing/subscription'],
  ['GET /api/v1/billing/invoices', '/api/v1/billing/invoices'],
  ['POST /api/v1/billing/checkout', '/api/v1/billing/checkout'],
  ['POST /api/v1/billing/portal', '/api/v1/billing/portal'],
] as const;

const REFUSED_AUTHENTICATED_PATHS = [
  ['a non-api page', '/account/settings'],
  ['an unreviewed api path', '/api/v1/admin'],
  ['a path traversal attempt', '/api/v1/progress/../../admin'],
  ['a traversal through a class collection', `${organisationPath('/classes')}/../../admin`],
  ['a malformed organisation identifier', '/api/v1/organisations/not-a-uuid'],
  [
    'an uppercase organisation identifier',
    '/api/v1/organisations/AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA/classes',
  ],
  ['a classes segment without a path boundary', `${organisationPath('/classes')}XYZ`],
  [
    'an extra segment after a class identifier',
    `${organisationPath(`/classes/${CLASS_ID}`)}/extra`,
  ],
  ['a non-uuid class identifier', `${organisationPath('/classes')}/not-a-uuid`],
  ['a trailing slash after the classes collection', `${organisationPath('/classes')}/`],
  [
    'an extra segment after an invitation identifier',
    `${organisationPath(`/invitations/${INVITATION_ID}`)}/extra`,
  ],
  ['an extra segment after settings', organisationPath('/settings/extra')],
  ['a non-uuid invitation token', invitationAcceptPath('not-a-uuid')],
  [
    'an invitation accept route without accept',
    `/api/v1/organisations/invitations/${INVITATION_ID}`,
  ],
  ['an extra segment after invitation accept', `${invitationAcceptPath()}/extra`],
  ['an unregistered downgrade route', organisationPath('/billing/seats/downgrade')],
  ['an unregistered seat assignment route', organisationPath('/seats/assign')],
  ['an extra segment after dashboard', organisationPath('/dashboard/extra')],
  ['an extra segment after members', organisationPath('/members/extra')],
  ['an absolute cross-origin URL', `https://evil.example${organisationPath('/classes')}`],
  ['a protocol-relative URL', `//evil.example${organisationPath('/classes')}`],
  ['a backslash segment', `/api/v1/organisations/${ORG_ID}\\classes`],
  ['a control character', `${organisationPath('/classes')}\n`],
  ['a line separator character', `${organisationPath('/classes')}\u2028`],
] as const;

describe('reviewed authenticated API targets', () => {
  it.each(APP_AUTHENTICATED_PATHS)('accepts %s', (_label, target) => {
    expect(isReviewedAuthenticatedApiTarget(target)).toBe(true);
    expect(isCanonicalAuthenticatedApiTarget(target)).toBe(true);
  });

  it.each([
    ['classes collection', organisationPath('/classes')],
    ['class resource', organisationPath(`/classes/${CLASS_ID}`)],
    ['invitations collection', organisationPath('/invitations')],
    ['invitation resource', organisationPath(`/invitations/${INVITATION_ID}`)],
    ['policy settings', organisationPath('/settings')],
    ['invitation accept', invitationAcceptPath()],
  ] as const)(
    'accepts the newly reviewed %s with a client-appended query string',
    (_label, target) => {
      expect(isReviewedAuthenticatedApiTarget(`${target}?limit=50`)).toBe(true);
      expect(isCanonicalAuthenticatedApiTarget(`${target}?limit=50`)).toBe(false);
    }
  );

  it.each(REFUSED_AUTHENTICATED_PATHS)('refuses %s', (_label, target) => {
    expect(isReviewedAuthenticatedApiTarget(target)).toBe(false);
    expect(isCanonicalAuthenticatedApiTarget(target)).toBe(false);
  });
});

describe('shared authenticated fetch with the extended allowlist', () => {
  it.each([
    ['classes collection', organisationPath('/classes')],
    ['class resource', organisationPath(`/classes/${CLASS_ID}`)],
    ['invitations collection', organisationPath('/invitations')],
    ['invitation resource', organisationPath(`/invitations/${INVITATION_ID}`)],
    ['policy settings', organisationPath('/settings')],
    ['invitation accept', invitationAcceptPath()],
  ] as const)('dispatches the previously refused %s target', async (_label, target) => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => okJson());
    const authFetch = createAuthenticatedFetch({
      getToken: async () => 'token-123',
      fetch: fetchImpl as unknown as typeof globalThis.fetch,
    });

    const response = await authFetch(target, { method: 'POST' });

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(new Headers(init!.headers).get('Authorization')).toBe('Bearer token-123');
  });

  it('still refuses a non-allowlisted organisation path without dispatching', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => okJson());
    const authFetch = createAuthenticatedFetch({
      getToken: async () => 'token-123',
      fetch: fetchImpl as unknown as typeof globalThis.fetch,
    });

    const response = await authFetch(`${organisationPath(`/classes/${CLASS_ID}`)}/extra`);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(response.status).toBe(403);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(response.json()).resolves.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});
