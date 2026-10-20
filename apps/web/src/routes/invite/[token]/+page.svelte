<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { get } from 'svelte/store';
  import { useClerkContext, SignIn } from 'svelte-clerk';
  import { createApiClient } from '@typeforge/api/client';
  import { createAuthenticatedFetch } from '$lib/api/authenticated-fetch';
  import {
    failureFromStatus,
    formatLocalizedFailureMessage,
    readThrownApiFailure,
  } from '$lib/api/failure';
  import TopNavBar from '$lib/components/TopNavBar.svelte';
  import Footer from '$lib/components/Footer.svelte';
  import { t } from '$lib/stores/locale';

  const ctx = useClerkContext();

  const authFetch = createAuthenticatedFetch({
    getToken: async () => (await ctx?.session?.getToken()) ?? null,
  });
  let isSignedIn = $derived(!!ctx?.user);
  let token = $derived(page.params.token ?? '');

  let loading = $state(true);
  let accepting = $state(false);
  let errorMsg = $state<string | null>(null);
  let invitation = $state<{
    id: string;
    orgId: string;
    orgName: string;
    classId: string | null;
    className: string | null;
    email: string;
    role: string;
    expiresAt: string;
    acceptedAt: string | null;
    status: 'pending' | 'accepted' | 'expired';
  } | null>(null);

  onMount(async () => {
    await loadInvitation();
  });

  async function loadInvitation() {
    if (!token) {
      loading = false;
      errorMsg = 'Invalid invitation link.';
      return;
    }

    loading = true;
    errorMsg = null;
    try {
      const publicApi = createApiClient('/');
      const res = await publicApi.api.v1.organisations.invitations[':token'].$get({
        param: { token },
      });

      if (!res.ok) {
        errorMsg = formatLocalizedFailureMessage(failureFromStatus(res.status), get(t));
        return;
      }

      const data = await res.json();
      invitation = data.invitation;
    } catch (e) {
      errorMsg = formatLocalizedFailureMessage(readThrownApiFailure(e), get(t));
    } finally {
      loading = false;
    }
  }

  async function handleAccept() {
    if (!token || !isSignedIn) return;
    accepting = true;
    errorMsg = null;

    try {
      const api = createApiClient('/', authFetch);
      const res = await api.api.v1.organisations.invitations[':token'].accept.$post({
        param: { token },
      });

      if (!res.ok) {
        errorMsg = formatLocalizedFailureMessage(failureFromStatus(res.status), get(t));
        return;
      }

      const result = await res.json();
      if (result.role === 'admin' || result.role === 'teacher') {
        await goto('/org');
      } else {
        await goto('/learn');
      }
    } catch (e) {
      errorMsg = formatLocalizedFailureMessage(readThrownApiFailure(e), get(t));
    } finally {
      accepting = false;
    }
  }
</script>

<svelte:head>
  <title>Accept Invitation — TypingScholar</title>
</svelte:head>

<div class="min-h-screen bg-background text-on-background grid-texture flex flex-col">
  <TopNavBar />
  <main class="pt-20 flex-1 flex items-center justify-center px-6 py-12">
    <div class="w-full max-w-xl">
      {#if loading}
        <div class="bg-surface-container-low border border-outline-variant/20 p-10 text-center">
          <p class="font-label text-sm uppercase tracking-widest text-on-surface-variant animate-pulse">
            Loading invitation…
          </p>
        </div>
      {:else if !invitation}
        <div class="bg-surface-container-low border border-error/30 p-8 text-center space-y-4">
          <h1 class="font-headline text-2xl text-on-surface">Invitation Unavailable</h1>
          <p class="font-body text-sm text-error">{errorMsg ?? 'This invitation link could not be found.'}</p>
          <a
            href="/"
            class="notched-button inline-block bg-surface-container-high text-on-surface px-6 py-3 font-label text-sm font-bold"
          >
            Return Home
          </a>
        </div>
      {:else if invitation.status === 'expired'}
        <div class="bg-surface-container-low border border-error/30 p-8 text-center space-y-4">
          <h1 class="font-headline text-2xl text-on-surface">Invitation Expired</h1>
          <p class="font-body text-sm text-on-surface-variant">
            Your invitation to join <strong>{invitation.orgName}</strong> has expired. Please ask your teacher or administrator to send a new invite.
          </p>
          <a
            href="/"
            class="notched-button inline-block bg-surface-container-high text-on-surface px-6 py-3 font-label text-sm font-bold"
          >
            Return Home
          </a>
        </div>
      {:else}
        <div class="bg-surface-container-low border border-outline-variant/20 p-8 space-y-6">
          <div class="text-center">
            <span class="font-label text-xs uppercase tracking-widest text-primary">
              Institution Invitation
            </span>
            <h1 class="font-headline text-3xl text-on-surface mt-2">
              Join {invitation.orgName}
            </h1>
            <p class="font-body text-sm text-on-surface-variant mt-2">
              Invited as <strong class="text-on-surface capitalize">{invitation.role}</strong>
              {#if invitation.className}
                in class <strong class="text-primary">{invitation.className}</strong>
              {/if}
            </p>
          </div>

          <div class="bg-surface-container border border-outline-variant/20 p-4 space-y-2 text-sm font-body">
            <div class="flex justify-between">
              <span class="text-on-surface-variant">Organisation</span>
              <span class="font-bold text-on-surface">{invitation.orgName}</span>
            </div>
            {#if invitation.className}
              <div class="flex justify-between">
                <span class="text-on-surface-variant">Class</span>
                <span class="font-bold text-primary">{invitation.className}</span>
              </div>
            {/if}
            <div class="flex justify-between">
              <span class="text-on-surface-variant">Invited Email</span>
              <span class="text-on-surface">{invitation.email}</span>
            </div>
          </div>

          {#if errorMsg}
            <div class="bg-error/10 border border-error/30 p-4 text-sm text-error font-body">
              {errorMsg}
            </div>
          {/if}

          {#if !isSignedIn}
            <div class="pt-2">
              <p class="font-label text-xs uppercase tracking-widest text-on-surface-variant text-center mb-4">
                Sign in or create an account to accept your seat
              </p>
              <div class="flex justify-center">
                <SignIn
                  routing="hash"
                  appearance={{
                    elements: {
                      rootBox: 'w-full',
                      card: 'bg-transparent shadow-none border-none',
                    },
                  }}
                />
              </div>
            </div>
          {:else}
            <div class="pt-2 flex flex-col items-center gap-3">
              <button
                type="button"
                onclick={handleAccept}
                disabled={accepting}
                class="notched-button w-full bg-primary text-on-primary px-8 py-3.5 font-label font-bold text-sm hover:bg-primary-fixed-dim transition-colors disabled:opacity-50 disabled:cursor-wait"
              >
                {accepting ? 'Joining organisation…' : `Accept Invitation & Join ${invitation.orgName}`}
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </main>
  <Footer />
</div>
