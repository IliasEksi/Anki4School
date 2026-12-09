import { describe, expect, it } from 'vitest';
import { pageLabel, resolveSelection, selectionPair } from './ui';

describe('resolveSelection', () => {
  it('defaults to English → German vocab sheets', () => {
    expect(resolveSelection({})).toEqual({ learned: 'en', translation: 'de', cardType: 'vocabulary' });
  });

  it('keeps valid stored choices', () => {
    const selection = resolveSelection({ language: 'ru', translation: 'en', cardType: 'textbook' });
    expect(selection).toEqual({ learned: 'ru', translation: 'en', cardType: 'textbook' });
    expect(selectionPair(selection)).toBe('ru-en');
  });

  it('takes the language from the old stored pair and drops the old Q&A type', () => {
    expect(resolveSelection({ legacyPair: 'fr-de', cardType: 'qa' })).toEqual({ learned: 'fr', translation: 'de', cardType: 'vocabulary' });
  });

  it('never translates English into English', () => {
    expect(resolveSelection({ language: 'en', translation: 'en' }).translation).toBe('de');
  });
});

describe('pageLabel', () => {
  it('names the languages and the page kind', () => {
    expect(pageLabel({ card_type: 'textbook', language_pair: 'ru-de' })).toBe('Russian → German · Textbook page');
    expect(pageLabel({ card_type: 'qa', language_pair: '' })).toBe('Older page');
  });
});
