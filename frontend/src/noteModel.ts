// The Anki note type the site adds its cards with: fields, card templates and styling.

/** The word, its translation and the site's own bookkeeping. */
export const BASE_FIELDS = ['Word', 'Translation', 'Language', 'TranslationLanguage', 'WortkartenID'] as const;

/** Filled by the enrichment step and TTS; the templates hide what is empty. */
export const EXTRA_FIELDS = ['PartOfSpeech', 'Gender', 'Grammar', 'Example', 'ExampleTranslation', 'WordAudio', 'ExampleAudio'] as const;

export const NOTE_FIELDS = [...BASE_FIELDS, ...EXTRA_FIELDS];

export type CardTemplate = { Name: string; Front: string; Back: string };
export type NoteLook = { templates: CardTemplate[]; css: string };

// The learned word, coloured by gender (class g-m, g-f, g-n, g-pl) with the
// letter after it. Gender stays empty where the language doesn't mark it.
// Each play button sits next to what it reads: the word's after the word, the
// sentence's after the sentence. Only the learned language has audio.
const TERM = '<div class="term g-{{Gender}}">{{Word}}{{#Gender}} <span class="gender">{{Gender}}</span>{{/Gender}}{{#WordAudio}} {{WordAudio}}{{/WordAudio}}</div>';
const EXAMPLE = '{{#Example}}<div class="example">{{Example}}{{#ExampleAudio}} {{ExampleAudio}}{{/ExampleAudio}}</div>{{/Example}}';

/** The look. Anki keys templates by name: renaming one makes a new card type. */
export const CURRENT_LOOK: NoteLook = {
  templates: [
    {
      // Production: the translation and the translated sentence; the answer is
      // the word with its grammar, the sentence in the learned language and audio.
      Name: 'Translation → Word',
      Front: [
        '<div class="wk">',
        '<div class="term">{{Translation}}</div>',
        '{{#PartOfSpeech}}<div class="pos">{{PartOfSpeech}}</div>{{/PartOfSpeech}}',
        '{{#ExampleTranslation}}<div class="example">{{ExampleTranslation}}</div>{{/ExampleTranslation}}',
        '</div>',
      ].join('\n'),
      Back: [
        '{{FrontSide}}',
        '<hr id="answer">',
        '<div class="wk">',
        TERM,
        '{{#Grammar}}<div class="grammar">{{Grammar}}</div>{{/Grammar}}',
        EXAMPLE,
        '</div>',
      ].join('\n'),
    },
    {
      // Recall: the word, its sentence and audio; the answer is the translation,
      // the grammar line and the translated sentence.
      Name: 'Word → Translation',
      Front: [
        '<div class="wk">',
        TERM,
        EXAMPLE,
        '</div>',
      ].join('\n'),
      Back: [
        '{{FrontSide}}',
        '<hr id="answer">',
        '<div class="wk">',
        '<div class="term">{{Translation}}</div>',
        '{{#Grammar}}<div class="grammar">{{Grammar}}</div>{{/Grammar}}',
        '{{#ExampleTranslation}}<div class="example">{{ExampleTranslation}}</div>{{/ExampleTranslation}}',
        '</div>',
      ].join('\n'),
    },
  ],
  css: `/* Wortkarten card style. */
.card {
  --ink: #1f2420; --muted: #6f766c; --line: #e2e0d8; --soft: rgba(120, 120, 110, .09); --bg: #faf9f5;
  --m: #2861c4; --f: #c0364c; --n: #1f8550; --pl: #7a52b3;
  font-family: -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 20px; line-height: 1.45; text-align: center; color: var(--ink); background: var(--bg);
  margin: 0; padding: 28px 16px;
}
.card.nightMode, .card.night_mode, .nightMode .card, .night_mode .card {
  --ink: #ecebe6; --muted: #a2a79e; --line: #3b3e39; --soft: rgba(255, 255, 255, .06); --bg: #1e201d;
  --m: #84b3ff; --f: #ff8c9c; --n: #6fd39b; --pl: #c6a8f2;
}
.wk { max-width: 34em; margin: 0 auto; }
.term { font-size: 34px; font-weight: 600; line-height: 1.25; margin: 6px 0 2px; overflow-wrap: anywhere; }
.term.g-m { color: var(--m); } .term.g-f { color: var(--f); } .term.g-n { color: var(--n); } .term.g-pl { color: var(--pl); }
.gender {
  display: inline-block; vertical-align: middle; margin-left: 4px; padding: 1px 7px; border: 1.5px solid currentColor;
  border-radius: 999px; font-size: 13px; font-weight: 600; line-height: 1.4;
}
.pos { font-size: 15px; font-style: italic; color: var(--muted); }
.grammar { font-size: 16px; color: var(--muted); margin-top: 4px; }
.example { margin: 18px auto 0; padding: 10px 16px; max-width: 28em; border-radius: 12px; background: var(--soft); font-size: 19px; }
.example b { font-weight: 700; }
.replay-button { display: inline-block; vertical-align: middle; }
.replay-button svg { width: 28px; height: 28px; }
.example .replay-button svg { width: 22px; height: 22px; }
hr#answer { border: 0; border-top: 1px solid var(--line); margin: 24px auto; max-width: 34em; }
@media (max-width: 480px) {
  .card { font-size: 18px; padding: 18px 10px; }
  .term { font-size: 29px; }
  .example { font-size: 17px; }
}`,
};

export const NOTE_MODEL = {
  modelName: 'Wortkarten Language',
  inOrderFields: NOTE_FIELDS,
  cardTemplates: CURRENT_LOOK.templates,
  css: CURRENT_LOOK.css,
} as const;
