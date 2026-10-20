<script lang="ts">
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { t } from '$lib/stores/locale';
  import { useClerkContext } from 'svelte-clerk';
  import { createApiClient } from '@typeforge/api/client';
  import { createAuthenticatedFetch } from '$lib/api/authenticated-fetch';
  import { formatLocalizedFailureMessage, readThrownApiFailure } from '$lib/api/failure';
  import { InviteStudentModal } from '@typeforge/ui';

  const ctx = useClerkContext();

  const authFetch = createAuthenticatedFetch({
    getToken: async () => (await ctx?.session?.getToken()) ?? null,
  });
  let isSignedIn = $derived(!!ctx?.user);
  
  let organizationData = $state<any>(null);
  let dashboardStats = $state<any>(null);
  let membersList = $state<any[]>([]);
  let seatData = $state<any>(null);
  let classesList = $state<Array<{ id: string; name: string; description?: string | null; languageCode?: string | null; layoutId?: string | null }>>([]);
  let pendingInvitations = $state<Array<{ id: string; email: string; classId?: string; className?: string; invitedAt: Date; expiresAt: Date }>>([]);
  let newClassName = $state('');
  let newClassDescription = $state('');
  let isCreatingClass = $state(false);
  let policyPlacementEnabled = $state(true);
  let policyPlacementCooldownHours = $state(0);
  let policyEnforceLanguage = $state('');
  let policyEnforceLayout = $state('');
  let isSavingPolicies = $state(false);
  let policySaveSuccess = $state(false);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let showInviteModal = $state(false);
  let orgId = $state<string | null>(null);
  let api = $state<any>(null);
  let removingUserId = $state<string | null>(null);
  let additionalSeats = $state(5);
  let isBuyingSeats = $state(false);
  let seatPurchaseError = $state<string | null>(null);
  let needsInstitutionSetup = $state(false);
  let setupSchoolName = $state('');
  let setupCountryCode = $state('');
  let setupWebsite = $state('');
  let setupSeatCount = $state(5);
  let setupPlanDays = $state(90);
  let setupError = $state<string | null>(null);
  let isSettingUpInstitution = $state(false);

  onMount(async () => {
    if (!isSignedIn) { loading = false; return; }
    try {
      api = createApiClient('/', authFetch);
      await loadData();
    } catch (e) {
      error = $t('org_load_failed');
      console.error(e);
    } finally {
      loading = false;
    }
  });

  async function loadData() {
    const orgsRes = await api.api.v1.organisations.$get();
    if (!orgsRes.ok) throw new Error($t('org_load_failed'));
    const { organisations } = await orgsRes.json();
    if (!organisations || organisations.length === 0) {
      needsInstitutionSetup = true;
      return;
    }

    needsInstitutionSetup = false;
    orgId = organisations[0].org.id;
    organizationData = organisations[0].org;

    // Fetch dashboard stats, members, seats, classes, invitations, and org details in parallel
    const [dashboardRes, membersRes, seatsRes, classesRes, invitesRes, orgDetailRes] = await Promise.all([
      api.api.v1.organisations[":id"].dashboard.$get({ param: { id: orgId } }),
      api.api.v1.organisations[":id"].members.$get({ param: { id: orgId } }),
      api.api.v1.organisations[":id"].seats.$get({ param: { id: orgId } }),
      api.api.v1.organisations[":id"].classes.$get({ param: { id: orgId } }),
      api.api.v1.organisations[":id"].invitations.$get({ param: { id: orgId } }),
      api.api.v1.organisations[":id"].$get({ param: { id: orgId } }),
    ]);

    if (dashboardRes.ok) {
      const { stats } = await dashboardRes.json();
      dashboardStats = stats;
    }
    if (membersRes.ok) {
      const payload = await membersRes.json();
      membersList = payload.members.map((m: any) => ({
        ...m,
        lastActive: m.lastActive ? new Date(m.lastActive) : null,
        // Classify status for ClassRoster component
        status: !m.lastActive ? 'inactive' : (m.accuracy < 70 ? 'struggling' : 'active'),
      }));
    }
    if (seatsRes.ok) {
      const payload = await seatsRes.json();
      seatData = payload.seats;
    }
    if (classesRes?.ok) {
      const payload = await classesRes.json();
      classesList = payload.classes ?? [];
    }
    if (invitesRes?.ok) {
      const payload = await invitesRes.json();
      pendingInvitations = (payload.invitations ?? []).map((inv: any) => ({
        id: inv.id,
        email: inv.email,
        classId: inv.classId ?? undefined,
        className: inv.className ?? undefined,
        invitedAt: new Date(inv.invitedAt),
        expiresAt: new Date(inv.expiresAt),
      }));
    }
    if (orgDetailRes?.ok) {
      const payload = await orgDetailRes.json();
      const s = payload.organisation?.settings;
      if (s) {
        policyPlacementEnabled = s.placementTestsEnabled ?? true;
        policyPlacementCooldownHours = s.placementTestCooldownHours ?? 0;
        policyEnforceLanguage = s.enforceLanguage ?? '';
        policyEnforceLayout = s.enforceLayout ?? '';
      }
    }
  }

  async function handleInviteStudent(email: string, classId?: string) {
    if (!orgId || !api) return;
    const res = await api.api.v1.organisations[":id"].invite.$post({
      param: { id: orgId },
      json: { email, classId, role: 'student' }
    });
    if (!res.ok) {
      const body = await res.json() as any;
      throw new Error(body?.error || $t('org_invite_failed'));
    }
    await loadData();
  }

  async function handleCancelInvite(invitationId: string) {
    if (!orgId || !api) return;
    const res = await api.api.v1.organisations[":id"].invitations[":invitationId"].$delete({
      param: { id: orgId, invitationId }
    });
    if (res.ok) {
      await loadData();
    }
  }

  async function handleCreateClass() {
    if (!orgId || !api || !newClassName.trim()) return;
    isCreatingClass = true;
    try {
      const res = await api.api.v1.organisations[":id"].classes.$post({
        param: { id: orgId },
        json: {
          name: newClassName.trim(),
          description: newClassDescription.trim() || null,
        }
      });
      if (res.ok) {
        newClassName = '';
        newClassDescription = '';
        await loadData();
      }
    } finally {
      isCreatingClass = false;
    }
  }

  async function handleDeleteClass(classId: string) {
    if (!orgId || !api) return;
    const res = await api.api.v1.organisations[":id"].classes[":classId"].$delete({
      param: { id: orgId, classId }
    });
    if (res.ok) {
      await loadData();
    }
  }

  async function handleSavePolicies() {
    if (!orgId || !api) return;
    isSavingPolicies = true;
    policySaveSuccess = false;
    try {
      const res = await api.api.v1.organisations[":id"].settings.$put({
        param: { id: orgId },
        json: {
          placementTestsEnabled: policyPlacementEnabled,
          placementTestCooldownHours: Number(policyPlacementCooldownHours) || 0,
          enforceLanguage: policyEnforceLanguage.trim() || null,
          enforceLayout: policyEnforceLayout.trim() || null,
        }
      });
      if (res.ok) {
        policySaveSuccess = true;
        setTimeout(() => { policySaveSuccess = false; }, 3000);
      }
    } finally {
      isSavingPolicies = false;
    }
  }

  async function handleRemoveStudent(userId: string) {
    if (!orgId || !api) return;
    removingUserId = userId;
    try {
      const res = await api.api.v1.organisations[":id"].seats[":userId"].$delete({
        param: { id: orgId, userId }
      });
      if (res.ok) {
        await loadData();
      }
    } finally {
      removingUserId = null;
    }
  }

  // Derived analytics
  let studentMembers = $derived(membersList.filter(m => m.role === 'student'));

  let studentsByStatus = $derived({
    active: studentMembers.filter(m => m.status === 'active').length,
    struggling: studentMembers.filter(m => m.status === 'struggling').length,
    inactive: studentMembers.filter(m => m.status === 'inactive').length,
  });

  let seatUsagePct = $derived(
    seatData?.purchased > 0 ? Math.round((seatData.activeMembers / seatData.purchased) * 100) : 0
  );

  let availableSeats = $derived(seatData ? Math.max(0, seatData.available ?? seatData.purchased - seatData.activeMembers) : 0);
  let monthlySeatCost = $derived(seatData ? additionalSeats * seatData.pricePerSeat : 0);
  let setupPricePerSeat = $derived(setupPlanDays === 90 ? 6 : 8);
  let setupMonthlyCost = $derived(setupSeatCount * setupPricePerSeat);

  let topPerformers = $derived(
    [...studentMembers].sort((a, b) => b.wpm - a.wpm).slice(0, 3)
  );

  let atRiskStudents = $derived(
    studentMembers.filter(m => m.status === 'struggling')
  );

  async function handleBuySeats() {
    if (!orgId || !api || additionalSeats < 1) return;
    isBuyingSeats = true;
    seatPurchaseError = null;
    try {
      const endpoint = seatData?.hasActiveSubscription
        ? api.api.v1.organisations[":id"].billing.seats.upgrade
        : api.api.v1.organisations[":id"].billing.seats;
      const res = seatData?.hasActiveSubscription
        ? await endpoint.$post({
            param: { id: orgId },
            json: { additionalSeats }
          })
        : await endpoint.$post({
            param: { id: orgId },
            json: {
              seatCount: (seatData?.purchased ?? 0) + additionalSeats,
              cooldownDays: seatData?.seatCooldownDays === 90 ? 90 : 180,
              successUrl: `${window.location.origin}/org/success?orgId=${orgId}&session_id={CHECKOUT_SESSION_ID}`,
              cancelUrl: `${window.location.origin}/org`
            }
          });

      const body = await res.json();
      if (!res.ok) {
        throw new Error(body?.error || $t('org_update_seats_failed'));
      }
      if (body?.checkoutUrl) {
        window.location.href = body.checkoutUrl;
        return;
      }
      await loadData();
    } catch (e) {
      seatPurchaseError = formatLocalizedFailureMessage(readThrownApiFailure(e), get(t));
    } finally {
      isBuyingSeats = false;
    }
  }

  async function handleInstitutionSetup() {
    if (!api) return;
    if (!setupSchoolName.trim()) {
      setupError = $t('school_name_required');
      return;
    }
    if (setupSeatCount < 5) {
      setupError = $t('school_min_seats');
      return;
    }

    isSettingUpInstitution = true;
    setupError = null;

    try {
      const orgRes = await api.api.v1.organisations.$post({
        json: {
          name: setupSchoolName.trim(),
          slug: setupSchoolName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
          orgType: 'school',
          countryCode: setupCountryCode.trim().slice(0, 2).toUpperCase() || undefined,
          website: setupWebsite || undefined,
        }
      });

      if (!orgRes.ok) {
        const body = await orgRes.json() as any;
        throw new Error(body?.error || $t('org_create_failed'));
      }

      const { organisation } = await orgRes.json() as any;
      const newOrgId = organisation.id;

      const billingRes = await api.api.v1.organisations[':id'].billing.seats.$post({
        param: { id: newOrgId },
        json: {
          seatCount: setupSeatCount,
          cooldownDays: setupPlanDays,
          successUrl: `${window.location.origin}/org/success?orgId=${newOrgId}&session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: `${window.location.origin}/org`,
        }
      });

      if (!billingRes.ok) {
        const body = await billingRes.json() as any;
        throw new Error(body?.error || $t('org_update_seats_failed'));
      }

      const { checkoutUrl } = await billingRes.json() as any;
      if (checkoutUrl) {
        window.location.href = checkoutUrl;
        return;
      }

      await loadData();
    } catch (e) {
      setupError = formatLocalizedFailureMessage(readThrownApiFailure(e), get(t));
    } finally {
      isSettingUpInstitution = false;
    }
  }
</script>

<svelte:head>
  <title>Teacher Dashboard — TypeForge</title>
</svelte:head>

{#if loading}
  <div class="h-64 flex items-center justify-center">
    <div class="text-on-surface-variant font-label animate-pulse text-sm uppercase tracking-widest">{$t('org_loading')}</div>
  </div>
{:else if error}
  <div class="text-error bg-error-container/20 p-4 border border-error-container rounded">{error}</div>
{:else if needsInstitutionSetup}
  <div class="dashboard-root px-6 py-8 max-w-screen-lg mx-auto space-y-6">
    <div class="bg-surface-container-low border border-outline-variant/20 p-6 md:p-8">
      <div class="flex flex-col md:flex-row md:items-start md:justify-between gap-6">
        <div class="max-w-xl">
          <p class="font-label text-xs uppercase tracking-widest text-primary mb-2">{$t('org_setup_detected')}</p>
          <h1 class="font-headline text-3xl text-on-surface mb-3">{$t('org_setup_title')}</h1>
          <p class="font-body text-sm text-on-surface-variant">{$t('org_setup_desc')}</p>
        </div>
        <div class="bg-primary/10 border border-primary/25 px-4 py-3 text-sm font-label text-primary">
          {$t('org_setup_dashboard_badge')}
        </div>
      </div>

      <div class="grid gap-6 lg:grid-cols-[1fr_320px] mt-8">
        <div class="space-y-5">
          <div>
            <label for="setup-school-name" class="block font-label text-xs uppercase tracking-widest text-on-surface-variant mb-2">{$t('school_name_label')} *</label>
            <input
              id="setup-school-name"
              type="text"
              bind:value={setupSchoolName}
              placeholder="e.g. Lincoln High School"
              class="w-full bg-surface-container px-4 py-3 text-sm font-body text-on-surface border border-outline-variant/30 focus:border-primary focus:outline-none transition-colors"
            />
          </div>
          <div class="grid gap-4 sm:grid-cols-2">
            <div>
              <label for="setup-country" class="block font-label text-xs uppercase tracking-widest text-on-surface-variant mb-2">{$t('school_country_label')}</label>
              <input
                id="setup-country"
                type="text"
                bind:value={setupCountryCode}
                placeholder="e.g. US, GB, DE"
                class="w-full bg-surface-container px-4 py-3 text-sm font-body text-on-surface border border-outline-variant/30 focus:border-primary focus:outline-none transition-colors"
              />
            </div>
            <div>
              <label for="setup-website" class="block font-label text-xs uppercase tracking-widest text-on-surface-variant mb-2">{$t('school_website_label')}</label>
              <input
                id="setup-website"
                type="url"
                bind:value={setupWebsite}
                placeholder="https://school.edu"
                class="w-full bg-surface-container px-4 py-3 text-sm font-body text-on-surface border border-outline-variant/30 focus:border-primary focus:outline-none transition-colors"
              />
            </div>
          </div>

          <div>
            <label for="setup-seat-count" class="block font-label text-xs uppercase tracking-widest text-on-surface-variant mb-3">{$t('school_seat_count_label')}</label>
            <div class="flex items-center gap-4">
              <button
                onclick={() => { if (setupSeatCount > 5) setupSeatCount--; }}
                disabled={setupSeatCount <= 5}
                class="w-10 h-10 bg-surface-container-high text-on-surface font-bold text-lg flex items-center justify-center hover:bg-surface-container transition-colors disabled:opacity-30"
                aria-label={$t('org_decrease_seats')}
              >-</button>
              <input
                id="setup-seat-count"
                type="number"
                min="5"
                max="500"
                bind:value={setupSeatCount}
                class="w-24 text-center bg-surface-container px-4 py-3 text-2xl font-headline text-primary border border-outline-variant/30 focus:border-primary focus:outline-none"
              />
              <button
                onclick={() => setupSeatCount++}
                class="w-10 h-10 bg-surface-container-high text-on-surface font-bold text-lg flex items-center justify-center hover:bg-surface-container transition-colors"
                aria-label={$t('org_increase_seats')}
              >+</button>
            </div>
          </div>

          <div>
            <span class="block font-label text-xs uppercase tracking-widest text-on-surface-variant mb-3">{$t('org_setup_plan')}</span>
            <div class="grid gap-3 sm:grid-cols-2">
              <button
                type="button"
                class="plan-option {setupPlanDays === 90 ? 'active' : ''}"
                onclick={() => setupPlanDays = 90}
              >
                <span class="font-label text-sm text-on-surface">{$t('school_plan_flexible')}</span>
                <span class="font-body text-xs text-on-surface-variant">$6/seat/mo · 90 days</span>
              </button>
              <button
                type="button"
                class="plan-option {setupPlanDays === 180 ? 'active' : ''}"
                onclick={() => setupPlanDays = 180}
              >
                <span class="font-label text-sm text-on-surface">{$t('school_plan_semester')}</span>
                <span class="font-body text-xs text-on-surface-variant">$8/seat/mo · 180 days</span>
              </button>
            </div>
          </div>
        </div>

        <aside class="bg-surface-container border border-outline-variant/20 p-5 h-fit space-y-4">
          <div class="flex items-center justify-between font-body text-sm text-on-surface-variant">
            <span>{$t('school_summary_seats', { count: setupSeatCount })}</span>
            <span class="font-bold text-on-surface">${setupMonthlyCost}/mo</span>
          </div>
          <div class="flex items-center justify-between font-body text-sm text-on-surface-variant">
            <span>{$t('org_setup_cycle')}</span>
            <span>{setupPlanDays === 90 ? $t('school_plan_flexible') : $t('school_plan_semester')}</span>
          </div>
          <div class="border-t border-outline-variant/20 pt-4 space-y-2 text-sm font-body text-on-surface-variant">
            <p>{$t('school_summary_dashboard')}</p>
            <p>{$t('school_summary_roster')}</p>
            <p>{$t('school_summary_compliance')}</p>
          </div>
          {#if setupError}
            <p class="text-error text-sm font-body">{setupError}</p>
          {/if}
          <button
            onclick={handleInstitutionSetup}
            disabled={isSettingUpInstitution}
            class="notched-button w-full bg-primary text-on-primary font-label font-bold text-sm px-6 py-3 hover:bg-primary-fixed-dim transition-colors disabled:opacity-50 disabled:cursor-wait"
          >
            {isSettingUpInstitution ? $t('school_processing') : $t('org_setup_continue_payment')}
          </button>
        </aside>
      </div>
    </div>
  </div>
{:else}
  <div class="dashboard-root px-6 py-8 max-w-screen-xl mx-auto space-y-8">

    <!-- ── Header ─────────────────────────────────────────── -->
    <div class="flex items-start justify-between gap-4 flex-wrap">
      <div>
        <h1 class="font-headline text-3xl text-on-surface">{organizationData.name}</h1>
        <p class="font-label text-xs uppercase tracking-widest text-on-surface-variant mt-1">{$t('org_teacher_dashboard')}</p>
      </div>
      <button
        id="invite-student-btn"
        onclick={() => showInviteModal = true}
        class="notched-button bg-primary text-on-primary font-label font-bold text-sm px-6 py-3 flex items-center gap-2 hover:amber-glow transition-all duration-300"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/>
          <line x1="19" x2="19" y1="8" y2="14"/><line x1="22" x2="16" y1="11" y2="11"/>
        </svg>
        {$t('org_invite_student')}
      </button>
    </div>

    <!-- ── Seat Quota Bar ──────────────────────────────────── -->
    {#if seatData}
      <div class="seat-bar bg-surface-container-low border border-outline-variant/20 p-5">
        <div class="flex items-center justify-between mb-3">
          <div class="flex items-center gap-3">
            <span class="font-label text-sm uppercase tracking-widest text-on-surface-variant">{$t('org_seat_quota')}</span>
            <span class="font-mono text-sm font-bold {seatData.activeMembers >= seatData.purchased ? 'text-error' : 'text-primary'}">
              {$t('org_seats_used', { used: seatData.activeMembers, total: seatData.purchased })}
            </span>
          </div>
          <div class="flex items-center gap-2 text-xs text-on-surface-variant">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>
            {$t('org_lock_per_seat', { days: seatData.cooldownDays })}
          </div>
        </div>
        <div class="h-2 bg-surface-container-high rounded-full overflow-hidden">
          <div
            class="h-full transition-all duration-500 rounded-full {seatUsagePct >= 100 ? 'bg-error' : seatUsagePct >= 80 ? 'bg-tertiary' : 'bg-primary'}"
            style="width: {Math.min(seatUsagePct, 100)}%"
          ></div>
        </div>
        {#if seatData.activeMembers >= seatData.purchased}
          <p class="text-error text-xs mt-2 font-label">{$t('org_all_seats_used')}</p>
        {:else}
          <p class="text-on-surface-variant text-xs mt-2">{$t('org_seats_available', { count: availableSeats })}</p>
        {/if}
      </div>
    {/if}

    {#if seatData}
      <div class="bg-surface-container-low border border-outline-variant/20 p-6 grid gap-5 lg:grid-cols-[1fr_auto] lg:items-center">
        <div>
          <h2 class="font-label text-sm uppercase tracking-widest text-on-surface-variant mb-2">{$t('org_seats_billing_title')}</h2>
          <p class="font-body text-sm text-on-surface-variant">
            {$t('org_seats_billing_desc', { org: organizationData.name, price: seatData.pricePerSeat })}
          </p>
          {#if seatPurchaseError}
            <p class="text-error text-sm mt-3 font-body">{seatPurchaseError}</p>
          {/if}
        </div>
        <div class="flex flex-col sm:flex-row sm:items-center gap-3">
          <label for="additional-seats" class="sr-only">{$t('org_additional_seats')}</label>
          <div class="flex items-center bg-surface-container border border-outline-variant/30">
            <button
              onclick={() => { if (additionalSeats > 1) additionalSeats--; }}
              class="w-10 h-10 font-label text-lg text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high"
              aria-label={$t('org_decrease_seats')}
            >-</button>
            <input
              id="additional-seats"
              type="number"
              min="1"
              bind:value={additionalSeats}
              class="w-20 h-10 bg-transparent text-center font-mono text-sm text-on-surface border-x border-outline-variant/20 focus:outline-none"
            />
            <button
              onclick={() => additionalSeats++}
              class="w-10 h-10 font-label text-lg text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high"
              aria-label={$t('org_increase_seats')}
            >+</button>
          </div>
          <button
            onclick={handleBuySeats}
            disabled={isBuyingSeats || additionalSeats < 1}
            class="notched-button bg-primary text-on-primary font-label font-bold text-sm px-6 py-3 hover:bg-primary-fixed-dim transition-colors disabled:opacity-50 disabled:cursor-wait"
          >
            {isBuyingSeats ? $t('org_updating') : $t('org_add_seats_cta', { count: additionalSeats, cost: monthlySeatCost })}
          </button>
        </div>
      </div>
    {/if}

    <!-- ── Stat Cards ──────────────────────────────────────── -->
    <div class="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4">
      <div class="stat-card">
        <span class="stat-icon bg-primary/10 text-primary">
          <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
        </span>
        <span class="font-headline text-3xl text-on-surface">{dashboardStats?.totalMembers ?? 0}</span>
        <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('org_students')}</span>
      </div>

      <div class="stat-card">
        <span class="stat-icon bg-secondary/10 text-secondary">
          <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
        </span>
        <span class="font-headline text-3xl text-on-surface">{dashboardStats?.averageWpm ?? 0}</span>
        <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('org_avg_wpm')}</span>
      </div>

      <div class="stat-card">
        <span class="stat-icon bg-primary/10 text-primary">
          <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
        </span>
        <span class="font-headline text-3xl text-on-surface">{dashboardStats?.averageAccuracy ?? 0}%</span>
        <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('org_avg_accuracy')}</span>
      </div>

      <div class="stat-card">
        <span class="stat-icon bg-surface-container-high text-on-surface-variant">
          <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
        </span>
        <span class="font-headline text-3xl text-on-surface">{dashboardStats?.totalLessonsCompleted ?? 0}</span>
        <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('org_lessons_done')}</span>
      </div>

      <div class="stat-card {(dashboardStats?.atRiskCount ?? 0) > 0 ? 'border-error/40 bg-error/5' : ''}">
        <span class="stat-icon {(dashboardStats?.atRiskCount ?? 0) > 0 ? 'bg-error/10 text-error' : 'bg-surface-container-high text-on-surface-variant'}">
          <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" x2="12" y1="9" y2="13"/><line x1="12" x2="12.01" y1="17" y2="17"/></svg>
        </span>
        <span class="font-headline text-3xl {(dashboardStats?.atRiskCount ?? 0) > 0 ? 'text-error' : 'text-on-surface'}">{dashboardStats?.atRiskCount ?? 0}</span>
        <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('org_at_risk')}</span>
      </div>
    </div>

    <!-- ── Main Grid: Top Performers + At Risk ─────────────── -->
    <div class="grid md:grid-cols-2 gap-6">
      <!-- Top Performers -->
      <div class="bg-surface-container-low border border-outline-variant/20 p-6">
        <h2 class="font-label text-sm uppercase tracking-widest text-on-surface-variant mb-4 flex items-center gap-2">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
          {$t('org_top_performers')}
        </h2>
        {#if topPerformers.length > 0}
          <div class="space-y-3">
            {#each topPerformers as student, i}
              <div class="flex items-center gap-4 py-2 border-b border-outline-variant/10 last:border-0">
                <span class="w-6 h-6 flex items-center justify-center font-mono text-xs font-bold rounded-full {i === 0 ? 'bg-primary/20 text-primary' : i === 1 ? 'bg-secondary/20 text-secondary' : 'bg-surface-container-high text-on-surface-variant'}">{i + 1}</span>
                <div class="flex-1 min-w-0">
                  <p class="font-label text-sm text-on-surface truncate">{student.name}</p>
                  <p class="font-body text-xs text-on-surface-variant truncate">{student.email}</p>
                </div>
                <div class="flex gap-4 text-right shrink-0">
                  <div>
                    <p class="font-mono text-sm font-bold text-primary">{student.wpm}</p>
                    <p class="font-label text-xs text-on-surface-variant">WPM</p>
                  </div>
                  <div>
                    <p class="font-mono text-sm font-bold text-secondary">{student.accuracy}%</p>
                    <p class="font-label text-xs text-on-surface-variant">{$t('org_accuracy_short')}</p>
                  </div>
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <p class="text-on-surface-variant text-sm font-body py-4 text-center">{$t('org_no_sessions')}</p>
        {/if}
      </div>

      <!-- At-Risk Students -->
      <div class="bg-surface-container-low border {atRiskStudents.length > 0 ? 'border-error/30' : 'border-outline-variant/20'} p-6">
        <h2 class="font-label text-sm uppercase tracking-widest text-on-surface-variant mb-4 flex items-center gap-2">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" x2="12" y1="9" y2="13"/><line x1="12" x2="12.01" y1="17" y2="17"/></svg>
          {$t('org_needs_attention')} <span class="ml-auto text-error">{$t('org_below_accuracy')}</span>
        </h2>
        {#if atRiskStudents.length > 0}
          <div class="space-y-3">
            {#each atRiskStudents as student}
              <div class="flex items-center gap-4 py-2 border-b border-outline-variant/10 last:border-0">
                <div class="w-2 h-2 rounded-full bg-error shrink-0"></div>
                <div class="flex-1 min-w-0">
                  <p class="font-label text-sm text-on-surface truncate">{student.name}</p>
                  <p class="font-body text-xs text-on-surface-variant truncate">{student.email}</p>
                </div>
                <div class="flex gap-4 text-right shrink-0">
                  <div>
                    <p class="font-mono text-sm font-bold text-primary">{student.wpm}</p>
                    <p class="font-label text-xs text-on-surface-variant">WPM</p>
                  </div>
                  <div>
                    <p class="font-mono text-sm font-bold text-error">{student.accuracy}%</p>
                    <p class="font-label text-xs text-on-surface-variant">{$t('org_accuracy_short')}</p>
                  </div>
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <div class="flex flex-col items-center justify-center py-8 text-center gap-2">
            <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" class="text-primary/50"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
            <p class="font-label text-sm text-on-surface-variant">{$t('org_all_on_track')}</p>
          </div>
        {/if}
      </div>
    </div>

    <!-- ── Class Activity Breakdown ──────────────────────────── -->
    <div class="bg-surface-container-low border border-outline-variant/20 p-6">
      <h2 class="font-label text-sm uppercase tracking-widest text-on-surface-variant mb-5">{$t('org_class_breakdown')}</h2>
      <div class="grid grid-cols-3 gap-4">
        <div class="text-center p-4 bg-primary/5 border border-primary/20 rounded">
          <div class="font-headline text-4xl text-primary mb-1">{studentsByStatus.active}</div>
          <div class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('org_on_track')}</div>
        </div>
        <div class="text-center p-4 bg-error/5 border border-error/20 rounded">
          <div class="font-headline text-4xl text-error mb-1">{studentsByStatus.struggling}</div>
          <div class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('org_struggling')}</div>
        </div>
        <div class="text-center p-4 bg-surface-container-high border border-outline-variant/20 rounded">
          <div class="font-headline text-4xl text-on-surface-variant mb-1">{studentsByStatus.inactive}</div>
          <div class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('org_no_activity')}</div>
        </div>
      </div>
    </div>

    <!-- ── Full Roster ─────────────────────────────────────── -->
    <div class="bg-surface-container-low border border-outline-variant/20 p-6">
      <div class="flex items-center justify-between mb-5">
        <h2 class="font-label text-sm uppercase tracking-widest text-on-surface-variant">{$t('org_student_roster')} ({studentMembers.length})</h2>
        <a href="/org/roster" class="font-label text-xs text-primary hover:underline">{$t('org_view_full_roster')}</a>
      </div>
      {#if studentMembers.length === 0}
        <div class="text-center py-10 text-on-surface-variant font-body text-sm">
          {$t('org_no_students')}
        </div>
      {:else}
        <div class="roster-table w-full">
          <div class="roster-header grid grid-cols-[1fr_100px_100px_80px_120px] gap-2 pb-2 border-b border-outline-variant/20 font-label text-xs uppercase tracking-widest text-on-surface-variant">
            <span>{$t('org_student_col')}</span>
            <span class="text-right">WPM</span>
            <span class="text-right">{$t('org_accuracy')}</span>
            <span class="text-right">{$t('org_streak')}</span>
            <span class="text-right">{$t('org_action_col')}</span>
          </div>
          {#each studentMembers.slice(0, 10) as student}
            <div class="roster-row grid grid-cols-[1fr_100px_100px_80px_120px] gap-2 py-3 border-b border-outline-variant/10 last:border-0 items-center hover:bg-surface-container/40 transition-colors">
              <div class="min-w-0">
                <p class="font-label text-sm text-on-surface truncate">{student.name}</p>
                <p class="font-body text-xs text-on-surface-variant truncate">{student.email}</p>
              </div>
              <span class="font-mono text-sm font-bold text-primary text-right">{student.wpm}</span>
              <span class="font-mono text-sm font-bold text-right {student.accuracy >= 90 ? 'text-primary' : student.accuracy >= 70 ? 'text-secondary' : 'text-error'}">{student.accuracy}%</span>
              <span class="font-mono text-sm text-on-surface-variant text-right">{student.streak}🔥</span>
              <div class="flex justify-end">
                <button
                  onclick={() => handleRemoveStudent(student.id)}
                  disabled={removingUserId === student.id}
                  class="font-label text-xs px-3 py-1.5 border border-error/30 text-error hover:bg-error/10 transition-colors rounded disabled:opacity-50 disabled:cursor-wait"
                  title={$t('org_remove_title')}
                >
                  {removingUserId === student.id ? $t('org_removing') : $t('org_remove')}
                </button>
              </div>
            </div>
          {/each}
          {#if studentMembers.length > 10}
            <div class="pt-3 text-center">
              <a href="/org/roster" class="font-label text-xs text-primary hover:underline">{$t('org_view_all', { count: studentMembers.length })}</a>
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <!-- ── Classrooms & Classroom Policies ─────────────────── -->
    <div class="grid md:grid-cols-2 gap-6">
      <!-- Classrooms Management -->
      <div class="bg-surface-container-low border border-outline-variant/20 p-6 space-y-5">
        <div class="flex items-center justify-between">
          <h2 class="font-label text-sm uppercase tracking-widest text-on-surface-variant">
            Classrooms ({classesList.length})
          </h2>
        </div>

        <form
          class="flex flex-col sm:flex-row gap-3"
          onsubmit={(e) => { e.preventDefault(); void handleCreateClass(); }}
        >
          <input
            type="text"
            bind:value={newClassName}
            placeholder="e.g. Grade 9 — Period 2"
            class="flex-1 bg-surface-container px-4 py-2.5 text-sm font-body text-on-surface border border-outline-variant/30 focus:border-primary focus:outline-none"
          />
          <button
            type="submit"
            disabled={isCreatingClass || !newClassName.trim()}
            class="notched-button bg-primary text-on-primary font-label font-bold text-xs px-5 py-2.5 hover:bg-primary-fixed-dim transition-colors disabled:opacity-50"
          >
            {isCreatingClass ? 'Adding…' : 'Add Class'}
          </button>
        </form>

        {#if classesList.length === 0}
          <p class="font-body text-sm text-on-surface-variant py-4 text-center">
            No classes created yet. Create a class to group invited students.
          </p>
        {:else}
          <div class="space-y-2">
            {#each classesList as cls (cls.id)}
              <div class="flex items-center justify-between px-4 py-3 bg-surface-container border border-outline-variant/15">
                <div class="min-w-0">
                  <p class="font-label text-sm text-on-surface truncate">{cls.name}</p>
                  {#if cls.description}
                    <p class="font-body text-xs text-on-surface-variant truncate">{cls.description}</p>
                  {/if}
                </div>
                <button
                  type="button"
                  onclick={() => handleDeleteClass(cls.id)}
                  class="font-label text-xs text-error hover:underline ml-3"
                >
                  Archive
                </button>
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Classroom Policies -->
      <div class="bg-surface-container-low border border-outline-variant/20 p-6 space-y-4">
        <div class="flex items-center justify-between">
          <h2 class="font-label text-sm uppercase tracking-widest text-on-surface-variant">
            Classroom Policies
          </h2>
          {#if policySaveSuccess}
            <span class="font-label text-xs text-secondary">Saved ✓</span>
          {/if}
        </div>

        <label class="flex items-center justify-between gap-4 py-2 border-b border-outline-variant/15 cursor-pointer">
          <div>
            <span class="font-label text-sm text-on-surface block">Placement Tests Enabled</span>
            <span class="font-body text-xs text-on-surface-variant">Allow students to take placement assessments</span>
          </div>
          <input type="checkbox" bind:checked={policyPlacementEnabled} class="accent-primary w-4 h-4" />
        </label>

        <div class="grid sm:grid-cols-2 gap-4 pt-1">
          <div>
            <label for="policy-cooldown" class="block font-label text-xs uppercase tracking-widest text-on-surface-variant mb-1.5">
              Placement Retry Cooldown (Hours)
            </label>
            <input
              id="policy-cooldown"
              type="number"
              min="0"
              max="720"
              bind:value={policyPlacementCooldownHours}
              class="w-full bg-surface-container px-3 py-2 text-sm font-mono text-on-surface border border-outline-variant/30 focus:border-primary focus:outline-none"
            />
          </div>
          <div>
            <label for="policy-lang" class="block font-label text-xs uppercase tracking-widest text-on-surface-variant mb-1.5">
              Enforce Language (Optional)
            </label>
            <input
              id="policy-lang"
              type="text"
              placeholder="e.g. en, es, fr"
              bind:value={policyEnforceLanguage}
              class="w-full bg-surface-container px-3 py-2 text-sm font-body text-on-surface border border-outline-variant/30 focus:border-primary focus:outline-none"
            />
          </div>
        </div>

        <div class="pt-2 flex justify-end">
          <button
            type="button"
            onclick={handleSavePolicies}
            disabled={isSavingPolicies}
            class="notched-button bg-surface-container-high text-on-surface font-label font-bold text-xs px-6 py-2.5 hover:bg-surface-container transition-colors disabled:opacity-50"
          >
            {isSavingPolicies ? 'Saving…' : 'Save Policies'}
          </button>
        </div>
      </div>
    </div>

  </div>

  <!-- ── Invite Modal ─────────────────────────────────────── -->
  {#if showInviteModal}
    <InviteStudentModal
      classes={classesList}
      {pendingInvitations}
      onInvite={handleInviteStudent}
      onCancelInvite={handleCancelInvite}
      onClose={() => showInviteModal = false}
    />
  {/if}
{/if}

<style>
  .stat-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 1.5rem 1rem;
    background: var(--surface-container-low);
    border: 1px solid rgba(255, 255, 255, 0.07);
    text-align: center;
    transition: border-color 0.2s;
  }

  .stat-card:hover {
    border-color: rgba(240, 165, 0, 0.2);
  }

  .stat-icon {
    width: 40px;
    height: 40px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .seat-bar {
    clip-path: polygon(0 0, calc(100% - 12px) 0, 100% 12px, 100% 100%, 12px 100%, 0 calc(100% - 12px));
  }

  .plan-option {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-height: 76px;
    justify-content: center;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.03);
    padding: 1rem;
    text-align: left;
    transition: border-color 0.2s, background 0.2s;
  }

  .plan-option:hover,
  .plan-option.active {
    border-color: rgba(240, 165, 0, 0.55);
    background: rgba(240, 165, 0, 0.1);
  }
</style>
