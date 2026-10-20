import { withClerkHandler } from 'svelte-clerk/server';
import { sequence } from '@sveltejs/kit/hooks';
import type { Handle } from '@sveltejs/kit';
import * as Sentry from '@sentry/sveltekit';
import { env as publicEnv } from '$env/dynamic/public';
import { env as privateEnv } from '$env/dynamic/private';
import {
  isRtlUiLocale,
  isUiLocale,
  type UiLocale,
} from '$lib/i18n/locales';

// Initialised at module scope, before `sentryHandle()` can run.
//
// This deliberately does not use `instrumentation.server.ts`: that file is
// gated behind `kit.experimental.instrumentation.server` and requires adapter
// support, whereas module-scope init here works on every adapter and still
// happens before the first request is handled.
Sentry.init({
  dsn: privateEnv.SENTRY_DSN,
  // With no DSN the SDK stays inert, so local development and CI need no
  // configuration and nothing is sent anywhere by accident.
  enabled: Boolean(privateEnv.SENTRY_DSN),
  environment:
    privateEnv.SENTRY_ENVIRONMENT ?? privateEnv.VERCEL_ENV ?? privateEnv.NODE_ENV ?? 'development',
  ...(privateEnv.SENTRY_RELEASE ?? privateEnv.VERCEL_GIT_COMMIT_SHA
    ? { release: privateEnv.SENTRY_RELEASE ?? privateEnv.VERCEL_GIT_COMMIT_SHA }
    : {}),
  // This product holds K-12 learner data and typing payloads. Sentry's defaults
  // collect cookies, headers, HTTP bodies, bound database parameters and local
  // variables; all of that is denied here. Stack traces, error messages and the
  // SDK's structural metadata are still captured, which is what makes an event
  // actionable.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    stackFrameVariables: false,
    genAI: { inputs: false, outputs: false },
  },
});

/** Parse Accept-Language header and return the best matching supported locale */
function detectLocale(acceptLanguage: string | null): UiLocale {
  if (!acceptLanguage) return 'en';
  for (const part of acceptLanguage.split(',')) {
    const code = part.trim().split(';')[0]!.split('-')[0]!.toLowerCase();
    if (isUiLocale(code)) return code;
  }
  return 'en';
}

const clerkHandler: Handle = async ({ event, resolve }) => {
  return clerkForApp({ event, resolve });
};

function requireEnv(name: string, value: string | undefined): string {
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function assertProductionClerkKeys(publishableKey: string, secretKey: string) {
  const isProduction = privateEnv.VERCEL_ENV === 'production' || privateEnv.NODE_ENV === 'production';

  if (!isProduction) return;

  if (publishableKey.startsWith('pk_test_') || secretKey.startsWith('sk_test_')) {
    throw new Error('Production is configured with Clerk test keys. Update Vercel to use live Clerk keys.');
  }
}

const clerkForApp: Handle = async ({ event, resolve }) => {
  const publishableKey = requireEnv('PUBLIC_CLERK_PUBLISHABLE_KEY', publicEnv.PUBLIC_CLERK_PUBLISHABLE_KEY);
  const secretKey = requireEnv('CLERK_SECRET_KEY', privateEnv.CLERK_SECRET_KEY);
  assertProductionClerkKeys(publishableKey, secretKey);

  return withClerkHandler({
    publishableKey,
    secretKey,
    signInUrl: '/sign-in',
    signUpUrl: '/sign-up',
  })({ event, resolve });
};

const authGuard: Handle = async ({ event, resolve }) => {
  const { userId } = event.locals.auth ?? { /* ignore */ };
  const currentPath = event.url.pathname;

  if (event.route.id === null) {
    return resolve(event);
  }

  const publicRoutes = [
    '/',
    '/onboarding',
    '/invite',
    '/games/cascade',
    '/api',
    '/pricing',
    '/contact',
    '/languages',
    '/typing-guide',
    '/privacy-policy',
    '/terms-of-service',
    '/sitemap.xml',
    '/robots.txt'
  ];
  const softAuthPages = ['/learn', '/progress', '/practice', '/sign-in', '/sign-up'];

  const isPublic = publicRoutes.some((r) => currentPath === r || currentPath.startsWith(r + '/'));
  const isSoft = softAuthPages.some((r) => currentPath.startsWith(r));

  if (!userId && !isPublic && !isSoft && currentPath !== '/') {
    return new Response(null, {
      status: 302,
      headers: { location: `/sign-in?redirect_url=${encodeURIComponent(currentPath)}` }
    });
  }

  // Detect locale from Accept-Language for SSR
  const detectedLocale = detectLocale(event.request.headers.get('Accept-Language'));
  event.locals.detectedLocale = detectedLocale;

  const isRtl = isRtlUiLocale(detectedLocale);
  const htmlAttributes = `lang="${detectedLocale}"${isRtl ? ' dir="rtl"' : ''}`;

  return resolve(event, {
    transformPageChunk: ({ html }) => html.replace('%sveltekit.htmlAttributes%', htmlAttributes),
  });
};

// `sentryHandle()` runs first so that tracing wraps the whole request, including
// the Clerk handler and the auth guard. Sentry is initialised at module scope
// above, which is what this requires.
export const handle = sequence(Sentry.sentryHandle(), clerkHandler, authGuard);

// Reports errors thrown in `handle`, `load` and server routes. The API's own
// failures are reported separately from `routes/api/[...paths]/+server.ts`,
// because the Hono error handler converts them into responses.
export const handleError = Sentry.handleErrorWithSentry();
