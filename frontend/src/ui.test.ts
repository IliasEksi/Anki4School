import { describe, expect, it } from 'vitest';
import { pageKindNote, pageLabel, rememberInstruction, resolveSelection, selectionPair } from './ui';

describe('resolveSelection', () => {
  it('defaults to English → German', () => {
    expect(resolveSelection({})).toEqual({ learned: 'en', translation: 'de' });
  });

  it('keeps valid stored choices', () => {
    const selection = resolveSelection({ language: 'ru', translation: 'en' });
    expect(selection).toEqual({ learned: 'ru', translation: 'en' });
    expect(selectionPair(selection)).toBe('ru-en');
  });

  it('takes the language from the old stored pair', () => {
    expect(resolveSelection({ legacyPair: 'fr-de' })).toEqual({ learned: 'fr', translation: 'de' });
  });

  it('never translates English into English, or German into German', () => {
    expect(resolveSelection({ language: 'en', translation: 'en' }).translation).toBe('de');
    expect(resolveSelection({ language: 'de', translation: 'de' })).toEqual({ learned: 'de', translation: 'en' });
  });
});

describe('pageLabel', () => {
  it('names the languages and the detected page kind', () => {
    expect(pageLabel({ card_type: 'auto', language_pair: 'ru-de', page_kind: 'word_list' })).toBe('Russian → German · Word list');
    expect(pageLabel({ card_type: 'auto', language_pair: 'ru-de', page_kind: null })).toBe('Russian → German');
  });

  it('keeps the kind the user picked on older pages', () => {
    expect(pageLabel({ card_type: 'textbook', language_pair: 'ru-de' })).toBe('Russian → German · Textbook page');
    expect(pageLabel({ card_type: 'qa', language_pair: '' })).toBe('Older page');
  });

  it('says when the model wrote the translations', () => {
    expect(pageKindNote({ page_kind: 'word_list' })).toContain('the model wrote them');
    expect(pageKindNote({ page_kind: 'nonsense' })).toBe('');
    expect(pageKindNote({})).toBe('');
  });
});

describe('rememberInstruction', () => {
  it('keeps the last five, newest first, without repeats', () => {
    let recent: string[] = [];
    for (const text of ['a', 'b', 'c', 'd', 'e', 'f']) recent = rememberInstruction(recent, text);
    expect(recent).toEqual(['f', 'e', 'd', 'c', 'b']);
    expect(rememberInstruction(recent, '  C ')).toEqual(['C', 'f', 'e', 'd', 'b']);
    expect(rememberInstruction(recent, '   ')).toBe(recent);
  });
});
