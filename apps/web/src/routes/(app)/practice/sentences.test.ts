import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_LANGUAGES } from '$lib/i18n/languages';
import { getSentencePracticeText, PRACTICE_SENTENCES } from './sentences';

afterEach(() => vi.restoreAllMocks());

describe('natural sentence practice', () => {
  it.each(ALL_LANGUAGES)('$code has complete, distinct native-language samples', ({ code }) => {
    const sentences = PRACTICE_SENTENCES[code]!;
    expect(sentences).toBeDefined();
    expect(sentences.length).toBeGreaterThanOrEqual(6);
    expect(new Set(sentences).size).toBe(sentences.length);
    for (const sentence of sentences) {
      expect(sentence).toBe(sentence.trim());
      expect(sentence.length).toBeGreaterThan(8);
      if (code !== 'th') expect(sentence).toMatch(/[.。।]$/u);
      if (code !== 'en') expect(PRACTICE_SENTENCES.en).not.toContain(sentence);
    }
  });

  it.each(ALL_LANGUAGES)('$code samples whole sentences without repeats', ({ code }) => {
    const text = getSentencePracticeText(code);
    const selected = PRACTICE_SENTENCES[code]!.filter((sentence) => text.includes(sentence));
    expect(selected).toHaveLength(5);
    const separator = code === 'ja' || code === 'zh' ? '' : ' ';
    expect(text.length).toBe(selected.reduce((length, sentence) => length + sentence.length, 0) + separator.length * 4);
  });

  it('shuffles a copy without changing the source sentences', () => {
    const original = [...PRACTICE_SENTENCES.en!];
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const first = getSentencePracticeText('en');
    vi.mocked(Math.random).mockReturnValue(0.999);
    expect(getSentencePracticeText('en')).not.toBe(first);
    expect(PRACTICE_SENTENCES.en).toEqual(original);
  });

  it('normalizes locale variants and uses English only for unknown languages', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    expect(getSentencePracticeText('PT-BR')).toBe(getSentencePracticeText('pt'));
    expect(getSentencePracticeText('zh_CN')).toBe(getSentencePracticeText('zh'));
    expect(getSentencePracticeText('unknown')).toBe(getSentencePracticeText('en'));
  });

  it('caps the count at the available samples and handles empty requests', () => {
    expect(getSentencePracticeText('en', 100).split('. ').length).toBe(PRACTICE_SENTENCES.en!.length);
    for (const count of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(getSentencePracticeText('en', count)).toBe('');
    }
    expect(PRACTICE_SENTENCES.en).toContain(getSentencePracticeText('en', 1.5));
  });
});
