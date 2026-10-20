<script lang="ts">
  import { writable } from 'svelte/store';
  import { t } from '$lib/stores/locale';
  import { ALL_LANGUAGES, type Language } from '$lib/i18n/languages';
  import { WPMCalculator, AccuracyCalculator } from '@typeforge/metrics';
  import { MetricsBar, Keyboard } from '@typeforge/ui';
  import { layouts } from '@typeforge/layouts';
  import { api } from '@typeforge/api/client';
  import { goto } from '$app/navigation';
  import { activityTextFinished } from '$lib/typing/activity-outcome';
  import {
    createTypingPrompt,
    initialTypingState,
    scoreKeystrokeIfTyping,
    type TypingState,
  } from '$lib/typing/typing-session';

  // ============================================================================
  // Types
  // ============================================================================

  type LayoutOption = {
    id: string;
    name: string;
    languageCode: string;
    preview: string[];
  };

  type OnboardingState = {
    currentStep: number;
    selectedLanguage: string | null;
    selectedLayout: string | null;
    hasPaid: boolean;
    testResults: {
      wpm: number;
      accuracy: number;
      level: 'beginner' | 'intermediate' | 'advanced' | 'expert';
    } | null;
  };

  // ============================================================================
  // Store
  // ============================================================================

  const onboardingStore = writable<OnboardingState>({
    currentStep: 1,
    selectedLanguage: null,
    selectedLayout: null,
    hasPaid: false,
    testResults: null,
  });

  // ============================================================================
  // Layout Options
  // ============================================================================

  const LAYOUT_OPTIONS: LayoutOption[] = [
    {
      id: 'qwerty-us',
      name: 'QWERTY (US)',
      languageCode: 'en',
      preview: ['Q', 'W', 'E', 'R', 'T', 'Y'],
    },
    {
      id: 'azerty-fr',
      name: 'AZERTY (FR)',
      languageCode: 'fr',
      preview: ['A', 'Z', 'E', 'R', 'T', 'Y'],
    },
    {
      id: 'qwertz-de',
      name: 'QWERTZ (DE)',
      languageCode: 'de',
      preview: ['Q', 'W', 'E', 'R', 'T', 'Z'],
    },
    {
      id: 'dvorak',
      name: 'Dvorak',
      languageCode: 'en',
      preview: ['P', 'Y', 'F', 'G', 'C', 'R'],
    },
    {
      id: 'arabic',
      name: 'Arabic',
      languageCode: 'ar',
      preview: ['ض', 'ص', 'ث', 'ق', 'ف', 'غ'],
    },
    {
      id: 'cyrillic',
      name: 'Cyrillic (ЙЦУКЕН)',
      languageCode: 'ru',
      preview: ['Й', 'Ц', 'У', 'К', 'Е', 'Н'],
    },
    {
      id: 'romaji',
      name: 'Japanese (Romaji)',
      languageCode: 'ja',
      preview: ['Q', 'W', 'E', 'R', 'T', 'Y'],
    },
  ];

  // ============================================================================
  // Step 1: Language Selection
  // ============================================================================

  function selectLanguage(code: string) {
    onboardingStore.update((state) => ({
      ...state,
      selectedLanguage: code,
    }));
  }

  function getSelectedLanguage(): Language | undefined {
    const state = $onboardingStore;
    if (!state.selectedLanguage) return undefined;
    return ALL_LANGUAGES.find((l) => l.code === state.selectedLanguage);
  }

  // ============================================================================
  // Step 2: Layout Selection
  // ============================================================================

  function selectLayout(layoutId: string) {
    onboardingStore.update((state) => ({
      ...state,
      selectedLayout: layoutId,
    }));
  }

  // ============================================================================
  // Step 3: Plan Selection
  // ============================================================================
  function handleContinueFree() {
    onboardingStore.update(s => ({ ...s, hasPaid: true }));
    nextStep();
  }

  function handleChoosePro() {
    goto('/billing?plan=pro');
  }

  // ============================================================================
  // Step 4: Placement Test
  // ============================================================================

  let testText = $state('');
  let typingState = $state<TypingState>(initialTypingState());
  let testStarted = $state(false);
  let testEnded = $state(false);
  let activeElapsedSeconds = $state(0);    // wall-clock minus pauses
  let isPausedUI = $state(false);
  let testStartTime = $state<number | null>(null);
  let wpmCalculator = $state(new WPMCalculator());
  let accuracyCalculator = $state(new AccuracyCalculator());
  let currentWPM = $state(0);
  let currentAccuracy = $state(100);
  let idleInterval: ReturnType<typeof setInterval> | null = null;
  let pressedKey = $state<string | undefined>(undefined);
  let highlightKeys = $state<Set<string>>(new Set());

  // Minimum correct chars before "Stop & See Results" appears
  const canStopTest = $derived(
    testStarted && !testEnded &&
    typingState.currentIndex >= 10
  );

  function initPlacementTest() {
    const lang = getSelectedLanguage();
    testText = lang?.sampleText || 'The quick brown fox jumps over the lazy dog.';
    typingState = initialTypingState();
    testStarted = false;
    testEnded = false;
    activeElapsedSeconds = 0;
    isPausedUI = false;
    testStartTime = null;
    wpmCalculator = new WPMCalculator();
    accuracyCalculator = new AccuracyCalculator();
    currentWPM = 0;
    currentAccuracy = 100;
    pressedKey = undefined;
    highlightKeys = new Set();
    if (idleInterval) { clearInterval(idleInterval); idleInterval = null; }
  }

  function startTest() {
    testStarted = true;
    testStartTime = Date.now();

    // Idle / pause detection + metrics refresh every 500ms
    idleInterval = setInterval(() => {
      const now = Date.now();
      wpmCalculator.tick(now);
      isPausedUI = wpmCalculator.isPaused;
      if (testStartTime !== null) {
        const wallMs = now - testStartTime;
        activeElapsedSeconds = Math.round(
          Math.max(0, wallMs - wpmCalculator.totalPausedMs) / 1000
        );
      }
      const r = wpmCalculator.getWPM();
      currentWPM = Math.round(r.netWPM);
      currentAccuracy = Math.round(accuracyCalculator.getAccuracy());

      // Auto-stop at 120 active seconds
      if (activeElapsedSeconds >= 120) {
        endTest();
      }
    }, 500);
  }

  function handleKeydown(event: KeyboardEvent) {
    if ($onboardingStore.currentStep !== 4) return;
    if (!testStarted && !testEnded) {
      startTest();
    }

    if (testEnded) return;

    // An input method owns the keystroke; committed text is not available on
    // this screen, so composition is left alone rather than mis-scored.
    if (event.isComposing) return;

    // Visual keyboard feedback, including keys that are never scored.
    pressedKey = event.key.toLowerCase();

    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
    }

    const result = scoreKeystrokeIfTyping(
      typingState,
      {
        code: event.code,
        key: event.key,
        isComposing: event.isComposing,
        keyCode: event.keyCode,
      },
      testPrompt,
      currentLayout
    );
    if (result === null || result.attempts.length === 0) return;

    for (const attempt of result.attempts) {
      const code = testPrompt[attempt.expectedIndex]?.code ?? 'Unknown';
      wpmCalculator.onKeystroke(code, attempt.correct, Date.now());
      accuracyCalculator.onKeystroke(code, attempt.correct);
    }

    typingState = result.state;

    const nextChar = testPrompt[typingState.currentIndex]?.grapheme;
    if (nextChar) {
      highlightKeys = new Set([nextChar.toLowerCase()]);
    }

    if (activityTextFinished(result.outcome)) endTest();
  }

  function handleKeyup() {
    pressedKey = undefined;
  }

  function endTest() {
    if (idleInterval) { clearInterval(idleInterval); idleInterval = null; }
    testEnded = true;
    testStarted = false;
    isPausedUI = false;

    // Capture final active-time metrics
    const r = wpmCalculator.getWPM();
    currentWPM = Math.round(r.netWPM);
    currentAccuracy = Math.round(accuracyCalculator.getAccuracy());
    const finalWPM = currentWPM;
    const finalAccuracy = currentAccuracy;

    let level: 'beginner' | 'intermediate' | 'advanced' | 'expert';
    if (finalWPM < 30) level = 'beginner';
    else if (finalWPM < 60) level = 'intermediate';
    else if (finalWPM < 90) level = 'advanced';
    else level = 'expert';

    onboardingStore.update((state) => ({
      ...state,
      testResults: {
        wpm: finalWPM,
        accuracy: finalAccuracy,
        level,
      },
    }));

    // Auto-advance to results step after a brief pause so the student sees the score
    setTimeout(() => nextStep(), 1600);
  }

  // ============================================================================
  // Step 5: Results & Save
  // ============================================================================

  async function savePreferences() {
    const state = $onboardingStore;

    // Check if user is logged in (Clerk)
    const isLoggedIn = typeof window !== 'undefined' && (window as any).Clerk?.user?.id;

    if (isLoggedIn && state.selectedLanguage && state.selectedLayout) {
      try {
        // Save user state explicitly marking them as onboarded so we don't repeat this
        // Fake onboarding flags since backend user profiles handle progression
        // Save initial evaluation score to DB
        await api.api.v1.sessions.$post({
          json: {
            wpm: state.testResults?.wpm || 0,
            accuracy: state.testResults?.accuracy || 0,
            keystrokes: [],
            duration: activeElapsedSeconds,
            language: state.selectedLanguage,
            layout: state.selectedLayout,
          },
        });
      } catch (error) {
        console.error('Failed to save preferences:', error);
      }
    }

    // Navigate to learn page
    goto('/learn');
  }

  // ============================================================================
  // Navigation
  // ============================================================================

  function nextStep() {
    onboardingStore.update((state) => {
      const next = Math.min(state.currentStep + 1, 5);
      if (next === 4) {
        setTimeout(initPlacementTest, 0);
      }
      return { ...state, currentStep: next };
    });
  }

  function prevStep() {
    onboardingStore.update((state) => ({
      ...state,
      currentStep: Math.max(state.currentStep - 1, 1),
    }));
  }

  function goToStep(step: number) {
    onboardingStore.update((state) => {
      if (step === 4) {
        setTimeout(initPlacementTest, 0);
      }
      return { ...state, currentStep: step };
    });
  }

  // ============================================================================
  // Reactive Computations
  // ============================================================================

  let canProceed = $derived.by(() => {
    const state = $onboardingStore;
    switch (state.currentStep) {
      case 1:
        return !!state.selectedLanguage;
      case 2:
        return !!state.selectedLayout;
      case 3:
        return state.hasPaid;
      case 4:
        return testEnded;
      default:
        return true;
    }
  });

  let stepTitle = $derived.by(() => {
    switch ($onboardingStore.currentStep) {
      case 1:
        return $t('onboarding_step1_title');
      case 2:
        return $t('onboarding_step2_title');
      case 3:
        return $t('onboarding_step3_title');
      case 4:
        return $t('onboarding_step4_title');
      case 5:
        return $t('onboarding_step5_title');
      default:
        return '';
    }
  });

  let stepDescription = $derived.by(() => {
    switch ($onboardingStore.currentStep) {
      case 1:
        return $t('onboarding_step1_desc');
      case 2:
        return $t('onboarding_step2_desc');
      case 3:
        return $t('onboarding_step3_desc');
      case 4:
        return $t('onboarding_step4_desc');
      case 5:
        return $t('onboarding_step5_desc');
      default:
        return '';
    }
  });

  // Get current layout for keyboard display
  let currentLayout = $derived.by(() => {
    const layoutId = $onboardingStore.selectedLayout || 'qwerty-us';
    return layouts[layoutId as keyof typeof layouts] || layouts['qwerty-us'];
  });

  /**
   * The placement test is scored by the same kernel the drills use, so it
   * accepts the physical key the selected layout prints each sample character
   * on rather than requiring the learner's OS layout to match the language.
   */
  const testPrompt = $derived(
    createTypingPrompt(
      Array.from(testText).map((char) => ({
        char,
        code: 'Unknown',
        expectedFinger: 'left_thumb' as const,
      })),
      currentLayout,
    ),
  );

  // Metrics for display
  let metrics = $derived([
    { label: 'WPM', value: currentWPM, unit: '', variant: 'primary' as const },
    { label: $t('lesson_accuracy'), value: currentAccuracy, unit: '%', variant: 'secondary' as const },
    { label: $t('practice_active_time'), value: activeElapsedSeconds, unit: 's', variant: 'default' as const },
  ]);
</script>

<svelte:head>
  <title>Onboarding — TypeForge</title>
</svelte:head>

<svelte:window onkeydown={handleKeydown} onkeyup={handleKeyup} />

<div class="min-h-screen bg-background pb-32">
  <!-- Progress Bar -->
  <div class="fixed top-0 left-0 right-0 z-50">
    <div class="flex h-1">
      {#each [1, 2, 3, 4, 5] as step}
        <button
          class="flex-1 transition-all duration-300 {step <= $onboardingStore.currentStep
            ? 'bg-primary'
            : 'bg-surface-container-high'}"
          onclick={() => goToStep(step)}
          aria-label="Go to step {step}"
        ></button>
      {/each}
    </div>
  </div>

  <!-- Header -->
  <header class="pt-16 pb-8 px-6">
    <div class="max-w-4xl mx-auto text-center">
      <div class="flex items-center justify-center gap-2 mb-4">
        <span class="font-label text-sm text-primary uppercase tracking-widest">{$t('onboarding_step_of', { step: $onboardingStore.currentStep, total: 5 })}</span>
      </div>
      <h1 class="font-headline text-4xl md:text-5xl text-on-background mb-3">
        {stepTitle}
      </h1>
      <p class="font-body text-on-surface-variant text-lg max-w-xl mx-auto">
        {stepDescription}
      </p>
    </div>
  </header>

  <!-- Main Content -->
  <main class="px-6 relative z-10">
    <div class="max-w-4xl mx-auto">
      <!-- Step 1: Language Selection -->
      {#if $onboardingStore.currentStep === 1}
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {#each ALL_LANGUAGES as language}
            <button
              class="language-card relative p-6 text-left transition-all duration-300 border-2 border-transparent hover:border-outline-variant"
              class:selected={$onboardingStore.selectedLanguage === language.code}
              onclick={() => selectLanguage(language.code)}
            >
              <div class="flex flex-col h-full">
                <span class="font-headline text-2xl text-on-surface mb-1">
                  {language.nativeName}
                </span>
                <span class="font-body text-sm text-on-surface-variant mb-3">
                  {language.englishName}
                </span>
                <div class="mt-auto pt-3 border-t border-outline-variant">
                  <span
                    class="font-body text-sm text-on-surface-variant line-clamp-2"
                    dir={language.rtl ? 'rtl' : 'ltr'}
                  >
                    {language.sampleText}
                  </span>
                </div>
                {#if language.rtl}
                  <span
                    class="absolute top-3 right-3 font-label text-xs text-secondary bg-secondary/10 px-2 py-1"
                  >
                    RTL
                  </span>
                {/if}
              </div>
            </button>
          {/each}
        </div>
      {/if}

      <!-- Step 2: Layout Selection -->
      {#if $onboardingStore.currentStep === 2}
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {#each LAYOUT_OPTIONS as layout}
            <button
              class="layout-card relative p-6 text-left transition-all duration-300 border-2 border-transparent hover:border-outline-variant"
              class:selected={$onboardingStore.selectedLayout === layout.id}
              onclick={() => selectLayout(layout.id)}
            >
              <div class="flex flex-col h-full">
                <span class="font-headline text-xl text-on-surface mb-3">
                  {layout.name}
                </span>
                <div class="keyboard-preview">
                  {#each layout.preview as key}
                    <span class="key-preview">{key}</span>
                  {/each}
                </div>
              </div>
            </button>
          {/each}
        </div>
      {/if}

      <!-- Step 3: Plan Selection -->
      {#if $onboardingStore.currentStep === 3}
        <div class="grid md:grid-cols-3 gap-6 max-w-4xl mx-auto">
          <!-- Free Plan -->
          <div class="bg-surface-container-low p-6 border border-outline-variant/20 flex flex-col justify-between">
            <div>
              <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('pricing_plan_individual')}</span>
              <div class="font-headline text-4xl text-on-surface mt-2 mb-1">$0</div>
              <p class="text-xs text-on-surface-variant mb-6">{$t('pricing_no_credit_card')}</p>
              <ul class="space-y-2 text-sm font-body text-on-surface-variant mb-6">
                <li>✓ {$t('pricing_feature_free_1')}</li>
                <li>✓ {$t('pricing_feature_free_2')}</li>
                <li>✓ {$t('pricing_feature_free_3')}</li>
              </ul>
            </div>
            <button
              type="button"
              onclick={handleContinueFree}
              class="notched-button w-full py-3 bg-surface-container-high text-on-surface font-label font-bold text-sm hover:bg-surface-container transition-colors"
            >
              {$t('pricing_cta_free')}
            </button>
          </div>

          <!-- Pro Plan -->
          <div class="bg-surface-container-high p-6 border-2 border-primary flex flex-col justify-between">
            <div>
              <span class="font-label text-xs uppercase tracking-widest text-primary">{$t('pricing_plan_power_user')}</span>
              <div class="font-headline text-4xl text-primary mt-2 mb-1">$9<span class="text-sm font-body text-on-surface-variant">/mo</span></div>
              <p class="text-xs text-on-surface-variant mb-6">{$t('pricing_power_unlock')}</p>
              <ul class="space-y-2 text-sm font-body text-on-surface mb-6">
                <li>✓ {$t('pricing_feature_power_1')}</li>
                <li>✓ {$t('pricing_feature_power_2')}</li>
                <li>✓ {$t('pricing_feature_power_3')}</li>
              </ul>
            </div>
            <button
              type="button"
              onclick={handleChoosePro}
              class="notched-button w-full py-3 bg-primary text-on-primary font-label font-bold text-sm hover:bg-primary-fixed-dim transition-colors"
            >
              {$t('pricing_cta_power')}
            </button>
          </div>

          <!-- Schools Plan -->
          <div class="bg-surface-container-low p-6 border border-outline-variant/20 flex flex-col justify-between">
            <div>
              <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">{$t('pricing_plan_schools')}</span>
              <div class="font-headline text-4xl text-on-surface mt-2 mb-1">$6<span class="text-sm font-body text-on-surface-variant">/seat/mo</span></div>
              <p class="text-xs text-on-surface-variant mb-6">{$t('pricing_schools_subtitle')}</p>
              <ul class="space-y-2 text-sm font-body text-on-surface-variant mb-6">
                <li>✓ {$t('pricing_feature_school_1')}</li>
                <li>✓ {$t('pricing_feature_school_2')}</li>
                <li>✓ {$t('pricing_feature_school_3')}</li>
              </ul>
            </div>
            <a
              href="/onboarding/school?plan=90"
              class="notched-button w-full py-3 bg-surface-container-high text-on-surface font-label font-bold text-sm text-center block hover:bg-surface-container transition-colors"
            >
              {$t('pricing_cta_school_90')}
            </a>
          </div>
        </div>
      {/if}

      <!-- Step 4: Placement Test -->
      {#if $onboardingStore.currentStep === 4}
        <div class="space-y-4">
          <!-- Metrics Bar -->
          <MetricsBar {metrics} />

          <!-- Pause indicator + Stop button -->
          {#if testStarted && !testEnded}
            <div class="flex items-center justify-between px-1 relative pb-3" aria-live="polite">
              <div class="flex items-center gap-2 text-xs font-label uppercase tracking-widest
                {isPausedUI ? 'text-amber-400' : 'text-on-surface-variant/50'}">
                {#if isPausedUI}
                  <span class="ob-pause-dot" aria-hidden="true"></span>
                  <span>{$t('onboarding_clock_paused')}</span>
                {:else}
                  <span class="ob-active-dot" aria-hidden="true"></span>
                  <span>{$t('onboarding_clock_running', { remaining: 120 - Math.min(120, activeElapsedSeconds) })}</span>
                {/if}
              </div>
              
              <!-- 120s Progress Bar -->
              <div class="absolute left-0 bottom-0 h-1 bg-surface-container-highest w-full overflow-hidden">
                <div 
                  class="h-full bg-primary transition-all duration-500 ease-linear" 
                  style="width: {(Math.min(120, activeElapsedSeconds) / 120) * 100}%"
                ></div>
              </div>
              {#if canStopTest}
                <button
                  id="onboarding-stop-btn"
                  onclick={endTest}
                  class="ob-stop-btn font-label text-xs font-bold uppercase tracking-widest px-4 py-2
                    border border-outline-variant/40 text-on-surface-variant
                    hover:border-primary hover:text-primary transition-all duration-200"
                  aria-label="Stop the placement test and see your results"
                >
                  Stop &amp; See Results
                </button>
              {/if}
            </div>
          {/if}

          <!-- Typing Area -->
          <div class="typing-area bg-surface-container-low p-8 relative">
            <!-- Text Display -->
            <div class="font-body text-2xl leading-relaxed mb-8 min-h-[120px]">
              {#each testPrompt as unit, i}
                <span
                  class="char"
                  class:correct={i < typingState.currentIndex}
                  class:error={typingState.errors.has(i)}
                  class:current={i === typingState.currentIndex}
                  class:pending={i > typingState.currentIndex}
                >
                  {unit.grapheme}
                </span>
              {/each}
            </div>

            <!-- Progress Bar -->
            <div class="w-full h-1 bg-surface-container-high mb-6">
              <div
                class="h-full bg-primary transition-all duration-300"
                style="width: {(typingState.currentIndex / Math.max(1, testPrompt.length)) * 100}%"
              ></div>
            </div>

            <!-- Instructions -->
            {#if !testStarted && !testEnded}
              <div class="text-center py-4">
                <p class="font-label text-sm text-on-surface-variant animate-pulse">
                  Start typing to begin — type as much as you like, then hit "Stop & See Results"
                </p>
              </div>
            {/if}

            {#if testEnded}
              <div class="text-center py-4">
                <p class="font-label text-lg text-primary">{$t('onboarding_test_complete')}</p>
              </div>
            {/if}
          </div>

          <!-- Keyboard Visualization -->
          <div class="keyboard-section">
            <p
              class="font-label text-xs uppercase tracking-widest text-on-surface-variant mb-4 text-center"
            >
              Keyboard Layout
            </p>
            <Keyboard layout={currentLayout} {highlightKeys} {pressedKey} />
          </div>
        </div>
      {/if}


      <!-- Step 5: Results -->
      {#if $onboardingStore.currentStep === 5}
        {@const results = $onboardingStore.testResults}
        <div class="space-y-8">
          <!-- Results Cards -->
          <div class="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div class="result-card bg-surface-container-low p-8 text-center">
              <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">
                WPM Achieved
              </span>
              <div class="font-label text-6xl font-bold text-primary mt-4">
                {results?.wpm || 0}
              </div>
              <span class="font-body text-sm text-on-surface-variant">{$t('onboarding_words_per_minute')}</span>
            </div>

            <div class="result-card bg-surface-container-low p-8 text-center">
              <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">
                Accuracy
              </span>
              <div class="font-label text-6xl font-bold text-secondary mt-4">
                {results?.accuracy || 0}%
              </div>
              <span class="font-body text-sm text-on-surface-variant">{$t('onboarding_correct_keystrokes')}</span>
            </div>

            <div class="result-card bg-surface-container-low p-8 text-center">
              <span class="font-label text-xs uppercase tracking-widest text-on-surface-variant">
                Suggested Level
              </span>
              <div class="font-label text-4xl font-bold text-on-surface mt-4 capitalize">
                {results?.level || 'beginner'}
              </div>
              <span class="font-body text-sm text-on-surface-variant">{$t('onboarding_starting_point')}</span>
            </div>
          </div>

          <!-- Level Description -->
          <div class="level-description bg-surface-container p-6">
            <h3 class="font-headline text-xl text-on-surface mb-3">{$t('onboarding_what_this_means')}</h3>
            <p class="font-body text-on-surface-variant">
              {#if results?.level === 'beginner'}
                You're just starting out! We'll guide you through the fundamentals of touch typing,
                starting with home row keys and proper finger placement.
              {:else if results?.level === 'intermediate'}
                You have a solid foundation! We'll help you build speed and accuracy with more
                complex patterns and common words.
              {:else if results?.level === 'advanced'}
                Great typing skills! We'll challenge you with advanced techniques, special
                characters, and longer passages.
              {:else}
                Excellent! You're already a proficient typist. We'll help you maintain your skills
                and tackle specialized content.
              {/if}
            </p>
          </div>

          <!-- CTA -->
          <div class="text-center pt-8">
            <button
              class="start-learning-btn notched-button font-label font-bold text-lg px-12 py-4 transition-all duration-300 hover:amber-glow"
              onclick={savePreferences}
            >
              Start Learning
            </button>
          </div>
        </div>
      {/if}
    </div>
  </main>

  <!-- Navigation Footer -->
  {#if $onboardingStore.currentStep < 5 && $onboardingStore.currentStep !== 3}
    <footer
      class="fixed bottom-0 left-0 right-0 bg-surface-container-low border-t border-outline-variant px-6 py-4 z-50"
    >
      <div class="max-w-4xl mx-auto flex justify-between items-center">
        <button
          class="nav-btn font-label text-sm px-6 py-3 transition-all duration-300"
          onclick={prevStep}
          disabled={$onboardingStore.currentStep === 1}
          class:opacity-50={$onboardingStore.currentStep === 1}
          class:cursor-not-allowed={$onboardingStore.currentStep === 1}
        >
          Back
        </button>

        <button
          class="nav-btn-primary notched-button font-label font-bold text-sm px-8 py-3 transition-all duration-300 hover:amber-glow"
          onclick={nextStep}
          disabled={!canProceed}
          class:opacity-50={!canProceed}
          class:cursor-not-allowed={!canProceed}
        >
          {#if $onboardingStore.currentStep === 4}
            {$t('onboarding_continue_results')}
          {:else}
            Continue
          {/if}
        </button>
      </div>
    </footer>
  {/if}
</div>

<style>
  /* ─── Onboarding pause indicators ─── */
  .ob-pause-dot, .ob-active-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .ob-pause-dot { background: #f59e0b; animation: ob-pulse-amber 1.4s ease-in-out infinite; }
  .ob-active-dot { background: #4ade80; animation: ob-pulse-green 2s ease-in-out infinite; }
  @keyframes ob-pulse-amber {
    0%,100% { opacity:1; transform:scale(1); }
    50% { opacity:0.5; transform:scale(0.8); }
  }
  @keyframes ob-pulse-green {
    0%,100% { opacity:0.6; transform:scale(1); }
    50% { opacity:1; transform:scale(1.2); }
  }
  .ob-stop-btn {
    clip-path: polygon(0 0,calc(100% - 6px) 0,100% 6px,100% 100%,6px 100%,0 calc(100% - 6px));
    background: transparent;
    cursor: pointer;
  }

  /* Language & Layout Cards */
  .language-card,
  .layout-card {
    background: var(--surface-container-low);
    clip-path: polygon(
      0 0,
      calc(100% - 12px) 0,
      100% 12px,
      100% 100%,
      12px 100%,
      0 calc(100% - 12px)
    );
  }

  .language-card.selected,
  .layout-card.selected {
    border-color: var(--primary) !important;
    background: var(--surface-container);
    box-shadow: 0 0 20px rgba(255, 197, 108, 0.15);
  }

  .language-card:hover:not(.selected),
  .layout-card:hover:not(.selected) {
    background: var(--surface-container);
  }

  /* Keyboard Preview */
  .keyboard-preview {
    display: flex;
    gap: 4px;
    justify-content: center;
    padding: 12px;
    background: var(--surface-container-lowest);
  }

  .key-preview {
    width: 32px;
    height: 32px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--surface-container);
    font-family: var(--font-label);
    font-size: 0.875rem;
    color: var(--on-surface);
  }

  /* Typing Area */
  .typing-area {
    clip-path: polygon(
      0 0,
      calc(100% - 16px) 0,
      100% 16px,
      100% 100%,
      16px 100%,
      0 calc(100% - 16px)
    );
  }

  .char {
    transition: all 0.1s ease;
  }

  .char.correct {
    color: var(--primary);
  }

  .char.current {
    background: var(--primary-container);
    color: var(--on-primary-container);
    animation: blink 1s infinite;
  }

  .char.pending {
    color: var(--on-surface-variant);
  }

  @keyframes blink {
    0%,
    50% {
      opacity: 1;
    }
    51%,
    100% {
      opacity: 0.5;
    }
  }

  /* Keyboard Section */
  .keyboard-section {
    opacity: 0.7;
    transition: opacity 0.3s ease;
  }

  .keyboard-section:hover {
    opacity: 1;
  }

  /* Result Cards */
  .result-card {
    clip-path: polygon(
      0 0,
      calc(100% - 12px) 0,
      100% 12px,
      100% 100%,
      12px 100%,
      0 calc(100% - 12px)
    );
  }

  /* Level Description */
  .level-description {
    clip-path: polygon(
      0 0,
      calc(100% - 12px) 0,
      100% 12px,
      100% 100%,
      12px 100%,
      0 calc(100% - 12px)
    );
  }

  /* Buttons */
  .nav-btn {
    background: var(--surface-container);
    color: var(--on-surface);
    clip-path: polygon(0 0, calc(100% - 6px) 0, 100% 6px, 100% 100%, 6px 100%, 0 calc(100% - 6px));
  }

  .nav-btn:hover:not(:disabled) {
    background: var(--surface-container-high);
  }

  .nav-btn-primary {
    background: var(--primary);
    color: var(--on-primary);
  }

  .nav-btn-primary:hover:not(:disabled) {
    background: var(--primary-container);
  }

  .start-learning-btn {
    background: var(--primary);
    color: var(--on-primary);
  }

  .start-learning-btn:hover {
    background: var(--primary-container);
    transform: translateY(-2px);
  }

  /* Line clamp utility */
  .line-clamp-2 {
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  /* Grid layout */
  .grid {
    display: grid;
  }

  .grid-cols-1 {
    grid-template-columns: repeat(1, minmax(0, 1fr));
  }

</style>
