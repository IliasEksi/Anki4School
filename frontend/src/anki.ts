// AnkiConnect, reached directly from the PC's browser tab. Browsers treat
// http://127.0.0.1 as a secure origin, so the HTTPS page may call it; AnkiConnect
// itself only answers origins the user allowed through requestPermission.
// Chrome/Edge additionally gate calls to loopback behind the Local Network
// Access permission ("loopback-network"): post() declares the fetch's target
// address space, and loopbackAccessState()/requestLoopbackAccess() gate on the
// permission before any request is fired.
import { ankiQuote, NOTE_MODEL, normalize } from './cards';

export const ANKI_URL = 'http://127.0.0.1:8765';
const API_KEY_STORAGE = 'wortkarten-anki-key';
export const UNREACHABLE = 'Cannot reach Anki on this PC. Open Anki Desktop with the AnkiConnect add-on, and allow this site if the browser asks about devices on your network.';

export type Anki = (action: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
export type Deck = { id: number; name: string };
export type DuplicateMatch = { note_id: number; fields: Record<string, string> };
export type Duplicate = DuplicateMatch | { ambiguous: true; matches: DuplicateMatch[] } | null;

export class AnkiError extends Error {
  constructor(message: string, readonly unreachable = false) { super(message); }
}

export function ankiApiKey(): string {
  try { return localStorage.getItem(API_KEY_STORAGE) || ''; } catch { return ''; }
}

export function setAnkiApiKey(key: string) {
  try { if (key) localStorage.setItem(API_KEY_STORAGE, key); else localStorage.removeItem(API_KEY_STORAGE); } catch { /* private mode */ }
}

// RequestInit plus the newer targetAddressSpace option (not yet in TS's DOM
// lib). 127.0.0.1 is in the "loopback" address space ("local" means private
// IPs/.local); declaring the matching space lets Chrome/Edge allow the call
// over HTTP once local network access is granted.
type AnkiFetchInit = RequestInit & { targetAddressSpace?: 'loopback' | 'local' | 'private' | 'public' };

async function post(body: Record<string, unknown>, timeoutMs: number): Promise<{ result?: unknown; error?: unknown }> {
  // Every path to Anki goes through here (deck polls, duplicate rechecks, adds),
  // so gate here: without loopback access Chrome only logs blocked requests.
  const access = await loopbackAccessState();
  if (access === 'prompt' || access === 'denied') throw new AnkiError(UNREACHABLE, true);
  let response: Response;
  try {
    // A text/plain body keeps this a "simple" request: no CORS preflight.
    const init: AnkiFetchInit = {
      method: 'POST',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      targetAddressSpace: 'loopback',
    };
    response = await fetch(ANKI_URL, init);
  } catch {
    throw new AnkiError(UNREACHABLE, true);
  }
  let payload: unknown;
  try { payload = await response.json(); } catch { throw new AnkiError('AnkiConnect error: invalid response'); }
  if (!payload || typeof payload !== 'object') throw new AnkiError('AnkiConnect error: invalid response');
  return payload as { result?: unknown; error?: unknown };
}

export const ankiRequest: Anki = async (action, params = {}, timeoutMs = 5000) => {
  const key = ankiApiKey();
  const payload = await post({ action, version: 6, params, ...(key ? { key } : {}) }, timeoutMs);
  if (payload.error !== null && payload.error !== undefined) throw new AnkiError(`AnkiConnect error: ${String(payload.error)}`);
  return payload.result;
};

export type LoopbackAccess = PermissionState | 'unsupported';

// Permissions.request is Chrome-only and not in TS's DOM lib.
type ChromePermissions = Permissions & { request?(descriptor: PermissionDescriptor): Promise<PermissionStatus> };

// Chrome 145+ split Local Network Access into granular permissions and
// "loopback-network" is the one covering 127.0.0.1; "local-network-access" is
// the older alias (Chrome 142-144). Unknown names reject, so try both.
const LOOPBACK_PERMISSION_NAMES = ['loopback-network', 'local-network-access'];

async function queryLoopbackAccess(permissions: ChromePermissions): Promise<LoopbackAccess> {
  for (const name of LOOPBACK_PERMISSION_NAMES) {
    try { return (await permissions.query({ name: name as PermissionName })).state; } catch { /* name unknown in this browser version */ }
  }
  return 'unsupported';
}

/** Loopback permission state without prompting. 'unsupported' means the
 *  browser does not gate local network requests (Firefox, Safari, old Chrome). */
export async function loopbackAccessState(): Promise<LoopbackAccess> {
  const permissions = (navigator as Navigator & { permissions?: ChromePermissions }).permissions;
  if (!permissions?.query) return 'unsupported';
  return queryLoopbackAccess(permissions);
}

/** Chrome and Edge block a website's requests to 127.0.0.1 until the user
 *  grants loopback access. Call this from a user gesture (a button click) so
 *  the browser shows its prompt; never fire the first request on page load. */
export async function requestLoopbackAccess(): Promise<LoopbackAccess> {
  const permissions = (navigator as Navigator & { permissions?: ChromePermissions }).permissions;
  if (!permissions?.query || !permissions.request) return 'unsupported';
  if ((await queryLoopbackAccess(permissions)) !== 'prompt') return queryLoopbackAccess(permissions);
  for (const name of LOOPBACK_PERMISSION_NAMES) {
    try { await permissions.request({ name: name as PermissionName }); break; } catch { /* try the next name; also fails without a gesture */ }
  }
  return queryLoopbackAccess(permissions);
}

export type Permission = { permission: 'granted' | 'denied'; requireApikey?: boolean; version?: number };

/** Asks AnkiConnect to allow this site. Anki shows a dialog the first time; the
 *  answer is remembered, so later calls return at once. */
export async function requestPermission(): Promise<Permission> {
  // The response waits until the user answers Anki's dialog.
  const payload = await post({ action: 'requestPermission', version: 6 }, 120_000);
  const result = payload.result as Permission | undefined;
  if (!result || (result.permission !== 'granted' && result.permission !== 'denied')) throw new AnkiError('AnkiConnect error: invalid permission answer');
  return result;
}

export async function listDecks(anki: Anki): Promise<Deck[]> {
  const result = await anki('deckNamesAndIds');
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new AnkiError('AnkiConnect returned an invalid deck list.');
  return Object.entries(result as Record<string, number>).map(([name, id]) => ({ id: Number(id), name })).sort((a, b) => a.name.localeCompare(b.name));
}

export async function deckExists(anki: Anki, deckName: string): Promise<boolean> {
  return (await listDecks(anki)).some((deck) => deck.name === deckName);
}

/** Creates a deck and returns the name Anki uses: names are case-insensitive,
 *  so "spanish" may return the existing "Spanish" deck. */
export async function createDeck(anki: Anki, name: string): Promise<Deck> {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (!clean) throw new AnkiError('Deck name cannot be blank.');
  const id = Number(await anki('createDeck', { deck: clean }));
  const existing = (await listDecks(anki)).find((deck) => deck.id === id);
  return { id, name: existing?.name ?? clean };
}

export async function ensureNoteModel(anki: Anki): Promise<void> {
  const spec = NOTE_MODEL;
  const models = await anki('modelNames');
  if (!Array.isArray(models)) throw new AnkiError('AnkiConnect returned an invalid note-model list.');
  if (models.includes(spec.modelName)) {
    const fields = await anki('modelFieldNames', { modelName: spec.modelName });
    if (JSON.stringify(fields) !== JSON.stringify(spec.inOrderFields)) {
      throw new AnkiError(`The Anki note type '${spec.modelName}' exists with incompatible fields. Rename or repair it in Anki before adding cards.`);
    }
    return;
  }
  await anki('createModel', { ...spec, inOrderFields: [...spec.inOrderFields], cardTemplates: [...spec.cardTemplates] });
}

type NoteInfo = { noteId: number; fields?: Record<string, { value?: string } | string> };

function fieldValues(note: NoteInfo): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(note.fields ?? {})) {
    values[name.toLowerCase()] = typeof value === 'object' && value !== null ? String(value.value ?? '') : String(value);
  }
  return values;
}

async function notesInfo(anki: Anki, query: string): Promise<NoteInfo[]> {
  const ids = await anki('findNotes', { query });
  if (!Array.isArray(ids)) throw new AnkiError('AnkiConnect returned an invalid note search result.');
  if (!ids.length) return [];
  const infos = await anki('notesInfo', { notes: ids }, 30_000);
  if (!Array.isArray(infos)) throw new AnkiError('AnkiConnect returned invalid note details.');
  return infos as NoteInfo[];
}

/** For each [translation, word] pair, the existing note in the deck holding
 *  exactly that pair. Anki's own duplicate check compares only the first field,
 *  which would flag homonyms and the same word learned from two languages.
 *  Notes of other types (such as the older Wortkarten Vocabulary with its
 *  German/English/French fields) match when both strings are in any field. */
export async function findDuplicates(anki: Anki, deckName: string, pairs: [string, string][]): Promise<Duplicate[]> {
  const infos = await notesInfo(anki, `deck:"${ankiQuote(deckName)}"`);
  if (!infos.length) return pairs.map(() => null);
  const [firstField, otherField] = ['translation', 'word'];
  const notes = infos.map((note) => {
    const values = fieldValues(note);
    return { note, values, first: normalize(values[firstField] ?? ''), other: normalize(values[otherField] ?? ''), all: new Set(Object.values(values).filter(Boolean).map(normalize)) };
  });
  return pairs.map(([translation, word]) => {
    const wantFirst = normalize(translation);
    const wantOther = normalize(word);
    const matches: DuplicateMatch[] = [];
    for (const { note, values, first, other: second, all } of notes) {
      // For foreign note types, compare the exact pair in any fields, but only
      // when both strings are present. This is conservative, not semantic.
      if ((first === wantFirst && second === wantOther) || (all.has(wantFirst) && all.has(wantOther))) {
        const fields = Object.fromEntries(Object.entries(values).filter(([name]) => name !== 'wortkartenid'));
        matches.push({ note_id: note.noteId, fields });
      }
    }
    return matches.length === 1 ? matches[0] : matches.length ? { ambiguous: true as const, matches } : null;
  });
}

/** {stable id → note id} for notes this site already added, in one query. */
export async function findManagedNotes(anki: Anki, deckName: string, stableIds: string[]): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  if (!stableIds.length) return found;
  const terms = stableIds.map((id) => `WortkartenID:"${ankiQuote(id)}"`).join(' OR ');
  const wanted = new Set(stableIds);
  for (const note of await notesInfo(anki, `deck:"${ankiQuote(deckName)}" (${terms})`)) {
    const value = fieldValues(note).wortkartenid ?? '';
    if (!wanted.has(value)) continue;
    if (found.has(value)) throw new AnkiError('Multiple Anki notes have this card ID. Resolve the duplicate in Anki before retrying.');
    found.set(value, Number(note.noteId));
  }
  return found;
}

/** Pushes new notes to AnkiWeb so the phone only needs its own sync. Best effort. */
export async function syncToAnkiWeb(anki: Anki): Promise<{ ok: boolean; error: string | null }> {
  try {
    await anki('sync', {}, 60_000);
    return { ok: true, error: null };
  } catch (caught) {
    return { ok: false, error: caught instanceof Error ? caught.message : String(caught) };
  }
}
