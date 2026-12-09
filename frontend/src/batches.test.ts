import { beforeEach, describe, expect, it } from 'vitest';
import { closeBatch, confirmBatch, createBatch, editEntry, MemoryBatchStore, pruneHistory, recheckBatch, setBatchDeck, type Scan } from './batches';
import { AnkiError, createDeck, findDuplicates } from './anki';
import { existingNote, fakeAnki, languageNote } from './test/fakeAnki';
import { CardError } from './cards';

let store: MemoryBatchStore;
let scanCount = 0;
beforeEach(() => { store = new MemoryBatchStore(); });

function scan(tsv: string, overrides: Partial<Scan> = {}): Scan {
  scanCount += 1;
  return { id: `scan${scanCount}`, tsv, card_type: 'vocabulary', language_pair: 'en-de', created_at: new Date().toISOString(), ...overrides };
}

async function preview(anki: ReturnType<typeof fakeAnki>['anki'], tsv: string, overrides: Partial<Scan> = {}, deck = 'Default') {
  const created = await createBatch(store, scan(tsv, overrides), deck, 'phone');
  return (await recheckBatch(store, anki, created.id)).batch;
}

describe('confirm', () => {
  it('skips flagged duplicates, adds new notes once, and replays safely', async () => {
    const fake = fakeAnki({ notes: new Map([[11, existingNote(11, 'das Haus', 'the house')]]), decks: { 'Study::English': 123 } });
    const batch = await preview(fake.anki, 'German\tEnglish\ndas Haus\tthe house\nder Baum\tthe tree\n', {}, 'Study::English');
    expect(batch.entries.map((entry) => entry.duplicate)).toEqual([true, false]);
    expect(batch.entries[0].duplicate_note_id).toBe(11);

    const [house, tree] = batch.entries.map((entry) => entry.id);
    const result = await confirmBatch(store, fake.anki, batch.id, [house, tree]);
    expect(result.results).toEqual([
      { id: house, status: 'duplicate', note_id: null },
      { id: tree, status: 'added', note_id: 70 },
    ]);
    expect(fake.calls.addNotes).toHaveLength(1);
    const note = fake.calls.addNotes[0][0] as { deckName: string; fields: Record<string, string>; options: unknown; tags: string[] };
    expect(note.deckName).toBe('Study::English');
    expect(note.fields).toEqual({ Word: 'the tree', Translation: 'der Baum', Language: 'English', TranslationLanguage: 'German', WortkartenID: tree });
    expect(note.options).toEqual({ allowDuplicate: true });
    expect(note.tags).toEqual(['wortkarten', 'en-de']);
    expect(fake.calls.createModel.map((model) => model.modelName)).toEqual(['Wortkarten Language']);

    // Replaying the confirmation finds the note by its WortkartenID instead of adding it again.
    const again = await confirmBatch(store, fake.anki, batch.id, [tree]);
    expect(again.results).toEqual([{ id: tree, status: 'added', note_id: 70 }]);
    expect(fake.calls.addNotes).toHaveLength(1);
    expect((await store.get(batch.id))!.entries.map((entry) => entry.state)).toEqual(['pending', 'added']);
  });

  it('reconciles an add whose answer was lost instead of adding again', async () => {
    const fake = fakeAnki();
    fake.hooks.addNotes = () => { throw new AnkiError('simulated lost response', true); };
    const batch = await preview(fake.anki, 'German\tEnglish\nder Hund\tthe dog\n');
    const id = batch.entries[0].id;
    await expect(confirmBatch(store, fake.anki, batch.id, [id])).rejects.toThrow('simulated lost response');
    const stored = (await store.get(batch.id))!;
    expect(stored.status).toBe('uncertain');
    expect(stored.entries[0].state).toBe('pending'); // still selectable for the retry

    fake.hooks.addNotes = undefined;
    const retry = await confirmBatch(store, fake.anki, batch.id, [id]);
    expect(retry.results).toEqual([{ id, status: 'added', note_id: 70 }]);
    expect(fake.calls.addNotes).toHaveLength(1);
  });

  it('allows first-field duplicates but skips pairs that appeared since the preview', async () => {
    const fake = fakeAnki();
    const batch = await preview(fake.anki, 'German\tEnglish\ndie Bank\tthe bench\nder Baum\tthe tree\n');
    expect(batch.entries.map((entry) => entry.duplicate)).toEqual([false, false]);
    fake.notes.set(1, existingNote(1, 'die Bank', 'the bench'));
    fake.notes.set(2, existingNote(2, 'der Baum', 'a tree')); // same German word, other meaning
    const result = await confirmBatch(store, fake.anki, batch.id, batch.entries.map((entry) => entry.id));
    expect(result.results.map((row) => row.status)).toEqual(['duplicate', 'added']);
    expect(fake.calls.addNotes[0]).toHaveLength(1);
    const stored = (await store.get(batch.id))!;
    expect(stored.entries[0]).toMatchObject({ duplicate: true, duplicate_note_id: 1 });
  });

  it('syncs to AnkiWeb after adding, best effort', async () => {
    const fake = fakeAnki();
    const batch = await preview(fake.anki, 'German\tEnglish\ndas Haus\tthe house\nder Baum\tthe tree\n');
    const [house, tree] = batch.entries.map((entry) => entry.id);
    expect((await confirmBatch(store, fake.anki, batch.id, [house])).sync).toEqual({ ok: true, error: null });
    fake.hooks.sync = () => { throw new AnkiError('AnkiConnect error: auth not configured'); };
    const result = await confirmBatch(store, fake.anki, batch.id, [tree]);
    expect(result.sync).toEqual({ ok: false, error: 'AnkiConnect error: auth not configured' });
    expect(result.results.map((row) => row.status)).toEqual(['added']);
    expect(fake.calls.sync).toBe(2);
  });

  it('refuses entries of other batches, a missing deck, and no deck', async () => {
    const fake = fakeAnki();
    const batch = await preview(fake.anki, 'German\tEnglish\nder Baum\tthe tree\n');
    await expect(confirmBatch(store, fake.anki, batch.id, ['nope'])).rejects.toThrow(/do not belong/);
    delete fake.decks.Default;
    await expect(confirmBatch(store, fake.anki, batch.id, [batch.entries[0].id])).rejects.toThrow(/no longer available/);
    const undecided = await createBatch(store, scan('German\tEnglish\nx\ty\n'), '', 'phone');
    await expect(confirmBatch(store, fake.anki, undecided.id, [undecided.entries[0].id])).rejects.toThrow(/Choose a deck/);
    expect(fake.calls.addNotes).toHaveLength(0);
  });

  it('refuses a note type with incompatible fields', async () => {
    const fake = fakeAnki({ models: ['Wortkarten Language'] });
    const original = fake.anki;
    const anki: typeof original = async (action, params, timeout) => action === 'modelFieldNames' ? ['German', 'English'] : original(action, params, timeout);
    const batch = await preview(anki, 'German\tEnglish\nder Baum\tthe tree\n');
    await expect(confirmBatch(store, anki, batch.id, [batch.entries[0].id])).rejects.toThrow(/incompatible fields/);
  });
});

describe('textbook pages and languages', () => {
  it('makes Russian → English notes from a textbook page, with the language names in the note', async () => {
    const fake = fakeAnki();
    const batch = await preview(fake.anki, 'English\tRussian\nmilk\tмолоко́\nto do\tделать / сделать\n', { card_type: 'textbook', language_pair: 'ru-en' });
    expect(batch.card_type).toBe('textbook');
    expect(batch.entries.map((entry) => [entry.translation, entry.word])).toEqual([['milk', 'молоко́'], ['to do', 'делать / сделать']]);
    const ids = batch.entries.map((entry) => entry.id);
    await confirmBatch(store, fake.anki, batch.id, ids);
    const note = fake.calls.addNotes[0][0] as { modelName: string; fields: Record<string, string>; tags: string[] };
    expect(note.modelName).toBe('Wortkarten Language');
    expect(note.fields).toEqual({ Word: 'молоко́', Translation: 'milk', Language: 'Russian', TranslationLanguage: 'English', WortkartenID: ids[0] });
    expect(note.tags).toEqual(['wortkarten', 'ru-en']);

    // The same words without stress marks are already in the deck now.
    const again = await preview(fake.anki, 'English\tRussian\nmilk\tмолоко\n', { card_type: 'textbook', language_pair: 'ru-en' });
    expect(again.entries[0].duplicate).toBe(true);
  });

  it('escapes HTML in card text', async () => {
    const fake = fakeAnki();
    const batch = await preview(fake.anki, 'German\tFrench\nja & nein\tle <b>\n', { language_pair: 'fr-de' });
    await confirmBatch(store, fake.anki, batch.id, [batch.entries[0].id]);
    const note = fake.calls.addNotes[0][0] as { fields: Record<string, string> };
    expect(note.fields.Translation).toBe('ja &amp; nein');
    expect(note.fields.Word).toBe('le &lt;b&gt;');
  });

  it('finds duplicates in new-type notes', async () => {
    const fake = fakeAnki({ notes: new Map([[3, languageNote(3, 'молоко', 'Milch')]]) });
    const batch = await preview(fake.anki, 'German\tRussian\nMilch\tмолоко\nBrot\tхлеб\n', { card_type: 'textbook', language_pair: 'ru-de' });
    expect(batch.entries.map((entry) => entry.duplicate)).toEqual([true, false]);
  });

  it('refuses scans of the removed Q&A type and unknown pairs', async () => {
    await expect(createBatch(store, scan('Front\tBack\nQ?\tA\n', { card_type: 'qa', language_pair: '' }), 'Default', 'phone')).rejects.toThrow(CardError);
    await expect(createBatch(store, scan('English\tEnglish\na\tb\n', { language_pair: 'en-en' }), 'Default', 'phone')).rejects.toThrow(CardError);
    expect(await store.list()).toEqual([]);
  });

  it('keeps the page kind the model detected', async () => {
    const auto = await createBatch(store, scan('German\tRussian\nMilch\tмолоко\n', { card_type: 'auto', language_pair: 'ru-de', page_kind: 'word_list' }), 'Default', 'phone');
    expect(auto.card_type).toBe('auto');
    expect(auto.page_kind).toBe('word_list');
    const unknownKind = await createBatch(store, scan('German\tRussian\nBrot\tхлеб\n', { card_type: 'auto', language_pair: 'ru-de', page_kind: 'poem' }), 'Default', 'phone');
    expect(unknownKind.page_kind).toBeNull();
  });

  it('upgrades pages stored by the previous version', async () => {
    const entry = { id: 'e1', german: 'der Baum', other: 'the tree', duplicate: false, duplicate_note_id: null, duplicate_note_fields: {}, state: 'pending', anki_note_id: null };
    const base = { deck_name: 'Default', status: 'preview', source: 'phone', rows_dropped: 0, created_at: new Date().toISOString(), closed: false };
    await store.put({ ...base, id: 'old-vocab', card_type: 'vocabulary', language_pair: 'en-de', entries: [entry] } as never);
    await store.put({ ...base, id: 'old-qa', card_type: 'qa', language_pair: '', entries: [{ ...entry, german: 'Q?', other: 'A' }] } as never);
    const vocab = (await store.get('old-vocab'))!;
    expect(vocab.entries[0]).toMatchObject({ translation: 'der Baum', word: 'the tree' });
    expect(vocab.entries[0]).not.toHaveProperty('german');
    expect(vocab.closed).toBe(false);
    expect((await store.get('old-qa'))!.closed).toBe(true);
  });
});

describe('review', () => {
  it('re-computes the duplicate flag on edit and validates the text', async () => {
    const fake = fakeAnki({ notes: new Map([[1, existingNote(1, 'das Haus', 'the house')]]) });
    const batch = await preview(fake.anki, 'German\tEnglish\ndas Haus\tthe house\n');
    const id = batch.entries[0].id;
    expect(batch.entries[0].duplicate).toBe(true);
    expect((await editEntry(store, fake.anki, batch.id, id, 'das Haus', 'the home')).duplicate).toBe(false);
    expect((await editEntry(store, fake.anki, batch.id, id, ' das Haus ', 'the house')).duplicate).toBe(true);
    await expect(editEntry(store, fake.anki, batch.id, id, '  ', 'x')).rejects.toThrow(/Both sides/);
    await expect(editEntry(store, fake.anki, batch.id, id, 'das Haus', 'a'.repeat(301))).rejects.toThrow(/at most 300/);
  });

  it('follows changes made in Anki while reviewing', async () => {
    const fake = fakeAnki({ notes: new Map([[1, existingNote(1, 'das Haus', 'the house')]]) });
    const batch = await preview(fake.anki, 'German\tEnglish\ndas Haus\tthe house\nder Baum\tthe tree\n');
    expect(batch.entries.map((entry) => entry.duplicate)).toEqual([true, false]);
    fake.notes.delete(1);
    fake.notes.set(2, existingNote(2, 'der Baum', 'the tree'));
    let result = await recheckBatch(store, fake.anki, batch.id);
    expect(result.deckAvailable).toBe(true);
    expect(result.batch.entries.map((entry) => entry.duplicate)).toEqual([false, true]);

    // The deck itself is deleted: flags are kept, the deck is reported missing.
    delete fake.decks.Default;
    result = await recheckBatch(store, fake.anki, batch.id);
    expect(result.deckAvailable).toBe(false);
    expect(result.batch.entries.map((entry) => entry.duplicate)).toEqual([false, true]);
    await expect(recheckBatch(store, fake.anki, 'nope')).rejects.toThrow();
  });

  it('a scan becomes one batch, however often it arrives', async () => {
    const page = scan('German\tEnglish\nder Baum\tthe tree\n');
    const first = await createBatch(store, page, 'Default', 'phone');
    const second = await createBatch(store, page, 'Other', 'phone');
    expect(second).toEqual(first);
    expect(await store.list()).toHaveLength(1);
  });

  it('changes the deck only while nothing was added', async () => {
    const fake = fakeAnki({ decks: { Default: 1, Other: 2 } });
    const batch = await preview(fake.anki, 'German\tEnglish\nder Baum\tthe tree\nder Hund\tthe dog\n');
    expect((await setBatchDeck(store, batch.id, 'Other')).deck_name).toBe('Other');
    await confirmBatch(store, fake.anki, batch.id, [batch.entries[0].id]);
    await expect(setBatchDeck(store, batch.id, 'Default')).rejects.toThrow(/already added/);
  });

  it('closes and prunes old pages', async () => {
    const old = await createBatch(store, scan('x\ty\n', { created_at: '2020-01-01T00:00:00Z' }), 'Default', 'pc');
    const fresh = await createBatch(store, scan('x\ty\n'), 'Default', 'pc');
    await closeBatch(store, fresh.id);
    expect((await store.get(fresh.id))!.closed).toBe(true);
    await pruneHistory(store);
    expect((await store.list()).map((batch) => batch.id)).toEqual([fresh.id]);
    expect(old.id).not.toBe(fresh.id);
  });
});

describe('anki helpers', () => {
  it('create deck returns the name Anki uses', async () => {
    const fake = fakeAnki({ decks: { Default: 1, Spanish: 7 } });
    expect(await createDeck(fake.anki, '  spanish ')).toEqual({ id: 7, name: 'Spanish' });
  });

  it('matches pairs in foreign note types and reports ambiguous matches', async () => {
    const notes = new Map([
      [5, { noteId: 5, fields: { Front: { value: 'der Baum' }, Back: { value: 'the <b>tree</b>' } } }],
      [6, existingNote(6, 'der Baum', 'the tree')],
    ]);
    const fake = fakeAnki({ notes: notes as never });
    const [match] = await findDuplicates(fake.anki, 'Default', [['der Baum', 'the tree']]);
    expect(match).toMatchObject({ ambiguous: true });
  });
});
