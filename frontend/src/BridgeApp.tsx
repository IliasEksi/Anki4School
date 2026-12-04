import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { preparePhoto } from './photo';
import { ArrowLeft, BookOpen, Camera, Check, ChevronDown, CircleAlert, ImageUp, LoaderCircle, Plus, RefreshCw, ScanLine, Settings, ShieldCheck, X } from 'lucide-react';

type Deck = { id: number; name: string };
type Pair = 'en-de' | 'fr-de';
// vocabulary: word pairs from a vocabulary list. qa: question/answer cards from
// a textbook page; for those, an entry's german/other are the question/answer.
type CardType = 'vocabulary' | 'qa';
// One switch on the scan screen covers both the card type and the language pair.
type Mode = Pair | 'qa';
type Entry = {
  id: string;
  german: string;
  other: string;
  language_pair: Pair | '';
  duplicate: boolean;
  duplicate_note_id: number | null;
  duplicate_note_fields: Record<string, string>;
  state: 'pending' | 'adding' | 'added' | 'failed' | 'duplicate_or_failed';
};
type ConfirmResult = { id: string; status: 'added' | 'duplicate' | 'duplicate_or_failed'; note_id: number | null };
type Batch = { id: string; deck_name: string; card_type: CardType; language_pair: Pair | ''; entries: Entry[] };
type BridgeSettings = { configured: boolean; service_host: string; install_name: string; lan_access: boolean; token_storage: '' | 'keyring' | 'file' };
type Status = BridgeSettings & { anki: 'connected' | 'unavailable'; anki_error: string | null; anki_version: number | null; bridge_hosts: string[]; bridge_port: number };
type RequestFn = (path: string, init?: RequestInit) => Promise<Response>;

const API = (window as Window & { WORTKARTEN_API_URL?: string }).WORTKARTEN_API_URL || (window.location.port === '5173' ? `http://${window.location.hostname}:8000` : window.location.origin);
// Settings can only be changed on the PC itself; the bridge enforces this too.
const ON_PC = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
const pairName = (pair: string) => pair === 'fr-de' ? 'French' : 'English';
const DECK_KEY = 'wortkarten-deck-name';
const PAIR_KEY = 'wortkarten-language-pair';
const CARD_TYPE_KEY = 'wortkarten-card-type';
const POLL_MS = 5000;
const MODES: { mode: Mode; label: string; detail: string }[] = [
  { mode: 'en-de', label: 'English', detail: '↔ German' },
  { mode: 'fr-de', label: 'French', detail: '↔ German' },
  { mode: 'qa', label: 'Textbook', detail: 'Q&A cards' },
];

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

function stored(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function store(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* private mode: just don't remember */ }
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function phoneUrls(status: Status) {
  return status.bridge_hosts.map((host) => `http://${host}:${status.bridge_port}`);
}

function PhoneLink({ urls }: { urls: string[] }) {
  const [image, setImage] = useState('');
  const url = urls[0];
  useEffect(() => {
    let current = true;
    QRCode.toDataURL(url, { margin: 1, width: 360, errorCorrectionLevel: 'M', color: { dark: '#202820', light: '#ffffff' } })
      .then((data) => { if (current) setImage(data); })
      .catch(() => { if (current) setImage(''); });
    return () => { current = false; };
  }, [url]);
  return <div className="phone-link">
    {image && <img className="phone-qr" src={image} alt={`QR code for ${url}`} width={132} height={132}/>}
    <div>
      <b>Open on your phone</b>
      <small>Point the phone camera at the code, or type:</small>
      <small className="mono">{urls.join(' · ')}</small>
    </div>
  </div>;
}

function SetupCard({ settings, request, onChanged, onClose }: { settings: Status; request: RequestFn; onChanged: () => Promise<void>; onClose?: () => void }) {
  const [code, setCode] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');

  async function save(body: { access_code?: string; lan_access?: boolean }) {
    setSaving(true); setProblem('');
    try {
      await request('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      setCode('');
      await onChanged();
    } catch (caught) { setProblem(message(caught)); }
    finally { setSaving(false); }
  }

  const storage = settings.token_storage === 'file' ? 'Saved in a private file on this PC (no system credential store found).' : 'Saved in the system credential store.';
  const urls = phoneUrls(settings);
  return <section className="panel">
    <div className="panel-head">
      <h1>{settings.configured ? 'Settings' : 'Connect this PC'}</h1>
      {onClose && <button className="icon-button" aria-label="Close settings" onClick={onClose}><X size={20}/></button>}
    </div>

    {settings.configured
      ? <div className="info-row"><ShieldCheck size={18}/><div><b>Connected{settings.install_name ? ` as “${settings.install_name}”` : ''}</b><small>{settings.service_host} · {storage}</small></div></div>
      : <p className="muted">Enter the access code you were given. You only need to do this once.</p>}

    <label className="field-label" htmlFor="access-code">{settings.configured ? 'Replace access code' : 'Access code'}</label>
    <div className="inline-form">
      <input id="access-code" type="password" autoComplete="off" spellCheck={false} value={code} placeholder="wk1-…" onChange={(event) => setCode(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && code.trim()) void save({ access_code: code }); }}/>
      <button className="button-secondary" onClick={() => void save({ access_code: code })} disabled={saving || !code.trim()}>{saving ? <LoaderCircle size={16} className="spin"/> : 'Save'}</button>
    </div>

    <label className="check-row">
      <input type="checkbox" checked={settings.lan_access} disabled={saving} onChange={(event) => void save({ lan_access: event.target.checked })}/>
      <span><b>Let phones on this network connect</b><small>There is no sign-in: any device that can reach this PC can add cards. Use only at home or on your own hotspot, never on public Wi-Fi.</small></span>
    </label>
    {settings.lan_access && urls.length > 0 && <PhoneLink urls={urls}/>}

    <p className="muted small">Needs Anki Desktop with the AnkiConnect add-on running on this PC.</p>
    {problem && <div className="alert alert-error"><CircleAlert size={16}/><span>{problem}</span></div>}
  </section>;
}

export default function BridgeApp() {
  const [decks, setDecks] = useState<Deck[]>([]);
  const [deckName, setDeckName] = useState('');
  const [cardType, setCardType] = useState<CardType>(() => stored(CARD_TYPE_KEY) === 'qa' ? 'qa' : 'vocabulary');
  const [languagePair, setLanguagePair] = useState<Pair>(() => stored(PAIR_KEY) === 'fr-de' ? 'fr-de' : 'en-de');
  const mode: Mode = cardType === 'qa' ? 'qa' : languagePair;
  const [file, setFile] = useState<File | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [photoWarning, setPhotoWarning] = useState('');
  const photoChoice = useRef(0);
  const [previewUrl, setPreviewUrl] = useState('');
  const [batch, setBatch] = useState<Batch | null>(null);
  const [includeIds, setIncludeIds] = useState<string[]>([]);
  const [status, setStatus] = useState<Status | null>(null);
  // False until the first status check answers, so the page doesn't flash the
  // scan screen before switching to setup.
  const [loaded, setLoaded] = useState(false);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [newDeck, setNewDeck] = useState('');
  const [createDeckMode, setCreateDeckMode] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const cameraInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);
  // Edits save on blur; confirm waits for these so it never adds stale text.
  const pendingSaves = useRef(new Set<Promise<void>>());
  const selectedCount = includeIds.length;
  const duplicateCount = batch?.entries.filter((entry) => entry.duplicate).length || 0;
  const addedCount = batch?.entries.filter((entry) => entry.state === 'added').length || 0;

  const [deckMissing, setDeckMissing] = useState(false);
  const deckNameRef = useRef(deckName);
  deckNameRef.current = deckName;
  const batchRef = useRef(batch);
  batchRef.current = batch;
  const decksLoaded = useRef(false);
  const refreshInFlight = useRef<Promise<void> | null>(null);

  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    const sync = () => {
      if (document.visibilityState !== 'visible') return;
      void refresh(true);
      const current = batchRef.current;
      if (current?.entries.some((entry) => entry.state === 'pending')) void recheckBatch(current.id);
    };
    // The deck list is cheap to read, so it is also polled; the review's
    // duplicate check reads the whole deck, so it runs on focus only.
    const poll = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh(true); }, POLL_MS);
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', sync);
    return () => { window.clearInterval(poll); window.removeEventListener('focus', sync); document.removeEventListener('visibilitychange', sync); };
  }, []);
  useEffect(() => {
    if (!file) { setPreviewUrl(''); return; }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    let response: Response;
    try { response = await fetch(`${API}${path}`, { ...init, headers }); }
    catch { throw new Error(`Can't reach the PC bridge at ${API}. Check that the PC and phone are on the same network and the bridge is running.`); }
    if (!response.ok) {
      let detail = `Request failed (${response.status})`;
      try { detail = (await response.json()).detail || detail; } catch { /* keep status fallback */ }
      throw new Error(detail);
    }
    return response;
  }

  // Anki can change behind the page's back (decks deleted, renamed or added,
  // Anki closed), so the page re-reads it when it regains focus and, while
  // visible, every few seconds. Background refreshes are silent: they don't
  // clear or raise connection errors, only report a deck that disappeared.
  async function refresh(silent = false) {
    if (refreshInFlight.current) { if (silent) return; await refreshInFlight.current; }
    const run = (async () => {
      if (!silent) { setError(''); setRefreshing(true); }
      try {
        const [statusResult, decksResult] = await Promise.allSettled([request('/api/status'), request('/api/decks')]);
        let fetchedStatus: Status | null = null;
        if (statusResult.status === 'fulfilled') {
          fetchedStatus = await statusResult.value.json();
          setStatus(fetchedStatus);
        }
        else { if (!silent) setError(message(statusResult.reason)); setStatus(null); }
        if (decksResult.status === 'fulfilled') {
          const nextDecks: Deck[] = await decksResult.value.json();
          nextDecks.sort((a, b) => a.name.localeCompare(b.name));
          setDecks(nextDecks);
          applyDeckList(nextDecks);
        } else if (statusResult.status === 'fulfilled') {
          if (fetchedStatus?.anki === 'connected' && !silent) setError(message(decksResult.reason));
          setDecks([]);
        }
      } finally { if (!silent) setRefreshing(false); setLoaded(true); }
    })();
    refreshInFlight.current = run;
    try { await run; } finally { if (refreshInFlight.current === run) refreshInFlight.current = null; }
  }

  // Keeps the chosen deck if it still exists. Only the first list picks a deck
  // by itself; later, a deck that vanished clears the choice instead of
  // silently switching to another deck the cards would then go to.
  function applyDeckList(nextDecks: Deck[]) {
    const has = (name: string | null) => Boolean(name) && nextDecks.some((deck) => deck.name === name);
    const current = deckNameRef.current;
    const reviewing = batchRef.current;
    if (reviewing) setDeckMissing(!has(reviewing.deck_name));
    if (!decksLoaded.current) {
      decksLoaded.current = true;
      const saved = stored(DECK_KEY);
      setDeckName(has(current) ? current : has(saved) ? saved! : nextDecks[0]?.name || '');
    } else if (current && !has(current)) {
      setDeckName('');
      // The review screen shows its own warning for its deck.
      if (!reviewing) setError(`The deck “${current}” no longer exists in Anki. Choose another deck.`);
    }
  }

  async function recheckBatch(batchId: string) {
    try {
      const fresh: Batch & { deck_available: boolean } = await (await request(`/api/batches/${batchId}/recheck`, { method: 'POST' })).json();
      const flags = new Map(fresh.entries.map((entry) => [entry.id, entry]));
      // Take only the duplicate flags: the text may hold an edit not saved yet.
      setBatch((current) => current?.id === batchId ? {
        ...current,
        entries: current.entries.map((entry) => {
          const update = flags.get(entry.id);
          return update && entry.state === 'pending' ? { ...entry, duplicate: update.duplicate, duplicate_note_id: update.duplicate_note_id, duplicate_note_fields: update.duplicate_note_fields } : entry;
        }),
      } : current);
      const nowDuplicate = new Set(fresh.entries.filter((entry) => entry.duplicate).map((entry) => entry.id));
      setIncludeIds((current) => current.filter((id) => !nowDuplicate.has(id)));
      setDeckMissing(!fresh.deck_available);
    } catch { /* Anki unreachable: the status pill shows it; confirm re-checks anyway */ }
  }

  async function recreateDeck(name: string) {
    setBusy(true); setError('');
    try {
      await request('/api/decks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      if (batchRef.current) await recheckBatch(batchRef.current.id);
      await refresh(true);
    } catch (caught) { setError(message(caught)); }
    finally { setBusy(false); }
  }

  async function chooseFile(value?: File) {
    const choice = ++photoChoice.current;
    setError(''); setNotice(''); setBatch(null); setIncludeIds([]); setFile(null); setPhotoWarning(''); setConsent(false); setConfirming(false); setDeckMissing(false);
    if (!value) { setPreparing(false); return; }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(value.type)) { setPreparing(false); setError('Choose a JPG, PNG or WebP image.'); return; }
    setPreparing(true);
    const prepared = await preparePhoto(value);
    if (choice !== photoChoice.current) return; // another photo was chosen meanwhile
    setFile(prepared.file); setPhotoWarning(prepared.warning); setPreparing(false);
  }

  function chooseDeck(name: string) {
    setDeckName(name); store(DECK_KEY, name);
  }

  function chooseMode(next: Mode) {
    const nextType: CardType = next === 'qa' ? 'qa' : 'vocabulary';
    setCardType(nextType); store(CARD_TYPE_KEY, nextType);
    if (next !== 'qa') { setLanguagePair(next); store(PAIR_KEY, next); }
  }

  async function createDeck() {
    if (!newDeck.trim()) return;
    setBusy(true); setError('');
    try {
      const response = await request('/api/decks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: newDeck.trim() }) });
      const deck: Deck = await response.json();
      // The name may already exist (Anki returns that deck), and "A::B" also
      // creates "A", so re-read the list rather than appending to it.
      chooseDeck(deck.name); setCreateDeckMode(false); setNewDeck('');
      setDecks((current) => current.some((existing) => existing.id === deck.id) ? current : [...current, deck].sort((a, b) => a.name.localeCompare(b.name)));
      await refresh(true);
    } catch (caught) { setError(message(caught)); }
    finally { setBusy(false); }
  }

  async function scanPage() {
    if (!file || !deckName || !consent) return;
    setBusy(true); setError(''); setNotice(''); setBatch(null); setIncludeIds([]);
    const form = new FormData();
    form.append('image', file); form.append('deck_name', deckName); form.append('card_type', cardType); form.append('consent', 'true');
    if (cardType === 'vocabulary') form.append('language_pair', languagePair);
    try {
      const response = await request('/api/scans', { method: 'POST', body: form });
      const found: Batch = await response.json();
      setBatch(found);
      setIncludeIds(found.entries.filter((entry) => !entry.duplicate).map((entry) => entry.id));
      setFile(null); setConsent(false); setDeckMissing(false);
      window.scrollTo({ top: 0 });
    } catch (caught) {
      setError(message(caught));
      // E.g. the deck was deleted in Anki: bring the list up to date.
      void refresh(true);
    }
    finally { setBusy(false); }
  }

  function updateEntry(id: string, field: 'german' | 'other', value: string) {
    setBatch((current) => current ? { ...current, entries: current.entries.map((entry) => entry.id === id ? { ...entry, [field]: value } : entry) } : current);
  }

  async function reloadBatch(batchId: string) {
    try {
      const fresh: Batch = await (await request(`/api/batches/${batchId}`)).json();
      setBatch((current) => current?.id === batchId ? { ...current, entries: fresh.entries } : current);
    } catch { /* keep the error from the failed save */ }
  }

  function saveEdit(entry: Entry) {
    if (!batch) return;
    const batchId = batch.id;
    const task = (async () => {
      try {
        const response = await request(`/api/batches/${batchId}/entries/${entry.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ german: entry.german, other: entry.other }) });
        const saved: Entry = await response.json();
        setBatch((current) => current ? { ...current, entries: current.entries.map((row) => row.id === saved.id ? saved : row) } : current);
        if (saved.duplicate) setIncludeIds((current) => current.filter((id) => id !== saved.id));
      } catch (caught) {
        setError(message(caught));
        await reloadBatch(batchId);
      }
    })();
    pendingSaves.current.add(task);
    void task.finally(() => pendingSaves.current.delete(task));
  }

  function toggleEntry(entry: Entry) {
    if (entry.duplicate || entry.state !== 'pending') return;
    setConfirming(false);
    setIncludeIds((current) => current.includes(entry.id) ? current.filter((id) => id !== entry.id) : [...current, entry.id]);
  }

  async function confirmAdd() {
    if (!batch || !includeIds.length) return;
    setAdding(true); setError(''); setNotice('');
    try {
      await Promise.allSettled([...pendingSaves.current]);
      const response = await request(`/api/batches/${batch.id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entry_ids: includeIds }) });
      const result: { results: ConfirmResult[]; sync?: { ok: boolean; error: string | null } } = await response.json();
      const syncNote = !result.sync ? '' : result.sync.ok
        ? ' Synced to AnkiWeb, so just sync on your phone.'
        : ` Couldn't sync to AnkiWeb (${result.sync.error || 'unknown error'}); sync in Anki on the PC.`;
      const count = (outcome: ConfirmResult['status']) => result.results.filter((row) => row.status === outcome).length;
      const added = count('added');
      const rejected = count('duplicate_or_failed');
      const nowDuplicate = count('duplicate');
      setBatch((current) => current ? {
        ...current,
        entries: current.entries.map((entry) => {
          const outcome = result.results.find((row) => row.id === entry.id);
          if (outcome?.status === 'added') return { ...entry, state: 'added' };
          if (outcome?.status === 'duplicate_or_failed') return { ...entry, state: 'failed' };
          if (outcome?.status === 'duplicate') return { ...entry, duplicate: true };
          return entry;
        }),
      } : current);
      setNotice(`Added ${plural(added, 'note')} to “${batch.deck_name}”.${nowDuplicate ? ` ${nowDuplicate} skipped (already in deck).` : ''}${rejected ? ` ${rejected} rejected by Anki.` : ''}${syncNote}`);
      setConfirming(false); setIncludeIds([]); await refresh();
    } catch (caught) {
      setError(message(caught)); setConfirming(false);
      await recheckBatch(batch.id);
    }
    finally { setAdding(false); }
  }

  const ankiConnected = status?.anki === 'connected';
  const canScan = Boolean(file && deckName && consent && status?.configured && ankiConnected);
  const needsSetup = Boolean(status && !status.configured);
  const showSetup = Boolean(ON_PC && status && (needsSetup || showSettings));

  const banner = (error || notice) && <div className={`alert ${error ? 'alert-error' : 'alert-success'}`} role="status">
    {error ? <CircleAlert size={16}/> : <Check size={16}/>}
    <span>{error || notice}</span>
    <button className="alert-close" onClick={() => { setError(''); setNotice(''); }} aria-label="Dismiss"><X size={16}/></button>
  </div>;

  function scanView() {
    const urls = status ? phoneUrls(status) : [];
    return <section className="scan">
      {status && !ankiConnected && <div className="alert alert-warning"><CircleAlert size={16}/><span>{status.anki_error || 'Anki is not reachable. Start Anki Desktop with AnkiConnect on the PC, then tap refresh.'}</span></div>}

      <input ref={cameraInput} className="hidden-input" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={(event) => { void chooseFile(event.target.files?.[0]); event.target.value = ''; }}/>
      <input ref={galleryInput} className="hidden-input" type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => { void chooseFile(event.target.files?.[0]); event.target.value = ''; }}/>
      {preparing
        ? <div className="photo photo-preparing" role="status"><LoaderCircle size={28} className="spin"/><span>Preparing the photo…</span></div>
        : previewUrl
        ? <div className="photo photo-selected">
            <img src={previewUrl} alt="Selected workbook page"/>
            <button className="photo-remove" onClick={() => void chooseFile()} disabled={busy} aria-label="Remove photo"><X size={18}/></button>
          </div>
        : <div className="photo-empty" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void chooseFile(event.dataTransfer.files[0]); }}>
            <button className="photo" onClick={() => (ON_PC ? galleryInput : cameraInput).current?.click()}>
              {ON_PC ? <ImageUp size={32}/> : <Camera size={32}/>}
              <b>{ON_PC ? 'Choose a page photo' : 'Photograph a page'}</b>
              <span>{ON_PC ? 'or drop an image here' : 'Hold the phone straight over the page, fill the screen with it, in good light'}</span>
            </button>
            {!ON_PC && <button className="link-button" onClick={() => galleryInput.current?.click()}><ImageUp size={16}/> Choose from gallery</button>}
          </div>}

      {file && photoWarning && <div className="alert alert-warning photo-warning" role="status">
        <CircleAlert size={16}/>
        <span>{photoWarning}</span>
        <button className="link-button" onClick={() => (ON_PC ? galleryInput : cameraInput).current?.click()} disabled={busy}>{ON_PC ? 'Choose another' : 'Retake'}</button>
      </div>}

      <div className="settings-grid">
        <div className="segmented" role="radiogroup" aria-label="What's on the page?">
          {MODES.map((option) => <button key={option.mode} role="radio" aria-label={`${option.label} ${option.detail}`} aria-checked={mode === option.mode} className={mode === option.mode ? 'is-active' : ''} onClick={() => chooseMode(option.mode)} disabled={busy}><b>{option.label}</b><small>{option.detail}</small></button>)}
        </div>

        {createDeckMode
          ? <div className="inline-form">
              <input autoFocus value={newDeck} onChange={(event) => setNewDeck(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void createDeck(); if (event.key === 'Escape') setCreateDeckMode(false); }} placeholder="New deck name" maxLength={100} aria-label="New deck name"/>
              <button className="button-secondary" onClick={() => void createDeck()} disabled={busy || !newDeck.trim()}>Create</button>
              <button className="icon-button" aria-label="Cancel new deck" onClick={() => setCreateDeckMode(false)}><X size={20}/></button>
            </div>
          : <div className="inline-form">
              <div className="select">
                <BookOpen size={18}/>
                <select value={deckName} onChange={(event) => chooseDeck(event.target.value)} disabled={!decks.length || busy} aria-label="Anki deck">
                  <option value="">{decks.length ? 'Choose a deck' : 'No decks found'}</option>
                  {decks.map((deck) => <option key={deck.id} value={deck.name}>{deck.name}</option>)}
                </select>
                <ChevronDown size={18}/>
              </div>
              <button className="icon-button icon-button-boxed" onClick={() => setCreateDeckMode(true)} disabled={busy || !ankiConnected} aria-label="New deck" title="New deck"><Plus size={20}/></button>
            </div>}
      </div>

      {file && <label className="check-row">
        <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} disabled={busy}/>
        <span><b>Send this photo to {status?.service_host || 'the extraction service'}</b><small>Used once to read the words. The bridge doesn't save it.</small></span>
      </label>}

      {banner}

      <button className="button-primary" onClick={() => void scanPage()} disabled={!canScan || busy}>
        {busy ? <><LoaderCircle size={20} className="spin"/> Reading the page…</> : <><ScanLine size={20}/> {cardType === 'qa' ? 'Make cards' : 'Find words'}</>}
      </button>

      {ON_PC && status?.lan_access && urls.length > 0 && <PhoneLink urls={urls}/>}
    </section>;
  }

  function reviewView(current: Batch) {
    const qa = current.card_type === 'qa';
    const other = pairName(current.language_pair);
    const noun = qa ? 'card' : 'word';
    const labels = qa ? ['Question', 'Answer'] : ['German', other];
    const done = addedCount > 0 && selectedCount === 0;
    return <section className="review">
      <div className="review-head">
        <button className="icon-button" onClick={() => void chooseFile()} disabled={adding} aria-label="Back to scanning"><ArrowLeft size={22}/></button>
        <div>
          <h1>{plural(current.entries.length, noun)} found</h1>
          <small>{current.deck_name} · {qa ? 'Textbook page' : `${other} ↔ German`}{duplicateCount ? ` · ${duplicateCount} already in deck` : ''}</small>
        </div>
      </div>

      {deckMissing && <div className="alert alert-warning" role="status">
        <CircleAlert size={16}/>
        <span>The deck “{current.deck_name}” was deleted in Anki, so these cards can't be added to it.</span>
        <button className="link-button" onClick={() => void recreateDeck(current.deck_name)} disabled={busy || adding || !ankiConnected}>Create it again</button>
      </div>}

      {current.entries.length
        ? <ul className="word-list">
            {current.entries.map((entry) => {
              const locked = entry.duplicate || entry.state !== 'pending';
              const tag = entry.state === 'added' ? 'Added' : entry.state === 'failed' ? 'Not added' : entry.duplicate ? 'In deck' : '';
              return <li key={entry.id} className={`word ${locked ? 'is-locked' : ''} ${entry.state === 'added' ? 'is-added' : ''} ${entry.state === 'failed' ? 'is-failed' : ''}`}>
                <label className="word-check" title={entry.duplicate ? 'Already in this deck; not added' : `Include this ${noun}`}>
                  <input type="checkbox" checked={includeIds.includes(entry.id)} disabled={locked} onChange={() => toggleEntry(entry)} aria-label={`Include ${entry.german}`}/>
                  <span className="checkmark">{entry.state === 'added' ? <Check size={16}/> : includeIds.includes(entry.id) && <Check size={16}/>}</span>
                </label>
                <div className={`word-terms ${qa ? 'is-qa' : ''}`}>
                  {(['german', 'other'] as const).map((field, index) => {
                    const props = { value: entry[field], readOnly: entry.state !== 'pending', onBlur: () => void saveEdit(entry), 'aria-label': labels[index], placeholder: labels[index] };
                    return qa
                      ? <textarea key={field} {...props} rows={1} maxLength={500} onChange={(event) => updateEntry(entry.id, field, event.target.value)}/>
                      : <input key={field} {...props} maxLength={300} onChange={(event) => updateEntry(entry.id, field, event.target.value)}/>;
                  })}
                </div>
                {tag && <span className="word-tag">{tag}</span>}
              </li>;
            })}
          </ul>
        : <p className="empty">Nothing was found. Try a sharper, well-lit photo.</p>}

      <div className="action-bar">
        {banner}
        {confirming
          ? <div className="confirm">
              <p>Add {plural(selectedCount, 'note')} ({plural(selectedCount * (qa ? 1 : 2), 'card')}) to “{current.deck_name}”? Existing cards stay untouched.</p>
              <div className="confirm-buttons">
                <button className="button-secondary" onClick={() => setConfirming(false)} disabled={adding}>Cancel</button>
                <button className="button-primary" onClick={() => void confirmAdd()} disabled={adding}>{adding ? <><LoaderCircle size={20} className="spin"/> Adding…</> : 'Add to Anki'}</button>
              </div>
            </div>
          : done
            ? <button className="button-primary" onClick={() => void chooseFile()}><Camera size={20}/> Scan next page</button>
            : <button className="button-primary" disabled={!selectedCount || deckMissing} onClick={() => setConfirming(true)}><Check size={20}/> Add {plural(selectedCount, noun)}</button>}
      </div>
    </section>;
  }

  return <div className="app">
    <header className="topbar">
      <span className="brand"><BookOpen size={20}/> wortkarten</span>
      <div className="topbar-actions">
        <button className={`status ${status === null ? '' : ankiConnected ? 'is-ok' : 'is-off'}`} onClick={() => void refresh()} disabled={refreshing} title="Check connection and reload decks">
          <span className="status-dot"/>{!loaded ? 'Connecting…' : status === null ? 'Bridge offline' : ankiConnected ? 'Anki' : 'Anki offline'}
          <RefreshCw size={14} className={refreshing ? 'spin' : ''}/>
        </button>
        {ON_PC && status?.configured && <button className="icon-button" aria-label="Settings" title="Settings" onClick={() => setShowSettings((open) => !open)}><Settings size={20}/></button>}
      </div>
    </header>

    <main className="content">
      {!loaded
        ? <div className="loading" aria-label="Connecting to the bridge"><LoaderCircle size={28} className="spin"/></div>
        : showSetup && status
        ? <SetupCard settings={status} request={request} onChanged={refresh} onClose={needsSetup ? undefined : () => setShowSettings(false)}/>
        : needsSetup
          ? <section className="panel"><h1>Finish setup on the PC</h1><p className="muted">This bridge isn't connected to the extraction service yet. Open it on the PC and enter the access code there, then tap refresh.</p></section>
          : batch ? reviewView(batch) : scanView()}
    </main>
  </div>;
}
