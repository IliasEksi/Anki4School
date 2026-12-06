// Review batches: one per scanned page, kept in the PC browser (IndexedDB) so
// a review survives a reload, and the confirm logic that adds them to Anki.
//
// Confirm is idempotent and retry-safe: every entry id is written to the note's
// WortkartenID field, and before adding, notes with those ids are looked up in
// Anki, so a lost addNotes answer never creates a note twice.
import { AnkiError, deckExists, ensureNoteModel, findDuplicates, findManagedNotes, syncToAnkiWeb, type Anki, type Duplicate } from './anki';
import { charCount, escapeHtml, LANGUAGE_COLUMNS, MAX_CELL_CHARS, NOTE_MODELS, parseTsv, type CardType, type Pair } from './cards';

export type EntryState = 'pending' | 'adding' | 'added' | 'failed';
export type Entry = {
  id: string;
  german: string;
  other: string;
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
  language_pair: Pair | '';
  // preview → adding → completed; uncertain when an addNotes answer was lost.
  status: 'preview' | 'adding' | 'uncertain' | 'completed';
  source: 'phone' | 'pc';
  rows_dropped: number;
  // How many page photos were read together; absent on batches from before multi-page scans.
  pages?: number;
  created_at: string;
  // Set when the user is done with the page (added or discarded it).
  closed: boolean;
  entries: Entry[];
};
export type ConfirmResult = { id: string; status: 'added' | 'duplicate' | 'duplicate_or_failed'; note_id: number | null };
export type Scan = { id: string; tsv: string; card_type: CardType; language_pair: Pair | ''; rows_dropped?: number; pages?: number; created_at?: string | null };

export interface BatchStore {
  get(id: string): Promise<Batch | undefined>;
  put(batch: Batch): Promise<void>;
  list(): Promise<Batch[]>;
  delete(id: string): Promise<void>;
}

export const HISTORY_DAYS = 30;

export class BatchError extends Error {}

export class MemoryBatchStore implements BatchStore {
  private batches = new Map<string, Batch>();
  async get(id: string) { const batch = this.batches.get(id); return batch && structuredClone(batch); }
  async put(batch: Batch) { this.batches.set(batch.id, structuredClone(batch)); }
  async list() { return [...this.batches.values()].map((batch) => structuredClone(batch)); }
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

  get(id: string) { return this.run<Batch | undefined>('readonly', (store) => store.get(id)); }
  async put(batch: Batch) { await this.run('readwrite', (store) => store.put(batch)); }
  list() { return this.run<Batch[]>('readonly', (store) => store.getAll()); }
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
    const pairs = parseTsv(scan.tsv, scan.language_pair, scan.card_type);
    const batch: Batch = {
      id: scan.id,
      deck_name: deckName,
      card_type: scan.card_type,
      language_pair: scan.card_type === 'qa' ? '' : scan.language_pair,
      status: 'preview',
      source,
      rows_dropped: scan.rows_dropped ?? 0,
      pages: scan.pages ?? 1,
      created_at: scan.created_at || new Date().toISOString(),
      closed: false,
      entries: pairs.map(([german, other]) => ({ id: newId(), german, other, ...duplicateColumns(null), state: 'pending', anki_note_id: null })),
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
      const duplicates = await findDuplicates(anki, batch.deck_name, batch.language_pair, pending.map((entry) => [entry.german, entry.other]), batch.card_type);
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

export async function editEntry(store: BatchStore, anki: Anki, batchId: string, entryId: string, german: string, other: string): Promise<Entry> {
  german = german.trim();
  other = other.trim();
  if (!german || !other) throw new BatchError('Both sides of the card are required.');
  return withLock(async () => {
    const batch = await load(store, batchId);
    const entry = batch.entries.find((row) => row.id === entryId && row.state === 'pending');
    if (!entry) throw new BatchError('Editable preview card not found.');
    const maxCell = MAX_CELL_CHARS[batch.card_type];
    if (charCount(german) > maxCell || charCount(other) > maxCell) throw new BatchError(`Each side of the card can be at most ${maxCell} characters.`);
    entry.german = german;
    entry.other = other;
    if (batch.deck_name) {
      try {
        Object.assign(entry, duplicateColumns((await findDuplicates(anki, batch.deck_name, batch.language_pair, [[german, other]], batch.card_type))[0]));
      } catch { /* Anki unreachable: keep the old flag. Confirm re-checks duplicates anyway. */ }
    }
    await store.put(batch);
    return entry;
  });
}

function noteFor(batch: Batch, entry: Entry) {
  const tags = batch.card_type === 'qa' ? ['wortkarten', 'qa'] : ['wortkarten', batch.language_pair];
  let fields: Record<string, string>;
  if (batch.card_type === 'qa') {
    fields = { Front: escapeHtml(entry.german), Back: escapeHtml(entry.other), WortkartenID: entry.id };
  } else {
    const otherField = LANGUAGE_COLUMNS[batch.language_pair as Pair];
    fields = { German: escapeHtml(entry.german), English: '', French: '', LanguagePair: otherField, WortkartenID: entry.id };
    fields[otherField] = escapeHtml(entry.other);
  }
  return {
    deckName: batch.deck_name,
    modelName: NOTE_MODELS[batch.card_type].modelName,
    fields,
    tags,
    // Anki's own check compares only the first field (German), which would
    // block homonyms and the same word in en-de and fr-de. The pair-level
    // check above is the duplicate guard.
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
  await ensureNoteModel(anki, batch.card_type);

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
    const duplicates = await findDuplicates(anki, batch.deck_name, batch.language_pair, toAdd.map((entry) => [entry.german, entry.other]), batch.card_type);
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
