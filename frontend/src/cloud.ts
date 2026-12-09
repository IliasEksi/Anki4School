// The hosted service: extraction and the relay that brings phone scans to the
// PC tab. The site is served by the same service, so every call is same-origin.
import type { Pair } from './cards';
import type { Scan } from './batches';

const ACCESS_CODE_PREFIX = 'wk1-';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const PC_STORAGE = 'wortkarten-pc';
const PHONE_STORAGE = 'wortkarten-phone';

export type Session = { session_id: string; pc_secret: string; phone_secret: string };
export type PcConfig = { token: string; install: string; session: Session | null };
export type PhonePairing = { session_id: string; phone_secret: string };

export class CloudError extends Error {
  /** requestId: the service's X-Request-ID, which names this call's log record. */
  constructor(message: string, readonly status = 0, readonly requestId = '') { super(message); }
}

function read<T>(key: string): T | null {
  try { const value = localStorage.getItem(key); return value ? JSON.parse(value) as T : null; } catch { return null; }
}

function write(key: string, value: unknown) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
}

export const loadPcConfig = () => read<PcConfig>(PC_STORAGE);
export const savePcConfig = (config: PcConfig | null) => write(PC_STORAGE, config);
export const loadPhonePairing = () => read<PhonePairing>(PHONE_STORAGE);
export const savePhonePairing = (pairing: PhonePairing | null) => write(PHONE_STORAGE, pairing);

/** Decodes "wk1-" + base64url("<service URL> <token>"). Throws with a user-facing message. */
export function decodeAccessCode(code: string): { base: string; token: string } {
  code = code.replace(/\s+/g, ''); // tolerate line breaks from copy and paste
  if (!code.startsWith(ACCESS_CODE_PREFIX)) throw new CloudError('This is not a Wortkarten access code. It starts with wk1-.');
  const body = code.slice(ACCESS_CODE_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
  let text: string;
  try {
    const bytes = Uint8Array.from(atob(body + '='.repeat((4 - body.length % 4) % 4)), (char) => char.charCodeAt(0));
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new CloudError('The access code is damaged. Copy it again.');
  }
  const space = text.indexOf(' ');
  const url = space < 0 ? text : text.slice(0, space);
  const token = space < 0 ? '' : text.slice(space + 1);
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new CloudError('The access code is damaged. Copy it again.'); }
  if (!token || token.includes(' ') || !['https:', 'http:'].includes(parsed.protocol) || !parsed.hostname) throw new CloudError('The access code is damaged. Copy it again.');
  if (parsed.protocol !== 'https:' && !LOCAL_HOSTS.has(parsed.hostname)) throw new CloudError('The access code must point to an HTTPS service.');
  let base = url.replace(/\/+$/, '');
  if (base.endsWith('/extract')) base = base.slice(0, -'/extract'.length);
  return { base, token };
}

async function call(path: string, init: RequestInit, bearer: string, timeoutMs = 30_000): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${bearer}`);
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === 'TimeoutError') throw new CloudError('The Wortkarten service took too long to answer. Try again.', 504);
    throw new CloudError('Cannot reach the Wortkarten service. Check the internet connection.');
  }
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try { detail = (await response.json()).detail || detail; } catch { /* keep the status */ }
    if (response.status === 429 && !/page|minute/i.test(detail)) detail = 'Too many pages at once. Wait a minute and try again.';
    throw new CloudError(detail, response.status, response.headers.get('X-Request-ID') ?? '');
  }
  return response;
}

export async function whoami(token: string): Promise<string> {
  try {
    const answer = await (await call('/whoami', {}, token)).json();
    return String(answer.install || '');
  } catch (caught) {
    if (caught instanceof CloudError && caught.status === 401) throw new CloudError('The service did not accept this access code. Ask for a new one.', 401);
    throw caught;
  }
}

export async function createSession(token: string): Promise<Session> {
  return (await call('/api/sessions', { method: 'POST' }, token)).json();
}

export async function pollScans(session: Session): Promise<{ scans: Scan[]; phone_seen_at: string | null }> {
  return (await call(`/api/sessions/${session.session_id}/scans`, {}, session.pc_secret, 15_000)).json();
}

export async function ackScan(session: Session, scanId: string): Promise<void> {
  await call(`/api/sessions/${session.session_id}/scans/${scanId}`, { method: 'DELETE' }, session.pc_secret);
}

/** One upload of consecutive pages, in reading order; the model reads them
 *  together, works out what kind of page it is, and follows the instruction. */
export function scanForm(files: File[], pair: Pair, instructions = '') {
  const form = new FormData();
  for (const file of files) form.append('image', file);
  form.append('card_type', 'auto');
  form.append('language_pair', pair);
  if (instructions.trim()) form.append('instructions', instructions.trim());
  return form;
}

// The service gives the model 90 s, plus 15 s per extra page up to 180 s; leave room for the upload.
const EXTRACT_TIMEOUT_MS = 200_000;

/** A page photographed or chosen on the PC itself: no relay needed. */
export async function extractOnPc(token: string, files: File[], pair: Pair, instructions = ''): Promise<Scan> {
  const form = scanForm(files, pair, instructions);
  form.append('format', 'tsv');
  const answer = await (await call('/extract', { method: 'POST', body: form }, token, EXTRACT_TIMEOUT_MS)).json();
  if (typeof answer.tsv !== 'string') throw new CloudError('The extraction service returned an invalid response.');
  return { id: crypto.randomUUID().replace(/-/g, ''), tsv: answer.tsv, card_type: 'auto', language_pair: pair, rows_dropped: answer.rows_dropped ?? 0, pages: files.length, page_kind: answer.page_kind ?? null, created_at: new Date().toISOString() };
}

export async function uploadScan(pairing: PhonePairing, files: File[], pair: Pair, instructions = ''): Promise<{ scan_id: string; rows: number }> {
  return (await call(`/api/sessions/${pairing.session_id}/scans`, { method: 'POST', body: scanForm(files, pair, instructions) }, pairing.phone_secret, EXTRACT_TIMEOUT_MS)).json();
}

export async function sessionStatus(pairing: PhonePairing): Promise<{ pc_seen_at: string | null; install: string }> {
  return (await call(`/api/sessions/${pairing.session_id}/status`, {}, pairing.phone_secret, 15_000)).json();
}

/** The link the phone opens. The secret is in the fragment, which is never sent to a server. */
export const phoneLink = (session: Session) => `${window.location.origin}/phone#${session.session_id}.${session.phone_secret}`;

/** Reads (and removes from the address bar) a pairing from /phone#<session>.<secret>. */
export function takePairingFromUrl(): PhonePairing | null {
  const match = /^#([0-9a-f]{32})\.([A-Za-z0-9_-]{20,})$/.exec(window.location.hash);
  if (!match) return null;
  window.history.replaceState(null, '', window.location.pathname);
  return { session_id: match[1], phone_secret: match[2] };
}
