// Review batches: one per scanned page, kept in the PC browser (IndexedDB) so
// a review survives a reload, and the confirm logic that adds them to Anki.
//
// Confirm is idempotent and retry-safe: every entry id is written to the note's
// WortkartenID field, and before adding, notes with those ids are looked up in
// Anki, so a lost addNotes answer never creates a note twice.
import { AnkiError, deckExists, ensureNoteModel, findDuplicates, findManagedNotes, syncToAnkiWeb, type Anki, type Duplicate } from './anki';
import { CardError, charCount, escapeHtml, isCardType, isPageKind, isPair, MAX_CELL_CHARS, pairNames, parseTsv, type CardType, type PageKind, type Pair } from './cards';
import { NOTE_MODEL } from './noteModel';

export type EntryState = 'pending' | 'adding' | 'added' | 'failed';
export type Entry = {
  id: string;
  // The translation (German or English) and the word in the learned language.
  translation: string;
  word: string;
  duplicate: boolean;
  duplicate_note_id: number | null;
  duplicate_note_fields: Record<string, unknown>;
  state: EntryState;
  anki_note_id: number | null;
};
export type Batch = {
  id: string;
  deck_name: string;
  card_type: CardType;
  language_pair: Pair;
  // preview → adding → completed; uncertain when an addNotes answer was lost.
  status: 'preview' | 'adding' | 'uncertain' | 'completed';
  source: 'phone' | 'pc';
  rows_dropped: number;
  // How many page photos were read together; absent on batches from before multi-page scans.
  pages?: number;
  // What the model found the page to be; absent on older batches.
  page_kind?: PageKind | null;
  created_at: string;
  // Set when the user is done with the page (added or discarded it).
  closed: boolean;
  entries: Entry[];
};
export type ConfirmResult = { id: string; status: 'added' | 'duplicate' | 'duplicate_or_failed'; note_id: number | null };
// card_type and language_pair are checked in createBatch: the relay may still
// hold scans of older card types.
export type Scan = { id: string; tsv: string; card_type: CardType | string; language_pair: Pair | string; rows_dropped?: number; pages?: number; page_kind?: string | null; created_at?: string | null };

export interface BatchStore {
  get(id: string): Promise<Batch | undefined>;
  put(batch: Batch): Promise<void>;
  list(): Promise<Batch[]>;
  delete(id: string): Promise<void>;
}

export const HISTORY_DAYS = 30;

export class BatchError extends Error {}

type LegacyEntry = Partial<Entry> & { german?: string; other?: string };
type StoredBatch = Omit<Batch, 'card_type' | 'language_pair' | 'entries'> & { card_type: string; language_pair: string; entries: LegacyEntry[] };

/** Brings a batch stored by an older version up to date: entries had german/other
 *  fields, and Q&A pages (a card type that no longer exists) are closed. */
export function upgradeBatch(stored: StoredBatch): Batch {
  const batch = stored as unknown as Batch;
  for (const entry of stored.entries) {
    if (entry.translation === undefined && entry.german !== undefined) { entry.translation = entry.german; delete entry.german; }
    if (entry.word === undefined && entry.other !== undefined) { entry.word = entry.other; delete entry.other; }
  }
  if (!isCardType(stored.card_type) || !isPair(stored.language_pair)) batch.closed = true;
  return batch;
}

export class MemoryBatchStore implements BatchStore {
  private batches = new Map<string, Batch>();
  async get(id: string) { const batch = this.batches.get(id); return batch && upgradeBatch(structuredClone(batch)); }
  async put(batch: Batch) { this.batches.set(batch.id, structuredClone(batch)); }
  async list() { return [...this.batches.values()].map((batch) => upgradeBatch(structuredClone(batch))); }
  async delete(id: string) { this.batches.delete(id); }
}

export class IndexedDbBatchStore implements BatchStore {
  private db: Promise<IDBDatabase>;

  constructor(name = 'wortkarten') {
    this.db = new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('batches', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  private async run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('batches', mode);
      const request = action(transaction.objectStore('batches'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async get(id: string) { const batch = await this.run<StoredBatch | undefined>('readonly', (store) => store.get(id)); return batch && upgradeBatch(batch); }
  async put(batch: Batch) { await this.run('readwrite', (store) => store.put(batch)); }
  async list() { return (await this.run<StoredBatch[]>('readonly', (store) => store.getAll())).map(upgradeBatch); }
  async delete(id: string) { await this.run('readwrite', (store) => store.delete(id)); }
}

// One change at a time, across tabs where the browser supports Web Locks: a
// double click (or two open tabs) must not run two addNotes for the same rows.
let localQueue: Promise<unknown> = Promise.resolve();
export function withLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request('wortkarten-batches', task) as Promise<T>;
  const run = localQueue.then(task, task);
  localQueue = run.catch(() => undefined);
  return run;
}

function duplicateColumns(duplicate: Duplicate): Pick<Entry, 'duplicate' | 'duplicate_note_id' | 'duplicate_note_fields'> {
  if (!duplicate) return { duplicate: false, duplicate_note_id: null, duplicate_note_fields: {} };
  if ('ambiguous' in duplicate) return { duplicate: true, duplicate_note_id: null, duplicate_note_fields: { ambiguous_matches: duplicate.matches } };
  return { duplicate: true, duplicate_note_id: duplicate.note_id, duplicate_note_fields: duplicate.fields };
}

const newId = () => crypto.randomUUID();

async function load(store: BatchStore, batchId: string): Promise<Batch> {
  const batch = await store.get(batchId);
  if (!batch) throw new BatchError('This page is no longer stored in this browser.');
  return batch;
}

/** Turns a scan (from the phone, or this PC) into a stored batch. Idempotent per scan id. */
export async function createBatch(store: BatchStore, scan: Scan, deckName: string, source: Batch['source']): Promise<Batch> {
  return withLock(async () => {
    const existing = await store.get(scan.id);
    if (existing) return existing;
    const cardType = scan.card_type, pair = scan.language_pair;
    if (!isCardType(cardType)) throw new CardError('This page was scanned as a question/answer page, which is no longer supported. Please scan it again.');
    if (!isPair(pair)) throw new CardError(`Unknown language pair '${pair}'. Please reload the page and scan again.`);
    const pairs = parseTsv(scan.tsv, pair);
    const batch: Batch = {
      id: scan.id,
      deck_name: deckName,
      card_type: cardType,
      language_pair: pair,
      status: 'preview',
      source,
      rows_dropped: scan.rows_dropped ?? 0,
      pages: scan.pages ?? 1,
      page_kind: isPageKind(scan.page_kind) ? scan.page_kind : null,
      created_at: scan.created_at || new Date().toISOString(),
      closed: false,
      entries: pairs.map(([translation, word]) => ({ id: newId(), translation, word, ...duplicateColumns(null), state: 'pending', anki_note_id: null })),
    };
    await store.put(batch);
    return batch;
  });
}

/** Re-reads the batch's deck in Anki: whether it still exists, and the duplicate
 *  flags of pending rows in both directions, so notes added or deleted in Anki
 *  during the review are reflected. */
export async function recheckBatch(store: BatchStore, anki: Anki, batchId: string): Promise<{ batch: Batch; deckAvailable: boolean }> {
  return withLock(async () => {
    const batch = await load(store, batchId);
    if (!batch.deck_name) return { batch, deckAvailable: false };
    const deckAvailable = await deckExists(anki, batch.deck_name);
    const pending = batch.entries.filter((entry) => entry.state === 'pending');
    if (deckAvailable && pending.length) {
      const duplicates = await findDuplicates(anki, batch.deck_name, pending.map((entry) => [entry.translation, entry.word]));
      pending.forEach((entry, index) => Object.assign(entry, duplicateColumns(duplicates[index])));
      await store.put(batch);
    }
    return { batch, deckAvailable };
  });
}

/** Moves a batch to another deck, while nothing of it has been added yet. */
export async function setBatchDeck(store: BatchStore, batchId: string, deckName: string): Promise<Batch> {
  return withLock(async () => {
    const batch = await load(store, batchId);
    if (batch.entries.some((entry) => entry.state !== 'pending')) throw new BatchError('Some cards of this page were already added, so its deck cannot change.');
    batch.deck_name = deckName;
    batch.entries.forEach((entry) => Object.assign(entry, duplicateColumns(null)));
    await store.put(batch);
    return batch;
  });
}

export async function closeBatch(store: BatchStore, batchId: string): Promise<void> {
  await withLock(async () => {
    const batch = await store.get(batchId);
    if (batch) { batch.closed = true; await store.put(batch); }
  });
}

export async function editEntry(store: BatchStore, anki: Anki, batchId: string, entryId: string, translation: string, word: string): Promise<Entry> {
  translation = translation.trim();
  word = word.trim();
  if (!translation || !word) throw new BatchError('Both sides of the card are required.');
  return withLock(async () => {
    const batch = await load(store, batchId);
    const entry = batch.entries.find((row) => row.id === entryId && row.state === 'pending');
    if (!entry) throw new BatchError('Editable preview card not found.');
    if (charCount(translation) > MAX_CELL_CHARS || charCount(word) > MAX_CELL_CHARS) throw new BatchError(`Each side of the card can be at most ${MAX_CELL_CHARS} characters.`);
    entry.translation = translation;
    entry.word = word;
    if (batch.deck_name) {
      try {
        Object.assign(entry, duplicateColumns((await findDuplicates(anki, batch.deck_name, [[translation, word]]))[0]));
      } catch { /* Anki unreachable: keep the old flag. Confirm re-checks duplicates anyway. */ }
    }
    await store.put(batch);
    return entry;
  });
}

function noteFor(batch: Batch, entry: Entry) {
  const names = pairNames(batch.language_pair);
  return {
    deckName: batch.deck_name,
    modelName: NOTE_MODEL.modelName,
    fields: {
      Word: escapeHtml(entry.word),
      Translation: escapeHtml(entry.translation),
      Language: names.learned,
      TranslationLanguage: names.translation,
      WortkartenID: entry.id,
    },
    tags: ['wortkarten', batch.language_pair],
    // Anki's own check compares only the first field, which would block
    // homonyms. The pair-level check above is the duplicate guard.
    options: { allowDuplicate: true },
  };
}

export async function confirmBatch(store: BatchStore, anki: Anki, batchId: string, entryIds: string[]): Promise<{ results: ConfirmResult[]; sync?: { ok: boolean; error: string | null } }> {
  const results = await withLock(() => addSelected(store, anki, batchId, entryIds));
  if (results.some((row) => row.status === 'added')) {
    // The notes are already in Anki: a failed sync never fails the confirm.
    return { results, sync: await syncToAnkiWeb(anki) };
  }
  return { results };
}

async function addSelected(store: BatchStore, anki: Anki, batchId: string, entryIds: string[]): Promise<ConfirmResult[]> {
  const batch = await load(store, batchId);
  const selectedIds = [...new Set(entryIds)];
  if (!selectedIds.length) throw new BatchError('Select at least one card.');
  const selected = batch.entries.filter((entry) => selectedIds.includes(entry.id));
  if (selected.length !== selectedIds.length) throw new BatchError('One or more selected cards do not belong to this page.');
  if (!batch.deck_name) throw new BatchError('Choose a deck for this page first.');
  if (!(await deckExists(anki, batch.deck_name))) throw new BatchError('The selected deck is no longer available in Anki.');
  await ensureNoteModel(anki);

  const results = new Map<string, ConfirmResult>();
  const markAdded = (entry: Entry, noteId: number) => {
    entry.state = 'added';
    entry.anki_note_id = noteId;
    results.set(entry.id, { id: entry.id, status: 'added', note_id: noteId });
  };
  // First reconcile stable ids. This handles a lost addNotes answer safely and
  // avoids treating our own earlier add as a foreign duplicate.
  const managed = await findManagedNotes(anki, batch.deck_name, selected.map((entry) => entry.id));
  let toAdd: Entry[] = [];
  for (const entry of selected) {
    const noteId = managed.get(entry.id);
    if (noteId !== undefined) markAdded(entry, noteId);
    else if (entry.duplicate) results.set(entry.id, { id: entry.id, status: 'duplicate', note_id: null });
    else toAdd.push(entry);
  }
  // Close the preview/confirm race: pairs that appeared in Anki since the
  // preview are flagged and skipped one by one; the rest are still added.
  if (toAdd.length) {
    const duplicates = await findDuplicates(anki, batch.deck_name, toAdd.map((entry) => [entry.translation, entry.word]));
    toAdd = toAdd.filter((entry, index) => {
      if (!duplicates[index]) return true;
      Object.assign(entry, duplicateColumns(duplicates[index]));
      results.set(entry.id, { id: entry.id, status: 'duplicate', note_id: null });
      return false;
    });
  }
  // Persist intent before addNotes. If the answer is lost, stable ids are
  // looked up in Anki before any retry, so no note is created twice.
  batch.status = 'adding';
  toAdd.forEach((entry) => { entry.state = 'adding'; });
  await store.put(batch);

  let added: unknown[] = [];
  if (toAdd.length) {
    try {
      const answer = await anki('addNotes', { notes: toAdd.map((entry) => noteFor(batch, entry)) }, 30_000);
      if (!Array.isArray(answer) || answer.length !== toAdd.length) throw new AnkiError('AnkiConnect returned an unexpected result for adding cards.');
      added = answer;
    } catch (caught) {
      // Uncertain whether Anki added them. The rows stay selectable: a retry
      // finds already-added notes by their WortkartenID first.
      batch.status = 'uncertain';
      toAdd.forEach((entry) => { entry.state = 'pending'; });
      await store.put(batch);
      throw caught;
    }
  }
  toAdd.forEach((entry, index) => {
    const noteId = added[index];
    if (noteId === null || noteId === undefined) {
      entry.state = 'failed';
      results.set(entry.id, { id: entry.id, status: 'duplicate_or_failed', note_id: null });
    } else {
      markAdded(entry, Number(noteId));
    }
  });
  batch.status = 'completed';
  await store.put(batch);
  return selected.map((entry) => results.get(entry.id)!);
}

/** Forgets pages older than HISTORY_DAYS. */
export async function pruneHistory(store: BatchStore, now = Date.now()): Promise<void> {
  const cutoff = now - HISTORY_DAYS * 24 * 60 * 60 * 1000;
  for (const batch of await store.list()) {
    if (Date.parse(batch.created_at) < cutoff) await store.delete(batch.id);
  }
}
