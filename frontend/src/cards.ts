// Card types, the TSV the cloud service returns, and the Anki note types the
// cards become. Pure functions only: no Anki, network or storage access.

// A language pair is "<learned>-<translation>": the language the user learns
// (on the page) and the language its words are translated into.
export type Learned = 'en' | 'fr' | 'ru' | 'de' | 'es' | 'it' | 'pt' | 'nl' | 'pl';
export type Translation = 'de' | 'en';
export type Pair = `${Learned}-${Translation}`;
// What the scan was asked as. All make the same word cards. auto: the model
// works out the page kind itself (what this site sends now); vocabulary and
// textbook: batches and scans from before, when the user picked the kind.
export type CardType = 'auto' | 'vocabulary' | 'textbook';
// What the model found the page to be.
export type PageKind = 'word_list_translated' | 'word_list' | 'textbook';
export const PAGE_KINDS: Record<PageKind, { label: string; note: string }> = {
  word_list_translated: { label: 'Word list', note: 'Copied from the word list with its translations.' },
  word_list: { label: 'Word list', note: 'The page had no translations: the model wrote them. Check them before adding.' },
  textbook: { label: 'Textbook page', note: 'The model picked the words this page needs. Untick any you already know.' },
};

export const LANGUAGE_NAMES: Record<Learned | Translation, string> = {
  de: 'German', en: 'English', es: 'Spanish', fr: 'French', it: 'Italian', nl: 'Dutch', pl: 'Polish', pt: 'Portuguese', ru: 'Russian',
};
// The same order as the service's LEARNED_LANGUAGES; the picker shows them in this order.
export const LEARNED_LANGUAGES: Learned[] = ['en', 'fr', 'ru', 'de', 'es', 'it', 'pt', 'nl', 'pl'];
export const TRANSLATION_LANGUAGES: Translation[] = ['de', 'en'];
export const CARD_TYPES: CardType[] = ['auto', 'vocabulary', 'textbook'];
export const MAX_CELL_CHARS = 300;

export function isPair(value: unknown): value is Pair {
  if (typeof value !== 'string') return false;
  const [learned, translation, ...rest] = value.split('-');
  return !rest.length && LEARNED_LANGUAGES.includes(learned as Learned) && TRANSLATION_LANGUAGES.includes(translation as Translation) && learned !== translation;
}

export function isCardType(value: unknown): value is CardType {
  return CARD_TYPES.includes(value as CardType);
}

export function isPageKind(value: unknown): value is PageKind {
  return typeof value === 'string' && Object.hasOwn(PAGE_KINDS, value);
}

export function pairParts(pair: Pair): { learned: Learned; translation: Translation } {
  const [learned, translation] = pair.split('-') as [Learned, Translation];
  return { learned, translation };
}

/** Display names of a pair's languages. */
export function pairNames(pair: Pair): { learned: string; translation: string } {
  const { learned, translation } = pairParts(pair);
  return { learned: LANGUAGE_NAMES[learned], translation: LANGUAGE_NAMES[translation] };
}

// One note type for every pair; the language names travel in the note, so
// the cards show which language is asked. Notes of the older types
// (Wortkarten Vocabulary, Wortkarten Q&A) are left as they are.
export const NOTE_MODEL = {
  modelName: 'Wortkarten Language',
  inOrderFields: ['Word', 'Translation', 'Language', 'TranslationLanguage', 'WortkartenID'],
  cardTemplates: [
    {
      Name: 'Translation → Word',
      Front: '<div class="label">{{TranslationLanguage}}</div><div class="word">{{Translation}}</div>',
      Back: '{{FrontSide}}<hr id="answer"><div class="label">{{Language}}</div><div class="word">{{Word}}</div>',
    },
    {
      Name: 'Word → Translation',
      Front: '<div class="label">{{Language}}</div><div class="word">{{Word}}</div>',
      Back: '{{FrontSide}}<hr id="answer"><div class="label">{{TranslationLanguage}}</div><div class="word">{{Translation}}</div>',
    },
  ],
  css: '.card{font-family:Arial,sans-serif;text-align:center;color:#20251f;background:#faf9f5}.label{font-size:14px;color:#73786e}.word{font-size:30px;margin:20px}',
} as const;

export class CardError extends Error {}

/** Length in characters (code points), as the cloud service counts them. */
export const charCount = (value: string) => [...value].length;

/** The TSV header the extraction service answers with: translation column, then the learned language. */
export function cardColumns(pair: Pair): [string, string] {
  const names = pairNames(pair);
  return [names.translation, names.learned];
}

/** Escapes a value for use inside a double-quoted Anki search term. */
export function ankiQuote(value: string): string {
  return value.replace(/([\\"*_])/g, '\\$1');
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '­',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë', agrave: 'à', acirc: 'â', ccedil: 'ç',
  icirc: 'î', iuml: 'ï', ocirc: 'ô', ucirc: 'û', ugrave: 'ù', oelig: 'œ', aelig: 'æ',
  Eacute: 'É', Egrave: 'È', Agrave: 'À', Ccedil: 'Ç', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', bdquo: '„', sbquo: '‚',
};

function namedEntity(name: string): string | undefined {
  if (name in NAMED_ENTITIES) return NAMED_ENTITIES[name];
  if (typeof document === 'undefined') return undefined;
  // The name is alphanumeric, so this only ever decodes a single entity.
  const element = document.createElement('span');
  element.innerHTML = `&${name};`;
  const text = element.textContent ?? '';
  return text && text !== `&${name};` ? text : undefined;
}

export function unescapeHtml(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/g, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return namedEntity(body) ?? match;
  });
}

/** Comparison form of a field: entities decoded, tags removed, case and whitespace folded. */
export function normalize(value: string): string {
  // Russian textbooks mark stress with a combining acute: the stressed and the
  // plain spelling are the same word. Only after a Cyrillic letter, so French é stays.
  const plain = unescapeHtml(value).replace(/<[^>]*>/g, ' ').normalize('NFC').replace(/(\p{Script=Cyrillic})́/gu, '$1');
  return plain.toLowerCase().replace(/ß/g, 'ss').split(/\s+/).filter(Boolean).join(' ');
}

const KNOWN_COLUMNS = new Set(Object.values(LANGUAGE_NAMES).map((name) => name.toLowerCase()));

/** The card rows of a TSV answer as [translation, word]: header checked, rows validated, exact pairs de-duplicated. */
export function parseTsv(tsv: string, pair: Pair): [string, string][] {
  const columns = cardColumns(pair);
  const expected = columns.map((cell) => cell.toLowerCase());
  let rows = tsv.replace(/\r\n?/g, '\n').split('\n').filter((line) => line.trim());
  if (!rows.length) return [];
  const header = rows[0].split('\t').map((cell) => cell.trim().replace(/^﻿/, '').toLowerCase());
  if (header.length === 2 && header[0] === expected[0] && header[1] === expected[1]) rows = rows.slice(1);
  else if (header.length === 2 && header.every((cell) => KNOWN_COLUMNS.has(cell))) throw new CardError(`The model returned the wrong language columns. Expected ${columns[0]} and ${columns[1]}.`);
  const pairs: [string, string][] = [];
  const seen = new Set<string>();
  for (const line of rows) {
    const cells = line.split('\t');
    if (cells.length !== 2) throw new CardError('The model response was not valid two-column TSV. Please try the scan again.');
    const [translation, word] = cells.map((cell) => cell.trim());
    if (!translation || !word || charCount(translation) > MAX_CELL_CHARS || charCount(word) > MAX_CELL_CHARS) throw new CardError('The model returned an empty or too-long card field.');
    const key = `${normalize(translation)}\t${normalize(word)}`;
    if (!seen.has(key)) {
      seen.add(key);
      pairs.push([translation, word]);
    }
  }
  return pairs;
}
