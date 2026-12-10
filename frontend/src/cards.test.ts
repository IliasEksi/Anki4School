import { describe, expect, it } from 'vitest';
import { ankiQuote, CardError, cardColumns, escapeHtml, isPair, normalize, parseTsv } from './cards';

describe('parseTsv', () => {
  it('requires the right language columns', () => {
    expect(parseTsv('German\tFrench\nder Kater\tle chat', 'fr-de')).toEqual([['der Kater', 'le chat']]);
    expect(() => parseTsv('German\tFrench\nder Kater\tle chat', 'en-de')).toThrow(CardError);
    expect(() => parseTsv('German\tEnglish\nder Kater\t', 'en-de')).toThrow(CardError);
    expect(() => parseTsv('German\tEnglish\nder Kater', 'en-de')).toThrow(CardError);
  });

  it('accepts a case variant or BOM header, a missing header and CRLF', () => {
    expect(parseTsv('german\tenglish\nder Baum\tthe tree\n', 'en-de')).toEqual([['der Baum', 'the tree']]);
    expect(parseTsv('﻿German\tEnglish\r\nder Baum\tthe tree\r\n', 'en-de')).toEqual([['der Baum', 'the tree']]);
    expect(parseTsv('der Baum\tthe tree\n', 'en-de')).toEqual([['der Baum', 'the tree']]);
    expect(parseTsv('', 'en-de')).toEqual([]);
  });

  it('drops exact duplicate pairs within one page', () => {
    expect(parseTsv('German\tEnglish\nder Baum\tthe tree\nDer  Baum\tThe tree\n', 'en-de')).toEqual([['der Baum', 'the tree']]);
  });

  it('knows the new languages and never pairs a language with itself', () => {
    expect(isPair('de-en')).toBe(true);
    expect(isPair('pl-de')).toBe(true);
    expect(isPair('de-de')).toBe(false);
    expect(cardColumns('de-en')).toEqual(['English', 'German']);
    expect(parseTsv('German\tSpanish\nder Hund\tel perro\n', 'es-de')).toEqual([['der Hund', 'el perro']]);
  });

  it('uses translation then learned columns for every pair', () => {
    expect(cardColumns('ru-en')).toEqual(['English', 'Russian']);
    expect(cardColumns('fr-de')).toEqual(['German', 'French']);
    expect(parseTsv('English\tRussian\nmilk\tмолоко\n', 'ru-en')).toEqual([['milk', 'молоко']]);
    expect(() => parseTsv('German\tRussian\nMilch\tмолоко\n', 'ru-en')).toThrow(/Expected English and Russian/);
    expect(() => parseTsv(`German\tEnglish\nder Baum\t${'a'.repeat(301)}\n`, 'en-de')).toThrow(CardError);
  });

  it('knows which pairs exist', () => {
    expect(['en-de', 'fr-de', 'ru-de', 'fr-en', 'ru-en'].every(isPair)).toBe(true);
    expect(['en-en', 'de-de', 'de-fr', 'ru', 'ru-de-x', '', null].some(isPair)).toBe(false);
  });

  it('counts characters, not UTF-16 units', () => {
    const emoji = '😀'.repeat(300);
    expect(parseTsv(`German\tEnglish\n${emoji}\tx\n`, 'en-de')).toHaveLength(1);
  });
});

describe('helpers', () => {
  it('escapes Anki search syntax', () => {
    expect(ankiQuote('a\\b"c*d_e')).toBe('a\\\\b\\"c\\*d\\_e');
  });

  it('normalizes entities, tags, case and whitespace', () => {
    expect(normalize('Das&nbsp;<b>Haus</b>  ')).toBe('das haus');
    expect(normalize('&lt;i&gt;Stra&szlig;e&lt;/i&gt;')).toBe('strasse');
    expect(normalize('&#x41;&#66;c')).toBe('abc');
    expect(normalize('&unknownentity; x')).toBe('&unknownentity; x');
  });

  it('ignores Russian stress marks but keeps French accents', () => {
    expect(normalize('молоко\u0301')).toBe(normalize('молоко'));
    expect(normalize('Молоко́')).toBe('молоко');
    expect(normalize('le cafe\u0301')).toBe(normalize('le café'));
    expect(normalize('le café')).not.toBe(normalize('le cafe'));
  });

  it('escapes HTML like Python html.escape', () => {
    expect(escapeHtml(`<a href="x">Tom's & co</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom&#x27;s &amp; co&lt;/a&gt;');
  });
});
