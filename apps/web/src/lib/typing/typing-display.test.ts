import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import TypingInput from '../../../../../packages/ui/src/components/TypingInput.svelte';
import MetricsBar from '../../../../../packages/ui/src/components/MetricsBar.svelte';

describe('typing display', () => {
  it('preserves breakable spaces, line breaks, and character positions', () => {
    const { body } = render(TypingInput, {
      props: {
        units: Array.from('one two\nthree').map((grapheme) => ({ grapheme })),
        currentIndex: 4,
        errors: new Set([1]),
      },
    });
    expect(body).toContain('aria-label="correct"> </span>');
    expect(body).toContain('aria-label="pending">\n</span>');
    expect(body).toContain('aria-label="current">t</span>');
    expect(body).toContain('aria-label="error">n</span>');
    expect(body).not.toContain('·');
  });

  it('retains language, reading direction, and the IME capture field', () => {
    const { body } = render(TypingInput, {
      props: {
        units: [{ grapheme: 'م' }],
        currentIndex: 0,
        errors: new Set<number>(),
        language: 'ar',
        isRTL: true,
      },
    });
    expect(body).toContain('dir="rtl"');
    expect(body).toContain('lang="ar"');
    expect(body).toContain('aria-label="current">م</span>');
    expect(body).toContain('Typing input capture.');
  });

  it('uses compact statistics only when requested', () => {
    const metrics = [{ label: 'WPM', value: 45 }];
    const compact = render(MetricsBar, { props: { metrics, compact: true } }).body;
    const standard = render(MetricsBar, { props: { metrics } }).body;
    expect(compact).toContain('metric-value');
    expect(compact).not.toContain('stat-card');
    expect(standard).toContain('stat-card');
    expect(standard).not.toContain('metric-value');
  });
});
