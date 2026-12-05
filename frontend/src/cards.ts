// Card types, the TSV the cloud service returns, and the Anki note types the
// cards become. Pure functions only: no Anki, network or storage access.

export type Pair = 'en-de' | 'fr-de';
// vocabulary: word pairs from a vocabulary list. qa: question/answer cards from
// a textbook page; for those, an entry's german/other are the question/answer.
export type CardType = 'vocabulary' | 'qa';

export const LANGUAGE_COLUMNS: Record<Pair, string> = { 'en-de': 'English', 'fr-de': 'French' };
export const MAX_CELL_CHARS: Record<CardType, number> = { vocabulary: 300, qa: 500 };

export const NOTE_MODELS = {
  vocabulary: {
    modelName: 'Wortkarten Vocabulary',
    inOrderFields: ['German', 'English', 'French', 'LanguagePair', 'WortkartenID'],
    cardTemplates: [
      {
        Name: 'German → English / French',
        Front: '<div class="label">German</div><div class="word">{{German}}</div>',
        Back: '{{FrontSide}}<hr id="answer"><div class="word">{{#English}}{{English}}{{/English}}{{#French}}{{French}}{{/French}}</div>',
      },
      {
        Name: 'English / French → German',
        Front: '<div class="label">{{LanguagePair}}</div><div class="word">{{#English}}{{English}}{{/English}}{{#French}}{{French}}{{/French}}</div>',
        Back: '{{FrontSide}}<hr id="answer"><div class="word">{{German}}</div>',
      },
    ],
    css: '.card{font-family:Arial,sans-serif;text-align:center;color:#20251f;background:#faf9f5}.label{font-size:14px;color:#73786e}.word{font-size:30px;margin:20px}',
  },
  qa: {
    modelName: 'Wortkarten Q&A',
    inOrderFields: ['Front', 'Back', 'WortkartenID'],
    cardTemplates: [
      {
        Name: 'Question → Answer',
        Front: '<div class="question">{{Front}}</div>',
        Back: '{{FrontSide}}<hr id="answer"><div class="answer">{{Back}}</div>',
      },
    ],
    css: '.card{font-family:Arial,sans-serif;text-align:left;color:#20251f;background:#faf9f5;max-width:640px;margin:0 auto;padding:12px}.question{font-size:24px;line-height:1.35}.answer{font-size:22px;line-height:1.4}',
  },
} as const;

export class CardError extends Error {}

/** Length in characters (code points), as the cloud service counts them. */
export const charCount = (value: string) => [...value].length;

/** The TSV header the extraction service answers with for this request. */
export function cardColumns(cardType: CardType, pair: Pair | ''): [string, string] {
  if (cardType === 'qa') return ['Front', 'Back'];
  return ['German', LANGUAGE_COLUMNS[pair as Pair]];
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
  const plain = unescapeHtml(value).replace(/<[^>]*>/g, ' ');
  return plain.toLowerCase().replace(/ß/g, 'ss').split(/\s+/).filter(Boolean).join(' ');
}

/** The card rows of a TSV answer: header checked, rows validated, exact pairs de-duplicated. */
export function parseTsv(tsv: string, pair: Pair | '', cardType: CardType = 'vocabulary'): [string, string][] {
  const expected = cardColumns(cardType, pair).map((cell) => cell.toLowerCase());
  const maxCell = MAX_CELL_CHARS[cardType];
  let rows = tsv.replace(/\r\n?/g, '\n').split('\n').filter((line) => line.trim());
  if (!rows.length) return [];
  const header = rows[0].split('\t').map((cell) => cell.trim().replace(/^﻿/, '').toLowerCase());
  const vocabularyHeader = header.length === 2 && header[0] === 'german' && ['english', 'french'].includes(header[1]);
  if (header.length === 2 && header[0] === expected[0] && header[1] === expected[1]) rows = rows.slice(1);
  else if (cardType === 'vocabulary' && vocabularyHeader) throw new CardError(`The model returned the wrong language columns. Expected German and ${LANGUAGE_COLUMNS[pair as Pair]}.`);
  else if (cardType === 'qa' && vocabularyHeader) throw new CardError('The extraction service returned vocabulary instead of question cards. It may need an update to support textbook pages.');
  const pairs: [string, string][] = [];
  const seen = new Set<string>();
  for (const line of rows) {
    const cells = line.split('\t');
    if (cells.length !== 2) throw new CardError('The model response was not valid two-column TSV. Please try the scan again.');
    const [german, other] = cells.map((cell) => cell.trim());
    if (!german || !other || charCount(german) > maxCell || charCount(other) > maxCell) throw new CardError('The model returned an empty or too-long card field.');
    const key = `${normalize(german)}\t${normalize(other)}`;
    if (!seen.has(key)) {
      seen.add(key);
      pairs.push([german, other]);
    }
  }
  return pairs;
}
