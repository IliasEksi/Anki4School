import { describe, expect, it } from 'vitest';
import { ensureNoteModel, noteModelStatus, upgradeNoteModel } from './anki';
import { CURRENT_LOOK, EXTRA_FIELDS, isLook, NOTE_FIELDS, NOTE_MODEL } from './noteModel';
import { fakeAnki, previousModel } from './test/fakeAnki';

/** Enough of Anki's template language for these templates: fields, {{#F}}…{{/F}} and {{FrontSide}}. */
function render(template: string, fields: Record<string, string>, frontSide = ''): string {
  let html = template;
  for (let previous = ''; previous !== html;) {
    previous = html;
    html = html.replace(/\{\{#([^}]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, name: string, inner: string) => (fields[name] ?? '').trim() ? inner : '');
  }
  return html.replace(/\{\{([^}]+)\}\}/g, (_, name: string) => name === 'FrontSide' ? frontSide : fields[name] ?? '');
}

function card(name: string, fields: Record<string, string>) {
  const template = CURRENT_LOOK.templates.find((item) => item.Name === name)!;
  const front = render(template.Front, fields);
  return { front, back: render(template.Back, fields, front) };
}

const oldNote = { Word: 'der Hund', Translation: 'dog', Language: 'German', TranslationLanguage: 'English', WortkartenID: 'x' };
const richNote = {
  ...oldNote, PartOfSpeech: 'noun', Gender: 'm', Grammar: 'der Hund, -e', Example: 'Der <b>Hund</b> schläft.',
  ExampleTranslation: 'The <b>dog</b> is sleeping.', WordAudio: '[sound:wk-hund.mp3]', ExampleAudio: '[sound:wk-hund-ex.mp3]',
};

describe('card templates', () => {
  it('use only fields the note type has', () => {
    for (const side of CURRENT_LOOK.templates.flatMap((template) => [template.Front, template.Back])) {
      for (const [, name] of side.matchAll(/\{\{[#^/]?([^}]+)\}\}/g)) expect(['FrontSide', ...NOTE_FIELDS]).toContain(name);
    }
  });

  it('show an old note without empty boxes', () => {
    const recall = card('Word → Translation', oldNote);
    expect(recall.front).toContain('der Hund');
    expect(recall.front).not.toMatch(/example|audio|gender"/);
    expect(recall.back).toContain('dog');
    expect(recall.back).not.toMatch(/grammar|example/);
  });

  it('put the learned sentence on the recall front and its translation on the production front', () => {
    const recall = card('Word → Translation', richNote);
    expect(recall.front).toContain('Der <b>Hund</b> schläft.');
    expect(recall.front).not.toContain('The <b>dog</b>');
    expect(recall.front).toContain('[sound:wk-hund.mp3]');
    expect(recall.back).toContain('The <b>dog</b> is sleeping.');

    const production = card('Translation → Word', richNote);
    expect(production.front).toContain('The <b>dog</b> is sleeping.');
    expect(production.front).not.toMatch(/Hund|sound:/);
    expect(production.front).toContain('noun');
    expect(production.back).toContain('Der <b>Hund</b> schläft.');
    expect(production.back).toContain('class="term g-m"');
    expect(production.back).toContain('der Hund, -e');
    expect(production.back).toContain('[sound:wk-hund-ex.mp3]');
  });
});

describe('the note type in Anki', () => {
  it('is created whole, with the current look, when it is missing', async () => {
    const fake = fakeAnki();
    expect(await noteModelStatus(fake.anki)).toBeNull();
    await ensureNoteModel(fake.anki);
    expect(fake.calls.createModel).toHaveLength(1);
    expect(fake.details[NOTE_MODEL.modelName].fields).toEqual(NOTE_FIELDS);
    expect(await noteModelStatus(fake.anki)).toEqual({ missingFields: [], look: 'current' });
  });

  it('is not changed in fields when cards are added to an older one', async () => {
    const fake = fakeAnki({ models: [NOTE_MODEL.modelName] });
    const status = await ensureNoteModel(fake.anki);
    expect(status).toEqual({ missingFields: [...EXTRA_FIELDS], look: 'previous' });
    expect(fake.calls.modelFieldAdd).toEqual([]);
    expect(fake.calls.updateModelTemplates).toBe(0);
  });

  it('gets the new fields and look on upgrade, once', async () => {
    const fake = fakeAnki({ models: [NOTE_MODEL.modelName] });
    expect(await upgradeNoteModel(fake.anki)).toEqual({ missingFields: [], look: 'current' });
    expect(fake.calls.modelFieldAdd).toEqual([...EXTRA_FIELDS]);
    const model = fake.details[NOTE_MODEL.modelName];
    expect(model.fields).toEqual(NOTE_FIELDS);
    expect(isLook(model.templates, model.css, CURRENT_LOOK)).toBe(true);

    await upgradeNoteModel(fake.anki);
    expect(fake.calls.modelFieldAdd).toHaveLength(EXTRA_FIELDS.length);
    expect(fake.calls.updateModelTemplates).toBe(1);
  });

  it('keeps templates the user edited, and only adds the fields', async () => {
    const custom = previousModel();
    custom.css += '.card { font-size: 40px; }';
    const fake = fakeAnki({ models: [NOTE_MODEL.modelName], modelDetails: { [NOTE_MODEL.modelName]: custom } });
    expect((await noteModelStatus(fake.anki))?.look).toBe('custom');
    expect(await upgradeNoteModel(fake.anki)).toEqual({ missingFields: [], look: 'custom' });
    expect(custom.fields).toEqual(NOTE_FIELDS);
    expect(custom.css).toContain('font-size: 40px');
    expect(fake.calls.updateModelTemplates + fake.calls.updateModelStyling).toBe(0);
  });

  it('refreshes an old look on its own once the fields are there (no full sync needed)', async () => {
    const model = { ...previousModel(), fields: [...NOTE_FIELDS] };
    const fake = fakeAnki({ models: [NOTE_MODEL.modelName], modelDetails: { [NOTE_MODEL.modelName]: model } });
    expect(await ensureNoteModel(fake.anki)).toEqual({ missingFields: [], look: 'current' });
    expect(fake.calls.modelFieldAdd).toEqual([]);
    expect(isLook(model.templates, model.css, CURRENT_LOOK)).toBe(true);
  });

  it('accepts fields in another order or case, but not a missing base field', async () => {
    const reordered = { ...previousModel(), fields: ['translation', 'Word', 'Language', 'TranslationLanguage', 'WortkartenID'] };
    expect((await noteModelStatus(fakeAnki({ models: [NOTE_MODEL.modelName], modelDetails: { [NOTE_MODEL.modelName]: reordered } }).anki))?.missingFields).toEqual([...EXTRA_FIELDS]);
    const broken = { ...previousModel(), fields: ['Word', 'Translation'] };
    await expect(noteModelStatus(fakeAnki({ models: [NOTE_MODEL.modelName], modelDetails: { [NOTE_MODEL.modelName]: broken } }).anki)).rejects.toThrow(/incompatible fields/);
  });
});
