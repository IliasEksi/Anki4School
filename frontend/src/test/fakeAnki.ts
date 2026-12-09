// An in-memory AnkiConnect for tests: decks, notes, note types, addNotes, sync.
import type { Anki } from '../anki';

type Note = { noteId: number; fields: Record<string, { value: string }> };

export function existingNote(noteId: number, german: string, english: string): Note {
  return { noteId, fields: { German: { value: german }, English: { value: english }, French: { value: '' }, WortkartenID: { value: '' } } };
}

export function languageNote(noteId: number, word: string, translation: string): Note {
  return { noteId, fields: { Word: { value: word }, Translation: { value: translation }, Language: { value: 'Russian' }, TranslationLanguage: { value: 'German' }, WortkartenID: { value: '' } } };
}

export function fakeAnki(options: { notes?: Map<number, Note>; decks?: Record<string, number>; models?: string[] } = {}) {
  const notes = options.notes ?? new Map<number, Note>();
  const decks = options.decks ?? { Default: 1 };
  const models = options.models ?? [];
  const calls = { addNotes: [] as unknown[][], createModel: [] as Record<string, unknown>[], sync: 0 };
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
      case 'modelFieldNames': return params.modelName === 'Wortkarten Language' ? ['Word', 'Translation', 'Language', 'TranslationLanguage', 'WortkartenID'] : ['German', 'English', 'French', 'LanguagePair', 'WortkartenID'];
      case 'createModel': calls.createModel.push(params); models.push(String(params.modelName)); return null;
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
  return { anki, notes, decks, models, calls, hooks };
}
