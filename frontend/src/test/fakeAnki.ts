// An in-memory AnkiConnect for tests: decks, notes, note types, addNotes, sync.
import type { Anki } from '../anki';
import { BASE_FIELDS, PREVIOUS_LOOKS } from '../noteModel';

type Note = { noteId: number; fields: Record<string, { value: string }> };

export function existingNote(noteId: number, german: string, english: string): Note {
  return { noteId, fields: { German: { value: german }, English: { value: english }, French: { value: '' }, WortkartenID: { value: '' } } };
}

export function languageNote(noteId: number, word: string, translation: string): Note {
  return { noteId, fields: { Word: { value: word }, Translation: { value: translation }, Language: { value: 'Russian' }, TranslationLanguage: { value: 'German' }, WortkartenID: { value: '' } } };
}

type Model = { fields: string[]; templates: Record<string, { Front: string; Back: string }>; css: string };

/** A Wortkarten Language note type as the site created it before v2. */
export function previousModel(): Model {
  const look = PREVIOUS_LOOKS[0];
  return { fields: [...BASE_FIELDS], templates: Object.fromEntries(look.templates.map((t) => [t.Name, { Front: t.Front, Back: t.Back }])), css: look.css };
}

export function fakeAnki(options: { notes?: Map<number, Note>; decks?: Record<string, number>; models?: string[]; modelDetails?: Record<string, Model> } = {}) {
  const notes = options.notes ?? new Map<number, Note>();
  const decks = options.decks ?? { Default: 1 };
  const models = options.models ?? [];
  const details: Record<string, Model> = options.modelDetails ?? {};
  const model = (name: unknown): Model => {
    const key = String(name);
    details[key] ??= key === 'Wortkarten Language' ? previousModel() : { fields: ['German', 'English', 'French', 'LanguagePair', 'WortkartenID'], templates: {}, css: '' };
    return details[key];
  };
  const calls = { addNotes: [] as unknown[][], createModel: [] as Record<string, unknown>[], modelFieldAdd: [] as string[], updateModelTemplates: 0, updateModelStyling: 0, sync: 0 };
  let nextId = 70;
  const hooks: { addNotes?: (notes: unknown[]) => unknown; sync?: () => unknown } = {};

  const anki: Anki = async (action, params = {}) => {
    switch (action) {
      case 'deckNamesAndIds': return { ...decks };
      case 'createDeck': {
        const name = String(params.deck);
        const existing = Object.keys(decks).find((deck) => deck.toLowerCase() === name.toLowerCase());
        if (existing) return decks[existing];
        decks[name] = Object.keys(decks).length + 100;
        return decks[name];
      }
      case 'modelNames': return [...models];
      case 'modelFieldNames': return [...model(params.modelName).fields];
      case 'modelTemplates': return structuredClone(model(params.modelName).templates);
      case 'modelStyling': return { css: model(params.modelName).css };
      case 'createModel': {
        calls.createModel.push(params);
        models.push(String(params.modelName));
        const templates = params.cardTemplates as { Name: string; Front: string; Back: string }[];
        details[String(params.modelName)] = { fields: [...(params.inOrderFields as string[])], templates: Object.fromEntries(templates.map((t) => [t.Name, { Front: t.Front, Back: t.Back }])), css: String(params.css) };
        return null;
      }
      case 'modelFieldAdd': {
        const target = model(params.modelName);
        if (target.fields.some((field) => field.toLowerCase() === String(params.fieldName).toLowerCase())) throw new Error('field already exists');
        calls.modelFieldAdd.push(String(params.fieldName));
        target.fields.push(String(params.fieldName));
        return null;
      }
      case 'updateModelTemplates': {
        const input = params.model as { name: string; templates: Record<string, { Front: string; Back: string }> };
        const target = model(input.name);
        // Like Anki: a template may only use fields the note type has.
        for (const side of Object.values(input.templates).flatMap((t) => [t.Front, t.Back])) {
          for (const [, name] of side.matchAll(/\{\{[#^/]?([^}]+)\}\}/g)) {
            if (name !== 'FrontSide' && !target.fields.includes(name)) throw new Error(`no field called ${name}`);
          }
        }
        calls.updateModelTemplates += 1;
        target.templates = { ...target.templates, ...input.templates };
        return null;
      }
      case 'updateModelStyling': {
        const input = params.model as { name: string; css: string };
        calls.updateModelStyling += 1;
        model(input.name).css = input.css;
        return null;
      }
      case 'findNotes': {
        const query = String(params.query);
        const idMatch = [...query.matchAll(/WortkartenID:"([^"]*)"/g)].map((match) => match[1]);
        if (idMatch.length) return [...notes.values()].filter((note) => idMatch.includes(note.fields.WortkartenID?.value)).map((note) => note.noteId);
        return [...notes.keys()];
      }
      case 'notesInfo': return (params.notes as number[]).filter((id) => notes.has(id)).map((id) => notes.get(id));
      case 'addNotes': {
        const input = params.notes as { fields: Record<string, string> }[];
        calls.addNotes.push(input);
        const ids = input.map((note) => {
          const noteId = nextId++;
          notes.set(noteId, { noteId, fields: Object.fromEntries(Object.entries(note.fields).map(([name, value]) => [name, { value }])) });
          return noteId;
        });
        return hooks.addNotes ? hooks.addNotes(input) ?? ids : ids;
      }
      case 'sync': calls.sync += 1; return hooks.sync ? hooks.sync() : null;
      default: throw new Error(`Unexpected AnkiConnect action: ${action}`);
    }
  };
  return { anki, notes, decks, models, details, calls, hooks };
}
