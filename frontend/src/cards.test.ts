import { describe, expect, it } from 'vitest';
import { ankiQuote, CardError, escapeHtml, normalize, parseTsv } from './cards';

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

  it('allows longer cells for question cards and spots a vocabulary answer', () => {
    const long = 'a'.repeat(450);
    expect(parseTsv(`Front\tBack\nQ?\t${long}\n`, '', 'qa')).toEqual([['Q?', long]]);
    expect(() => parseTsv(`Front\tBack\nQ?\t${'a'.repeat(501)}\n`, '', 'qa')).toThrow(CardError);
    expect(() => parseTsv(`German\tEnglish\nder Baum\t${long}\n`, 'en-de')).toThrow(CardError);
    expect(() => parseTsv('German\tEnglish\nder Baum\tthe tree\n', '', 'qa')).toThrow(/textbook pages/);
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

  it('escapes HTML like Python html.escape', () => {
    expect(escapeHtml(`<a href="x">Tom's & co</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom&#x27;s &amp; co&lt;/a&gt;');
  });
});
