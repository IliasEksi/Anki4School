// The PC tab is the bridge: it is the only part that can reach AnkiConnect
// (http://127.0.0.1:8765 on this PC). It collects pages the phone sent through
// the cloud relay, shows them for review and adds the confirmed cards to Anki.
import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { ArrowLeft, BookOpen, Check, ChevronDown, CircleAlert, KeyRound, LoaderCircle, Palette, Plus, RefreshCw, ScanLine, Settings, ShieldCheck, Smartphone, Trash2, X } from 'lucide-react';
import { AnkiError, ankiApiKey, ankiRequest, createDeck as createAnkiDeck, listDecks, loopbackAccessState, noteModelStatus, requestLoopbackAccess, requestPermission, setAnkiApiKey, upgradeNoteModel, type Deck, type NoteModelStatus } from './anki';
import { closeBatch, confirmBatch, createBatch, editEntry, IndexedDbBatchStore, pruneHistory, recheckBatch, setBatchDeck, withLock, type Batch, type ConfirmResult, type Entry } from './batches';
import { ackScan, CloudError, createSession, decodeAccessCode, extractOnPc, loadPcConfig, phoneLink, pollScans, savePcConfig, whoami, type PcConfig } from './cloud';
import { Banner, InstructionsField, LanguagePicker, message, pageKindNote, pageLabel, PhotoPicker, plural, stored, store, timeAgo, useInstructions, usePhotos, useSelection } from './ui';
import { CardError, MAX_CELL_CHARS, pairNames } from './cards';

const DECK_KEY = 'wortkarten-deck-name';
const ANKI_POLL_MS = 5000;
const INBOX_POLL_MS = 3000;
const batchStore = new IndexedDbBatchStore();

type AnkiState =
  | { state: 'checking' }
  | { state: 'asking' }
  | { state: 'ok' }
  | { state: 'needs-access' }
  | { state: 'browser-denied' }
  | { state: 'unreachable' }
  | { state: 'denied' }
  | { state: 'needs-key'; error?: string }
  | { state: 'error'; error: string };

const isOpen = (batch: Batch) => !batch.closed;
const pendingCount = (batch: Batch) => batch.entries.filter((entry) => entry.state === 'pending' && !entry.duplicate).length;

function PhoneLink({ url }: { url: string }) {
  const [image, setImage] = useState('');
  useEffect(() => {
    let current = true;
    QRCode.toDataURL(url, { margin: 1, width: 360, errorCorrectionLevel: 'M', color: { dark: '#202820', light: '#ffffff' } })
      .then((data) => { if (current) setImage(data); })
      .catch(() => { if (current) setImage(''); });
    return () => { current = false; };
  }, [url]);
  return <div className="phone-link">
    {image && <img className="phone-qr" src={image} alt="QR code that pairs your phone" width={132} height={132}/>}
    <div>
      <b>Pair your phone</b>
      <small>Point the phone's camera at the code and open the link. The phone can then send pages from anywhere, also on mobile data. Anyone with this code can send pages to this PC, so don't share it.</small>
    </div>
  </div>;
}

function SetupCard({ config, onSaved, onClose }: { config: PcConfig | null; onSaved: (config: PcConfig | null) => void; onClose?: () => void }) {
  const [code, setCode] = useState('');
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const [link, setLink] = useState('');

  async function saveCode() {
    setSaving(true); setProblem(''); setLink('');
    try {
      const { base, token } = decodeAccessCode(code);
      if (new URL(base).origin !== window.location.origin && !import.meta.env.DEV) {
        setLink(base);
        throw new CloudError(`This access code belongs to ${new URL(base).host}. Open that address on this PC instead.`);
      }
      const install = await whoami(token);
      const session = await createSession(token);
      setCode('');
      onSaved({ token, install, session });
    } catch (caught) { setProblem(message(caught)); }
    finally { setSaving(false); }
  }

  async function newPairing() {
    if (!config) return;
    setSaving(true); setProblem('');
    try { onSaved({ ...config, session: await createSession(config.token) }); }
    catch (caught) { setProblem(message(caught)); }
    finally { setSaving(false); }
  }

  return <section className="panel">
    <div className="panel-head">
      <h1>{config ? 'Settings' : 'Connect this PC'}</h1>
      {onClose && <button className="icon-button" aria-label="Close settings" onClick={onClose}><X size={20}/></button>}
    </div>

    {config
      ? <div className="info-row"><ShieldCheck size={18}/><div><b>Connected{config.install ? ` as “${config.install}”` : ''}</b><small>{window.location.host} · The access code is saved in this browser.</small></div></div>
      : <p className="muted">Enter the access code you were given. You only need to do this once in this browser.</p>}

    <label className="field-label" htmlFor="access-code">{config ? 'Replace access code' : 'Access code'}</label>
    <div className="inline-form">
      <input id="access-code" type="password" autoComplete="off" spellCheck={false} value={code} placeholder="wk1-…" onChange={(event) => setCode(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && code.trim()) void saveCode(); }}/>
      <button className="button-secondary" onClick={() => void saveCode()} disabled={saving || !code.trim()}>{saving ? <LoaderCircle size={16} className="spin"/> : 'Save'}</button>
    </div>
    {link && <a className="link-button" href={link}>Open {new URL(link).host}</a>}

    {config && <>
      <label className="field-label" htmlFor="anki-key">AnkiConnect API key (only if you set one)</label>
      <div className="inline-form">
        <input id="anki-key" type="password" autoComplete="off" spellCheck={false} value={key} placeholder={ankiApiKey() ? 'Saved' : 'None'} onChange={(event) => setKey(event.target.value)}/>
        <button className="button-secondary" onClick={() => { setAnkiApiKey(key.trim()); setKey(''); }} disabled={saving}>{key.trim() ? 'Save' : 'Clear'}</button>
      </div>
      <button className="button-secondary" onClick={() => void newPairing()} disabled={saving}><Smartphone size={18}/> Pair a phone again</button>
      <p className="muted small">Pairing again shows a new code. Phones paired with the old code stop working.</p>
      <button className="link-button" onClick={() => { if (window.confirm('Remove the access code from this browser? Pages not reviewed yet stay saved.')) onSaved(null); }}>Disconnect this browser</button>
    </>}

    <p className="muted small">Needs Anki Desktop with the AnkiConnect add-on running on this PC, and Chrome, Edge or Firefox.</p>
    {problem && <div className="alert alert-error"><CircleAlert size={16}/><span>{problem}</span></div>}
  </section>;
}

/** Offers the new card design to a note type made before it. Adding fields is a
 *  schema change in Anki, so it needs the user's go-ahead and a full sync. */
function CardDesignOffer({ status, busy, onUpgrade, onLater }: { status: NoteModelStatus; busy: boolean; onUpgrade: () => void; onLater: () => void }) {
  return <div className="info-row card-design" role="region" aria-label="New card design">
    <Palette size={18}/>
    <div>
      <b>New card design for Anki</b>
      <small>
        Room for grammar, an example sentence and audio, a cleaner look and a dark mode. This adds {status.missingFields.length} fields to the
        “Wortkarten Language” note type; the cards you already have keep their words{status.look === 'custom' ? '. You changed its templates yourself, so they stay as they are' : ' and get the new look'}.
      </small>
      <small className="card-design-warning">
        <b>Anki will ask for a one-time full sync</b> the next time it syncs: choose <b>Upload to AnkiWeb</b>. Sync your phone and other devices first, so no reviews are lost.
      </small>
      <span className="card-design-actions">
        <button className="button-secondary" onClick={onUpgrade} disabled={busy}>{busy ? <><LoaderCircle size={18} className="spin"/> Updating…</> : 'Update the note type'}</button>
        <button className="link-button" onClick={onLater} disabled={busy}>Not now</button>
      </span>
    </div>
  </div>;
}

function AnkiHelp({ anki, onRetry, onKey, onAllow }: { anki: AnkiState; onRetry: () => void; onKey: (key: string) => void; onAllow: () => void }) {
  const [key, setKey] = useState('');
  if (anki.state === 'ok' || anki.state === 'checking') return null;
  if (anki.state === 'needs-access') {
    return <div className="alert alert-warning anki-help" role="status">
      <CircleAlert size={16}/>
      <span><b>Allow this site to reach Anki on this PC.</b> Chrome only lets a website call 127.0.0.1:8765 after you grant loopback access once; no request is sent until you do.</span>
      <button className="button-secondary" onClick={onAllow}>Allow access</button>
    </div>;
  }
  if (anki.state === 'browser-denied') {
    return <div className="alert alert-warning anki-help" role="status">
      <CircleAlert size={16}/>
      <span>Chrome blocked loopback access for this site. Click the icon at the left of the address bar → site settings, and set <b>Loopback network</b> (or Local network) to Allow for <span className="mono">{window.location.host}</span>.</span>
      <button className="link-button" onClick={onRetry}>Try again</button>
    </div>;
  }
  if (anki.state === 'asking') {
    return <div className="alert alert-warning" role="status"><LoaderCircle size={16} className="spin"/><span><b>Switch to Anki and click Yes.</b> Anki asks whether {window.location.host} may access it. If the browser asks about access to devices on your network, allow that too.</span></div>;
  }
  if (anki.state === 'needs-key') {
    return <div className="panel anki-help">
      <div className="alert alert-warning"><KeyRound size={16}/><span>{anki.error || 'AnkiConnect is protected with an API key. Enter it to continue.'}</span></div>
      <div className="inline-form">
        <input name="anki-api-key" aria-label="AnkiConnect API key" type="password" autoComplete="off" spellCheck={false} value={key} placeholder="AnkiConnect API key" onChange={(event) => setKey(event.target.value)}/>
        <button className="button-secondary" onClick={() => { onKey(key.trim()); setKey(''); }} disabled={!key.trim()}>Save</button>
      </div>
    </div>;
  }
  const text = anki.state === 'denied'
    ? <>Anki refused access for this site. In Anki, open Tools → Add-ons → AnkiConnect → Config, remove <span className="mono">{window.location.origin}</span> from <span className="mono">ignoreOriginList</span>, restart Anki and try again.</>
    : anki.state === 'error'
    ? <>{anki.error}</>
    : <>Can't reach Anki on this PC. Check that:
        <ol>
          <li>Anki Desktop is open,</li>
          <li>the AnkiConnect add-on is installed (Tools → Add-ons → Get Add-ons, code <span className="mono">2055492159</span>), and Anki was restarted after installing it,</li>
          <li>the browser may access devices on your local network (Chrome and Edge ask once; check the icon at the left of the address bar).</li>
        </ol>
        {import.meta.env.DEV && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname) &&
          <p className="muted small">This dev page is open via the network address, and Chrome blocks local network requests from such non-secure pages. Open <span className="mono">http://localhost:5173</span> on this PC instead.</p>}
        Safari can't reach Anki from a website; use Chrome, Edge or Firefox.</>;
  return <div className="alert alert-warning anki-help" role="status">
    <CircleAlert size={16}/>
    <span>{text}</span>
    <button className="link-button" onClick={onRetry}>Try again</button>
  </div>;
}

export default function PcApp() {
  const [config, setConfig] = useState<PcConfig | null>(loadPcConfig);
  const [showSettings, setShowSettings] = useState(false);
  const [anki, setAnki] = useState<AnkiState>({ state: 'checking' });
  const [decks, setDecks] = useState<Deck[]>([]);
  const [deckName, setDeckName] = useState('');
  const [batches, setBatches] = useState<Batch[]>([]);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [includeIds, setIncludeIds] = useState<string[]>([]);
  const [deckMissing, setDeckMissing] = useState(false);
  const [phoneSeenAt, setPhoneSeenAt] = useState<string | null>(null);
  const [showPairing, setShowPairing] = useState(false);
  const [cloudProblem, setCloudProblem] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [newDeck, setNewDeck] = useState('');
  const [createDeckMode, setCreateDeckMode] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cardDesign, setCardDesign] = useState<NoteModelStatus | null>(null);
  const [cardDesignLater, setCardDesignLater] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const { selection, pair, choose } = useSelection();
  const instructions = useInstructions();
  const photos = usePhotos(setError);

  const configRef = useRef(config);
  configRef.current = config;
  const deckNameRef = useRef(deckName);
  deckNameRef.current = deckName;
  const batchRef = useRef(batch);
  batchRef.current = batch;
  const decksLoaded = useRef(false);
  const permissionGranted = useRef(false);
  const noteModelChecked = useRef(false);
  const ankiInFlight = useRef(false);
  const polling = useRef(false);
  // Edits save on blur; confirm waits for these so it never adds stale text.
  const pendingSaves = useRef(new Set<Promise<void>>());

  const ankiConnected = anki.state === 'ok';
  const openBatches = batches.filter(isOpen).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const waiting = openBatches.filter((item) => item.id !== batch?.id).length;

  function saveConfig(next: PcConfig | null) {
    savePcConfig(next);
    setConfig(next);
    setPhoneSeenAt(null);
    if (next) setShowSettings(false);
  }

  async function loadBatches() {
    try { setBatches(await batchStore.list()); }
    catch { setError('This browser cannot store pages (private window?). Reviews are lost on reload.'); }
  }

  // Anki can change behind the page's back (decks deleted, renamed or added,
  // Anki closed), so the page re-reads it on focus and every few seconds.
  async function connectAnki(silent = false) {
    if (ankiInFlight.current) return;
    ankiInFlight.current = true;
    // A manual retry shows that something happens; background checks don't flicker.
    if (!silent) setAnki((current) => current.state === 'ok' ? current : { state: 'checking' });
    try {
      // Chrome/Edge gate calls to 127.0.0.1:8765 behind the "loopback-network"
      // permission. While it is still "prompt", don't fire the blocked requests
      // at all — wait for the user's click on "Allow access" in AnkiHelp.
      const access = await loopbackAccessState();
      if (access === 'prompt') { permissionGranted.current = false; setAnki({ state: 'needs-access' }); return; }
      if (access === 'denied') { permissionGranted.current = false; setAnki({ state: 'browser-denied' }); return; }
      if (!permissionGranted.current) {
        // An allowed site gets its answer at once; a slow answer means Anki is
        // showing its "allow this site?" dialog, so say so.
        const asking = window.setTimeout(() => setAnki({ state: 'asking' }), 700);
        let answer;
        try { answer = await requestPermission(); } finally { window.clearTimeout(asking); }
        if (answer.permission === 'denied') { setAnki({ state: 'denied' }); return; }
        permissionGranted.current = true;
        if (answer.requireApikey && !ankiApiKey()) { setAnki({ state: 'needs-key' }); return; }
      }
      const nextDecks = await listDecks(ankiRequest);
      setDecks(nextDecks);
      applyDeckList(nextDecks);
      setAnki({ state: 'ok' });
      if (!noteModelChecked.current) {
        noteModelChecked.current = true;
        // Only an offer: a failure here must not get in the way of adding cards.
        try { setCardDesign(await noteModelStatus(ankiRequest)); } catch { /* checked again on confirm */ }
      }
    } catch (caught) {
      if (caught instanceof AnkiError && caught.unreachable) { permissionGranted.current = false; setAnki({ state: 'unreachable' }); }
      else if (/api key/i.test(message(caught))) setAnki({ state: 'needs-key', error: 'AnkiConnect did not accept the API key. Enter it again.' });
      else setAnki({ state: 'error', error: message(caught) });
    } finally { ankiInFlight.current = false; }
  }

  async function upgradeCardDesign() {
    setUpgrading(true);
    setError('');
    try {
      const result = await withLock(() => upgradeNoteModel(ankiRequest));
      setCardDesign(result);
      setNotice(result.look === 'custom'
        ? 'The new fields were added. Your own templates were left as they are. When Anki next syncs, choose Upload to AnkiWeb.'
        : 'Your cards have the new design. When Anki next syncs, choose Upload to AnkiWeb.');
    } catch (caught) {
      setError(`Couldn't update the note type: ${message(caught)}`);
    } finally { setUpgrading(false); }
  }

  // Runs on the "Allow access" click, so the browser's loopback-network prompt
  // is tied to a real user gesture; only then are requests to Anki fired.
  async function allowLocalAccess() {
    const access = await requestLoopbackAccess();
    if (access === 'denied') setAnki({ state: 'browser-denied' });
    else if (access === 'prompt') setAnki({ state: 'needs-access' });
    else { setAnki({ state: 'checking' }); void connectAnki(); }
  }

  // Keeps the chosen deck if it still exists. Only the first list picks a deck
  // by itself; later, a deck that vanished clears the choice instead of
  // silently switching to another deck the cards would then go to.
  function applyDeckList(nextDecks: Deck[]) {
    const has = (name: string | null) => Boolean(name) && nextDecks.some((deck) => deck.name === name);
    const current = deckNameRef.current;
    const reviewing = batchRef.current;
    if (reviewing) setDeckMissing(Boolean(reviewing.deck_name) && !has(reviewing.deck_name));
    if (!decksLoaded.current) {
      decksLoaded.current = true;
      const saved = stored(DECK_KEY);
      setDeckName(has(current) ? current : has(saved) ? saved! : nextDecks[0]?.name || '');
    } else if (current && !has(current)) {
      setDeckName('');
      if (!reviewing) setError(`The deck “${current}” no longer exists in Anki. Choose another deck.`);
    }
  }

  async function renewSession() {
    const current = configRef.current;
    if (!current) return;
    try {
      saveConfig({ ...current, session: await createSession(current.token) });
      setCloudProblem('The phone pairing expired. Scan the new code with the phone.');
      setShowPairing(true);
    } catch (caught) {
      if (caught instanceof CloudError && caught.status === 401) {
        saveConfig(null);
        setError('The service no longer accepts this access code. Ask for a new one.');
      } else setCloudProblem(message(caught));
    }
  }

  // Collects pages the phone sent. Each becomes a stored batch before the
  // relay is told to forget it, so a reload or crash loses nothing.
  async function pollInbox() {
    const session = configRef.current?.session;
    if (!session || polling.current) return;
    polling.current = true;
    try {
      const inbox = await pollScans(session);
      setPhoneSeenAt(inbox.phone_seen_at);
      setCloudProblem('');
      let first: Batch | null = null;
      for (const scan of inbox.scans) {
        try {
          const created = await createBatch(batchStore, scan, deckNameRef.current, 'phone');
          first ??= created;
        } catch (caught) {
          if (!(caught instanceof CardError)) throw caught;
          setError(`A page from the phone couldn't be read: ${caught.message}`);
        }
        await ackScan(session, scan.id);
      }
      if (inbox.scans.length) {
        await loadBatches();
        if (!batchRef.current && first) await openBatch(first.id);
      }
    } catch (caught) {
      if (caught instanceof CloudError && caught.status === 401) await renewSession();
      else setCloudProblem(message(caught));
    } finally { polling.current = false; }
  }

  useEffect(() => {
    void (async () => {
      try { await pruneHistory(batchStore); } catch { /* storage unavailable: reported by loadBatches */ }
      await loadBatches();
    })();
    void connectAnki();
  }, []);

  useEffect(() => {
    const visible = () => document.visibilityState === 'visible';
    const onFocus = () => {
      if (!visible()) return;
      void connectAnki(true);
      void pollInbox();
      const current = batchRef.current;
      if (current?.entries.some((entry) => entry.state === 'pending')) void recheck(current.id);
    };
    // The deck list is cheap to read, so it is polled; the review's duplicate
    // check reads the whole deck, so it runs on focus only.
    const ankiPoll = window.setInterval(() => { if (visible()) void connectAnki(true); }, ANKI_POLL_MS);
    const inboxPoll = window.setInterval(() => { if (visible()) void pollInbox(); }, INBOX_POLL_MS);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.clearInterval(ankiPoll); window.clearInterval(inboxPoll);
      window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);

  useEffect(() => { if (config?.session) void pollInbox(); }, [config?.session?.session_id]);

  useEffect(() => {
    const count = openBatches.length;
    document.title = count ? `(${count}) Wortkarten` : 'Wortkarten — Workbook to Anki';
  }, [openBatches.length]);

  async function recheck(batchId: string, select = false) {
    try {
      const { batch: fresh, deckAvailable } = await recheckBatch(batchStore, ankiRequest, batchId);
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
      if (select) setIncludeIds(fresh.entries.filter((entry) => entry.state === 'pending' && !entry.duplicate).map((entry) => entry.id));
      else setIncludeIds((current) => current.filter((id) => !nowDuplicate.has(id)));
      setDeckMissing(Boolean(fresh.deck_name) && !deckAvailable);
    } catch { /* Anki unreachable: the status pill shows it; confirm re-checks anyway */ }
  }

  async function openBatch(batchId: string) {
    const found = await batchStore.get(batchId);
    if (!found) { await loadBatches(); return; }
    setError(''); setNotice(''); setConfirming(false); setDeckMissing(false);
    setBatch(found);
    setIncludeIds(found.entries.filter((entry) => entry.state === 'pending' && !entry.duplicate).map((entry) => entry.id));
    window.scrollTo({ top: 0 });
    await recheck(batchId, true);
  }

  async function leaveBatch(close: boolean) {
    const current = batchRef.current;
    if (current && close) await closeBatch(batchStore, current.id);
    setBatch(null); setIncludeIds([]); setConfirming(false); setDeckMissing(false);
    await loadBatches();
    // Go straight to the next page waiting for review, if any.
    if (close) {
      const next = (await batchStore.list()).filter((item) => isOpen(item) && item.id !== current?.id).sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
      if (next) await openBatch(next.id);
    }
  }

  function chooseDeck(name: string) {
    setDeckName(name); store(DECK_KEY, name);
  }

  async function chooseBatchDeck(name: string) {
    if (!batch) return;
    try {
      await setBatchDeck(batchStore, batch.id, name);
      chooseDeck(name);
      await openBatch(batch.id);
    } catch (caught) { setError(message(caught)); }
  }

  async function createDeck(forBatch = false) {
    if (!newDeck.trim()) return;
    setBusy(true); setError('');
    try {
      const deck = await createAnkiDeck(ankiRequest, newDeck);
      setCreateDeckMode(false); setNewDeck('');
      await connectAnki(true);
      if (forBatch) await chooseBatchDeck(deck.name);
      else chooseDeck(deck.name);
    } catch (caught) { setError(message(caught)); }
    finally { setBusy(false); }
  }

  async function recreateDeck(name: string) {
    setBusy(true); setError('');
    try {
      await createAnkiDeck(ankiRequest, name);
      await connectAnki(true);
      if (batchRef.current) await recheck(batchRef.current.id);
    } catch (caught) { setError(message(caught)); }
    finally { setBusy(false); }
  }

  async function scanOnPc() {
    if (!config || !photos.files.length || !consent) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const scan = await extractOnPc(config.token, photos.files, pair, instructions.text);
      const created = await createBatch(batchStore, scan, deckName, 'pc');
      photos.clear(); setConsent(false); instructions.used();
      await loadBatches();
      await openBatch(created.id);
    } catch (caught) {
      if (caught instanceof CloudError && caught.status === 401) { saveConfig(null); setError('The service no longer accepts this access code. Ask for a new one.'); }
      else setError(message(caught));
    } finally { setBusy(false); }
  }

  function updateEntry(id: string, field: 'translation' | 'word', value: string) {
    setBatch((current) => current ? { ...current, entries: current.entries.map((entry) => entry.id === id ? { ...entry, [field]: value } : entry) } : current);
  }

  function saveEdit(entry: Entry) {
    if (!batch) return;
    const batchId = batch.id;
    const task = (async () => {
      try {
        const saved = await editEntry(batchStore, ankiRequest, batchId, entry.id, entry.translation, entry.word);
        setBatch((current) => current?.id === batchId ? { ...current, entries: current.entries.map((row) => row.id === saved.id ? saved : row) } : current);
        if (saved.duplicate) setIncludeIds((current) => current.filter((id) => id !== saved.id));
      } catch (caught) {
        setError(message(caught));
        const fresh = await batchStore.get(batchId);
        if (fresh) setBatch((current) => current?.id === batchId ? { ...current, entries: fresh.entries } : current);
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
      const result = await confirmBatch(batchStore, ankiRequest, batch.id, includeIds);
      const syncNote = !result.sync ? '' : result.sync.ok
        ? ' Synced to AnkiWeb, so just sync on your phone.'
        : ` Couldn't sync to AnkiWeb (${result.sync.error || 'unknown error'}); sync in Anki on the PC.`;
      const count = (outcome: ConfirmResult['status']) => result.results.filter((row) => row.status === outcome).length;
      const added = count('added');
      const rejected = count('duplicate_or_failed');
      const nowDuplicate = count('duplicate');
      const fresh = await batchStore.get(batch.id);
      if (fresh) setBatch(fresh);
      setNotice(`Added ${plural(added, 'note')} to “${batch.deck_name}”.${nowDuplicate ? ` ${nowDuplicate} skipped (already in deck).` : ''}${rejected ? ` ${rejected} rejected by Anki.` : ''}${syncNote}`);
      setConfirming(false); setIncludeIds([]);
      await loadBatches();
      void connectAnki(true);
    } catch (caught) {
      setError(message(caught)); setConfirming(false);
      await recheck(batch.id);
    } finally { setAdding(false); }
  }

  function deckPicker(value: string, onChange: (name: string) => void, forBatch = false) {
    return createDeckMode
      ? <div className="inline-form">
          <input name="new-deck" autoFocus value={newDeck} onChange={(event) => setNewDeck(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void createDeck(forBatch); if (event.key === 'Escape') setCreateDeckMode(false); }} placeholder="New deck name" maxLength={100} aria-label="New deck name"/>
          <button className="button-secondary" onClick={() => void createDeck(forBatch)} disabled={busy || !newDeck.trim()}>Create</button>
          <button className="icon-button" aria-label="Cancel new deck" onClick={() => setCreateDeckMode(false)}><X size={20}/></button>
        </div>
      : <div className="inline-form">
          <div className="select">
            <BookOpen size={18}/>
            <select name="deck" value={value} onChange={(event) => onChange(event.target.value)} disabled={!decks.length || busy || adding} aria-label="Anki deck">
              <option value="">{decks.length ? 'Choose a deck' : 'No decks found'}</option>
              {decks.map((deck) => <option key={deck.id} value={deck.name}>{deck.name}</option>)}
            </select>
            <ChevronDown size={18}/>
          </div>
          <button className="icon-button icon-button-boxed" onClick={() => setCreateDeckMode(true)} disabled={busy || !ankiConnected} aria-label="New deck" title="New deck"><Plus size={20}/></button>
        </div>;
  }

  const banner = <Banner error={error} notice={notice} onClose={() => { setError(''); setNotice(''); }}/>;
  const ankiHelp = <AnkiHelp anki={anki} onRetry={() => void connectAnki()} onKey={(key) => { setAnkiApiKey(key); void connectAnki(); }} onAllow={() => void allowLocalAccess()}/>;

  function homeView() {
    if (!config) return null;
    const pairingOpen = showPairing || !phoneSeenAt;
    return <section className="scan">
      {ankiHelp}
      {ankiConnected && cardDesign && cardDesign.missingFields.length > 0 && !cardDesignLater
        && <CardDesignOffer status={cardDesign} busy={upgrading} onUpgrade={() => void upgradeCardDesign()} onLater={() => setCardDesignLater(true)}/>}
      {cloudProblem && <div className="alert alert-warning" role="status"><CircleAlert size={16}/><span>{cloudProblem}</span></div>}

      {openBatches.length > 0 && <div className="inbox">
        <h2>Waiting for review</h2>
        <ul className="inbox-list">
          {openBatches.map((item) => {
            return <li key={item.id}>
              <button className="inbox-item" onClick={() => void openBatch(item.id)}>
                <span>
                  <b>{plural(item.entries.length, 'word')} · {pageLabel(item)}{(item.pages ?? 1) > 1 ? ` · ${item.pages} pages` : ''}</b>
                  <small>{item.source === 'phone' ? 'From the phone' : 'From this PC'} · {timeAgo(item.created_at)} · {item.deck_name || 'no deck chosen'}{pendingCount(item) < item.entries.length ? ` · ${pendingCount(item)} left` : ''}</small>
                </span>
                <ChevronDown size={18} className="rotate"/>
              </button>
            </li>;
          })}
        </ul>
      </div>}

      {pairingOpen && config.session
        ? <>
            <PhoneLink url={phoneLink(config.session)}/>
            {phoneSeenAt && <button className="link-button" onClick={() => setShowPairing(false)}>Hide the code</button>}
          </>
        : <div className="info-row"><Smartphone size={18}/><div><b>Phone paired</b><small>Last seen {timeAgo(phoneSeenAt)}. Pages you send from the phone appear here. <button className="inline-link" onClick={() => setShowPairing(true)}>Show the code</button></small></div></div>}

      <div className="settings-grid">
        <label className="field-label">Deck for new pages</label>
        {deckPicker(deckName, chooseDeck)}
      </div>

      <details className="pc-scan">
        <summary>Or scan photos on this PC</summary>
        <div className="scan">
          <LanguagePicker selection={selection} onChange={choose} disabled={busy}/>
          <PhotoPicker photos={photos} busy={busy} onPhone={false}/>
          <InstructionsField instructions={instructions} disabled={busy}/>
          {photos.files.length > 0 && <label className="check-row">
            <input name="consent" type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} disabled={busy}/>
            <span><b>Send {photos.files.length === 1 ? 'this photo' : `these ${photos.files.length} photos`} to {window.location.host}</b><small>Used once to read the {photos.files.length === 1 ? 'page' : 'pages'}, then discarded.</small></span>
          </label>}
          <button className="button-primary" onClick={() => void scanOnPc()} disabled={!photos.files.length || photos.preparing || !consent || busy}>
            {busy ? <><LoaderCircle size={20} className="spin"/> {photos.files.length > 1 ? `Reading ${photos.files.length} pages…` : 'Reading the page…'}</> : <><ScanLine size={20}/> Find words</>}
          </button>
        </div>
      </details>

      {banner}
    </section>;
  }

  function reviewView(current: Batch) {
    const names = pairNames(current.language_pair);
    const noun = 'word';
    // The learned word first, then its translation.
    const fields = [['word', names.learned], ['translation', names.translation]] as const;
    const selectedCount = includeIds.length;
    const duplicateCount = current.entries.filter((entry) => entry.duplicate).length;
    const addedCount = current.entries.filter((entry) => entry.state === 'added').length;
    const done = addedCount > 0 && selectedCount === 0;
    const deckLocked = current.entries.some((entry) => entry.state !== 'pending');
    return <section className="review">
      <div className="review-head">
        <button className="icon-button" onClick={() => void leaveBatch(false)} disabled={adding} aria-label="Back"><ArrowLeft size={22}/></button>
        <div>
          <h1>{plural(current.entries.length, noun)} found</h1>
          <small>{pageLabel(current)}{(current.pages ?? 1) > 1 ? ` · ${current.pages} pages` : ''} · {current.source === 'phone' ? 'from the phone' : 'from this PC'}{duplicateCount ? ` · ${duplicateCount} already in deck` : ''}{current.rows_dropped ? ` · ${current.rows_dropped} unreadable rows skipped` : ''}{waiting ? ` · ${waiting} more waiting` : ''}</small>
          {pageKindNote(current) && <p className="kind-note">{pageKindNote(current)}</p>}
        </div>
        <button className="icon-button review-discard" onClick={() => { if (window.confirm('Discard this page? Cards already added stay in Anki.')) void leaveBatch(true); }} disabled={adding} aria-label="Discard this page" title="Discard this page"><Trash2 size={20}/></button>
      </div>

      {ankiHelp}
      <div className="review-deck">
        {deckLocked
          ? <div className="info-row"><BookOpen size={18}/><div><b>{current.deck_name}</b></div></div>
          : deckPicker(current.deck_name, (name) => void chooseBatchDeck(name), true)}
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
                  <input name={`include-${entry.id}`} type="checkbox" checked={includeIds.includes(entry.id)} disabled={locked} onChange={() => toggleEntry(entry)} aria-label={`Include ${entry.word}`}/>
                  <span className="checkmark">{entry.state === 'added' ? <Check size={16}/> : includeIds.includes(entry.id) && <Check size={16}/>}</span>
                </label>
                <div className="word-terms">
                  {fields.map(([field, label]) => <input key={field} name={`${field}-${entry.id}`} value={entry[field]} readOnly={entry.state !== 'pending'} onBlur={() => void saveEdit(entry)} aria-label={label} placeholder={label} maxLength={MAX_CELL_CHARS} onChange={(event) => updateEntry(entry.id, field, event.target.value)}/>)}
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
              <p>Add {plural(selectedCount, 'note')} ({plural(selectedCount * 2, 'card')}) to “{current.deck_name}”? Existing cards stay untouched.</p>
              <div className="confirm-buttons">
                <button className="button-secondary" onClick={() => setConfirming(false)} disabled={adding}>Cancel</button>
                <button className="button-primary" onClick={() => void confirmAdd()} disabled={adding}>{adding ? <><LoaderCircle size={20} className="spin"/> Adding…</> : 'Add to Anki'}</button>
              </div>
            </div>
          : done
            ? <button className="button-primary" onClick={() => void leaveBatch(true)}><Check size={20}/> {waiting ? 'Next page' : 'Done'}</button>
            : <button className="button-primary" disabled={!selectedCount || deckMissing || !current.deck_name || !ankiConnected} onClick={() => setConfirming(true)}><Check size={20}/> Add {plural(selectedCount, noun)}</button>}
      </div>
    </section>;
  }

  const pillClass = anki.state === 'checking' || anki.state === 'asking' ? '' : ankiConnected ? 'is-ok' : 'is-off';
  return <div className="app">
    <header className="topbar">
      <span className="brand"><BookOpen size={20}/> wortkarten</span>
      <div className="topbar-actions">
        <button className={`status ${pillClass}`} onClick={() => void connectAnki()} title="Check the connection to Anki and reload decks">
          <span className="status-dot"/>{anki.state === 'checking' || anki.state === 'asking' ? 'Connecting…' : ankiConnected ? 'Anki' : 'Anki offline'}
          <RefreshCw size={14} className={anki.state === 'checking' || anki.state === 'asking' ? 'spin' : ''}/>
        </button>
        {config && <button className="icon-button" aria-label="Settings" title="Settings" onClick={() => setShowSettings((open) => !open)}><Settings size={20}/></button>}
      </div>
    </header>

    <main className="content">
      {!config || showSettings
        ? <SetupCard config={config} onSaved={saveConfig} onClose={config ? () => setShowSettings(false) : undefined}/>
        : batch ? reviewView(batch) : homeView()}
      {!config && error && <div className="alert alert-error"><CircleAlert size={16}/><span>{error}</span></div>}
    </main>
  </div>;
}
