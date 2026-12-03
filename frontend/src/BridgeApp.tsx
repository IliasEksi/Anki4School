import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, BookOpen, Check, ChevronDown, CircleAlert, CircleHelp, Cloud, FileImage, KeyRound, Languages, LoaderCircle, NotebookText, Plus, RefreshCw, ScanLine, Settings, ShieldCheck, Sparkles, Upload, Wifi, X } from 'lucide-react';

type Deck = { id: number; name: string };
type LanguagePair = 'en-de' | 'fr-de';
// vocabulary: word pairs from a vocabulary list. qa: question/answer cards from
// a textbook page; for those, an entry's german/other are the question/answer.
type CardType = 'vocabulary' | 'qa';
type Entry = {
  id: string;
  german: string;
  other: string;
  language_pair: LanguagePair | '';
  duplicate: boolean;
  duplicate_note_id: number | null;
  duplicate_note_fields: Record<string, string>;
  state: 'pending' | 'adding' | 'added' | 'failed' | 'duplicate_or_failed';
};
type ConfirmResult = { id: string; status: 'added' | 'duplicate' | 'duplicate_or_failed'; note_id: number | null };
type Batch = { id: string; deck_name: string; card_type: CardType; language_pair: LanguagePair | ''; entries: Entry[] };
type BridgeSettings = { configured: boolean; service_host: string; install_name: string; lan_access: boolean; token_storage: '' | 'keyring' | 'file' };
type Status = BridgeSettings & { anki: 'connected' | 'unavailable'; anki_error: string | null; anki_version: number | null; bridge_hosts: string[]; bridge_port: number };
type RequestFn = (path: string, init?: RequestInit) => Promise<Response>;

const API = (window as Window & { WORTKARTEN_API_URL?: string }).WORTKARTEN_API_URL || (window.location.port === '5173' ? `http://${window.location.hostname}:8000` : window.location.origin);
// Settings can only be changed on the PC itself; the bridge enforces this too.
const ON_PC = ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
const pairName = (pair: string) => pair === 'fr-de' ? 'French' : 'English';
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const savedCardType = (): CardType => localStorage.getItem('wortkarten-card-type') === 'qa' ? 'qa' : 'vocabulary';

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

function SetupCard({ settings, request, onChanged, onClose }: { settings: BridgeSettings; request: RequestFn; onChanged: () => Promise<void>; onClose?: () => void }) {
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

  const storage = settings.token_storage === 'file' ? 'saved in a private file on this PC (no system credential store found)' : 'saved in the system credential store';
  return <section className="scan-card setup-card">
    <div className="scan-card-head"><div><small>{settings.configured ? 'SETTINGS' : 'FIRST-TIME SETUP'}</small><h2>{settings.configured ? 'Bridge settings' : 'Connect this PC'}</h2></div>{onClose && <button className="cancel-icon" aria-label="Close settings" onClick={onClose}><X size={16}/></button>}</div>
    {settings.configured
      ? <div className="bridge-info"><span><ShieldCheck size={16}/></span><div><b>Connected{settings.install_name ? ` as “${settings.install_name}”` : ''}</b><small>Extraction service {settings.service_host} · access code {storage}.</small></div></div>
      : <p className="setup-intro">Enter the access code you were given. It connects this PC to the extraction service. You only need to do this once.</p>}
    <label className="input-label" htmlFor="access-code">{settings.configured ? 'Replace access code' : 'Access code'}</label>
    <div className="new-deck-row"><input id="access-code" type="password" autoComplete="off" spellCheck={false} value={code} placeholder="wk1-…" onChange={(event) => setCode(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && code.trim()) void save({ access_code: code }); }}/><button onClick={() => void save({ access_code: code })} disabled={saving || !code.trim()}>{saving ? <LoaderCircle size={15} className="spin"/> : <KeyRound size={15}/>} Save</button></div>
    <label className="consent-box"><input type="checkbox" checked={settings.lan_access} disabled={saving} onChange={(event) => void save({ lan_access: event.target.checked })}/><span><b>Let phones on this network connect</b><small>Phones open the bridge without signing in. Only turn this on at home or on your own hotspot, never on public Wi-Fi.</small></span></label>
    {problem && <div className="inline-warning"><CircleAlert size={15}/><span>{problem}</span></div>}
  </section>;
}

export default function BridgeApp() {
  const [decks, setDecks] = useState<Deck[]>([]);
  const [deckName, setDeckName] = useState('');
  const [cardType, setCardType] = useState<CardType>(savedCardType);
  const [languagePair, setLanguagePair] = useState<LanguagePair>('en-de');
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [batch, setBatch] = useState<Batch | null>(null);
  const [includeIds, setIncludeIds] = useState<string[]>([]);
  const [status, setStatus] = useState<Status | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [newDeck, setNewDeck] = useState('');
  const [createDeckMode, setCreateDeckMode] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Edits save on blur; confirm waits for these so it never adds stale text.
  const pendingSaves = useRef(new Set<Promise<void>>());
  const selectedCount = includeIds.length;
  const duplicateCount = useMemo(() => batch?.entries.filter((entry) => entry.duplicate).length || 0, [batch]);

  useEffect(() => { void refresh(); }, []);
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

  async function refresh() {
    setError('');
    const statusTask = request('/api/status');
    const decksTask = request('/api/decks');
    const [statusResult, decksResult] = await Promise.allSettled([statusTask, decksTask]);
    let fetchedStatus: Status | null = null;
    if (statusResult.status === 'fulfilled') {
      fetchedStatus = await statusResult.value.json();
      setStatus(fetchedStatus);
    }
    else { setError(message(statusResult.reason)); setStatus(null); }
    if (decksResult.status === 'fulfilled') {
      const nextDecks: Deck[] = await decksResult.value.json();
      setDecks(nextDecks);
      const saved = localStorage.getItem('wortkarten-deck-name');
      setDeckName(nextDecks.some((deck) => deck.name === saved) ? saved! : nextDecks[0]?.name || '');
    } else if (statusResult.status === 'fulfilled') {
      if (fetchedStatus?.anki === 'connected') setError(message(decksResult.reason));
      setDecks([]);
    }
  }

  function chooseFile(value?: File) {
    setError(''); setNotice(''); setBatch(null); setIncludeIds([]); setFile(value || null); setConsent(false); setConfirming(false);
    if (value && !['image/jpeg', 'image/png', 'image/webp'].includes(value.type)) {
      setFile(null); setError('Choose a JPG, PNG or WebP image.');
    }
  }

  async function createDeck() {
    if (!newDeck.trim()) return;
    setBusy(true); setError('');
    try {
      const response = await request('/api/decks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: newDeck.trim() }) });
      const deck: Deck = await response.json();
      setDecks((current) => [...current, deck].sort((a, b) => a.name.localeCompare(b.name)));
      setDeckName(deck.name); localStorage.setItem('wortkarten-deck-name', deck.name); setCreateDeckMode(false); setNewDeck('');
      setNotice(`Created “${deck.name}” in Anki.`);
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
      const candidates = found.entries.filter((entry) => !entry.duplicate).map((entry) => entry.id);
      setIncludeIds(candidates);
      const foundDuplicates = found.entries.filter((entry) => entry.duplicate).length;
      setNotice(`${plural(found.entries.length, found.card_type === 'qa' ? 'card' : 'pair')} ready to review${foundDuplicates ? `; ${foundDuplicates} already appear to exist in this deck` : ''}.`);
      setFile(null); setConsent(false);
      requestAnimationFrame(() => document.getElementById('preview')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    } catch (caught) { setError(message(caught)); }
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
    setIncludeIds((current) => current.includes(entry.id) ? current.filter((id) => id !== entry.id) : [...current, entry.id]);
  }

  async function confirmAdd() {
    if (!batch || !includeIds.length) return;
    setAdding(true); setError(''); setNotice('');
    try {
      await Promise.allSettled([...pendingSaves.current]);
      const response = await request(`/api/batches/${batch.id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entry_ids: includeIds }) });
      const result: { results: ConfirmResult[] } = await response.json();
      const count = (status: ConfirmResult['status']) => result.results.filter((row) => row.status === status).length;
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
      setNotice(`${added} new note${added === 1 ? '' : 's'} added to “${batch.deck_name}”${nowDuplicate ? `; ${nowDuplicate} skipped because the ${batch.card_type === 'qa' ? 'card' : 'pair'} now exists in the deck` : ''}${rejected ? `; ${rejected} could not be added by Anki` : ''}. Anki will schedule the new cards normally.`);
      setConfirming(false); setIncludeIds([]); await refresh();
    } catch (caught) { setError(message(caught)); }
    finally { setAdding(false); }
  }

  function chooseCardType(value: CardType) {
    setCardType(value); localStorage.setItem('wortkarten-card-type', value);
  }

  const canScan = Boolean(file && deckName && consent && status?.configured && status.anki === 'connected');
  const needsSetup = Boolean(status && !status.configured);
  const showSetup = Boolean(ON_PC && status && (needsSetup || showSettings));

  return <div className="bridge-page">
    <header className="bridge-topbar">
      <a className="bridge-brand" href="#top"><span className="bridge-logo"><BookOpen size={18}/></span> wortkarten<span className="bridge-accent">.</span></a>
      <div className="bridge-header-actions">
        <span className={`connection-pill ${status?.anki === 'connected' ? 'is-connected' : 'is-disconnected'}`}><span className="connection-dot"/>{status?.anki === 'connected' ? 'Anki connected' : 'Anki offline'}</span>
        <button className="header-icon" title="Refresh connection and decks" onClick={() => void refresh()}><RefreshCw size={16}/></button>
        {ON_PC && status?.configured && <button className="header-icon" title="Bridge settings" aria-label="Bridge settings" onClick={() => setShowSettings((open) => !open)}><Settings size={16}/></button>}
      </div>
    </header>

    <main id="top" className="bridge-main">
      {status?.lan_access && <div className="bridge-message message-warning"><CircleAlert size={16}/><span><b>Trusted network only:</b> this bridge has no sign-in. Any device that can reach this PC can request cards be added to Anki. Do not use public Wi-Fi or expose this port to the internet.</span></div>}
      <section className="bridge-intro">
        <div className="bridge-eyebrow"><span/> WORKBOOK TO ANKI, IN ONE FLOW</div>
        <h1>Page in.<br/><em>Practice on.</em></h1>
        <p>Snap a vocabulary list or any textbook page. Check the cards. Add them straight to your Anki deck.</p>
        <div className="flow-steps"><span className="flow-active"><b>01</b> Scan</span><i/><span><b>02</b> Preview</span><i/><span><b>03</b> Add</span></div>
        <div className="bridge-info"><span><Wifi size={16}/></span><div><b>Phone + PC on one network</b><small>{status?.bridge_hosts?.length ? `Open ${status.bridge_hosts.map((host) => `http://${host}:${status.bridge_port}`).join(' or ')} on your phone.` : 'Phone hotspot or home Wi-Fi both work. Open the network URL printed in the PC terminal.'}</small></div></div>
      </section>

      {showSetup && status ? <SetupCard settings={status} request={request} onChanged={refresh} onClose={needsSetup ? undefined : () => setShowSettings(false)}/>
      : needsSetup ? <section className="scan-card setup-card"><div className="scan-card-head"><div><small>SETUP NEEDED</small><h2>Finish setup on the PC</h2></div></div><p className="setup-intro">This bridge is not connected to the extraction service yet. Open the bridge on the PC that runs it and enter the access code there, then reload this page.</p></section>
      : <section className="scan-card">
        <div className="scan-card-head"><div><small>NEW BATCH</small><h2>Scan a page</h2></div><span className="batch-badge"><Sparkles size={14}/> MULTIMODAL</span></div>
        <span className="input-label" id="card-type-label">What's on the page?</span>
        <div className="mode-toggle" role="radiogroup" aria-labelledby="card-type-label">
          <button role="radio" aria-checked={cardType === 'vocabulary'} className={cardType === 'vocabulary' ? 'is-active' : ''} onClick={() => chooseCardType('vocabulary')} disabled={busy || Boolean(batch)}><Languages size={15}/><span><b>Vocabulary list</b><small>Word pairs, both directions</small></span></button>
          <button role="radio" aria-checked={cardType === 'qa'} className={cardType === 'qa' ? 'is-active' : ''} onClick={() => chooseCardType('qa')} disabled={busy || Boolean(batch)}><NotebookText size={15}/><span><b>Textbook page</b><small>Questions on any subject</small></span></button>
        </div>
        {cardType === 'vocabulary' ? <>
          <label className="input-label mode-detail" htmlFor="pair-select">Vocabulary languages</label>
          <div className="select-control"><Languages size={16}/><select id="pair-select" value={languagePair} onChange={(event) => setLanguagePair(event.target.value as LanguagePair)} disabled={busy || Boolean(batch)}><option value="en-de">English ↔ German</option><option value="fr-de">French ↔ German</option></select><ChevronDown size={15}/></div>
        </> : <p className="mode-hint">Question and answer cards about the page's key facts, written in the page's language.</p>}
        {status?.anki !== 'connected' && <div className="inline-warning"><CircleAlert size={15}/><span>{status?.anki_error || 'Connect to the PC bridge to check Anki. Ensure Anki Desktop and AnkiConnect are running on the PC.'}</span></div>}
        <div className={`photo-drop ${previewUrl ? 'photo-selected' : ''}`} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); chooseFile(event.dataTransfer.files[0]); }}>
          {previewUrl ? <><img src={previewUrl} alt="Page preview"/><div className="photo-caption"><FileImage size={14}/><span>{file?.name}</span><button onClick={() => chooseFile()} aria-label="Remove selected image"><X size={15}/></button></div></> : <><input ref={input} type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={(event) => chooseFile(event.target.files?.[0])}/><button className="photo-upload-icon" onClick={() => input.current?.click()} aria-label="Take or choose a photo"><Upload size={20}/></button><b>Take a photo or choose a page</b><span>JPG, PNG or WebP · up to 12 MB</span><button className="browse-photo" onClick={() => input.current?.click()}>Choose image <ArrowRight size={14}/></button></>}
        </div>
        <label className="input-label deck-label" htmlFor="deck-select">Add new cards to</label>
        {createDeckMode ? <div className="new-deck-row"><input value={newDeck} onChange={(event) => setNewDeck(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') void createDeck(); }} placeholder="New Anki deck name" maxLength={100}/><button onClick={() => void createDeck()} disabled={busy || !newDeck.trim()}><Check size={15}/> Create</button><button className="cancel-icon" aria-label="Cancel deck creation" onClick={() => setCreateDeckMode(false)}><X size={16}/></button></div> : <div className="deck-select-row"><div className="select-control"><BookOpen size={16}/><select id="deck-select" value={deckName} onChange={(event) => { setDeckName(event.target.value); localStorage.setItem('wortkarten-deck-name', event.target.value); }} disabled={!decks.length || Boolean(batch)}><option value="">{decks.length ? 'Choose a deck' : 'No Anki decks found'}</option>{decks.map((deck) => <option key={deck.id} value={deck.name}>{deck.name}</option>)}</select><ChevronDown size={15}/></div><button className="create-deck-button" onClick={() => setCreateDeckMode(true)} disabled={Boolean(batch)}><Plus size={15}/> New deck</button></div>}
        <label className="consent-box"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} disabled={!file || busy}/><span><b>Send this page to {status?.service_host || 'the hosted service'} for extraction.</b><small>The image is sent to the configured cloud service for one extraction request. It is not saved by this bridge. Review your service's retention and cost terms.</small></span></label>
        <button className="scan-button" onClick={() => void scanPage()} disabled={!canScan || busy}>{busy ? <><LoaderCircle size={17} className="spin"/> Sending page…</> : <><ScanLine size={17}/> Extract and check duplicates <ArrowRight size={16}/></>}</button>
        <div className="scan-card-footer"><span><ShieldCheck size={14}/> Image kept in bridge memory</span><span><Cloud size={14}/> Hosted processing with consent</span></div>
      </section>}

      {(error || notice) && <div className={`bridge-message ${error ? 'message-error' : 'message-success'}`} role="status">{error || notice}<button onClick={() => { setError(''); setNotice(''); }} aria-label="Dismiss"><X size={15}/></button></div>}

      {batch && <section id="preview" className="preview-section">
        <div className="preview-header"><div><small>STEP 02 · REVIEW BEFORE ADDING</small><h2>Preview the cards</h2><p>Target deck: <b>{batch.deck_name}</b> · approve the {batch.card_type === 'qa' ? 'questions' : 'words'} before anything is sent to Anki.</p></div><div className="preview-total"><b>{selectedCount}</b><span>new notes</span></div></div>
        {duplicateCount > 0 && <div className="duplicate-banner"><CircleAlert size={17}/><span><b>{duplicateCount} possible duplicate{duplicateCount === 1 ? '' : 's'} found in this deck.</b> They are unchecked and will not be added.</span></div>}
        <div className="card-list">
          <div className="card-list-head"><span>{batch.card_type === 'qa' ? 'QUESTION / ANSWER' : 'WORD PAIR'}</span><span>CARDS CREATED</span><span>ADD</span></div>
          {batch.entries.map((entry) => <article className={`preview-row ${entry.duplicate ? 'is-duplicate' : ''}`} key={entry.id}>
            {batch.card_type === 'qa'
              ? <div className="preview-pair is-qa">
                <label className="qa-field"><span>Q</span><textarea rows={2} maxLength={500} value={entry.german} onChange={(event) => updateEntry(entry.id, 'german', event.target.value)} onBlur={() => void saveEdit(entry)} aria-label="Edit question"/></label>
                <label className="qa-field"><span>A</span><textarea rows={2} maxLength={500} value={entry.other} onChange={(event) => updateEntry(entry.id, 'other', event.target.value)} onBlur={() => void saveEdit(entry)} aria-label="Edit answer"/></label>
                {entry.duplicate && <span className="duplicate-tag"><CircleAlert size={12}/> Already in deck</span>}
              </div>
              : <div className="preview-pair"><input value={entry.german} maxLength={300} onChange={(event) => updateEntry(entry.id, 'german', event.target.value)} onBlur={() => void saveEdit(entry)} aria-label="Edit German term"/><span className="pair-separator">↔</span><input value={entry.other} maxLength={300} onChange={(event) => updateEntry(entry.id, 'other', event.target.value)} onBlur={() => void saveEdit(entry)} aria-label={`Edit ${pairName(batch.language_pair)} term`}/>{entry.duplicate && <span className="duplicate-tag"><CircleAlert size={12}/> Already in deck</span>}</div>}
            <div className="card-directions">{batch.card_type === 'qa'
              ? <span>QUESTION → ANSWER</span>
              : <><span>DE → {pairName(batch.language_pair).slice(0, 2).toUpperCase()}</span><span>{pairName(batch.language_pair).slice(0, 2).toUpperCase()} → DE</span></>}</div>
            <label className="include-switch" title={entry.duplicate ? 'Duplicate is skipped by default' : 'Include this note'}><input type="checkbox" checked={includeIds.includes(entry.id)} disabled={entry.duplicate || entry.state !== 'pending'} onChange={() => toggleEntry(entry)}/><span className="switch-track"/></label>
            {entry.duplicate && <small className="duplicate-details">Existing note #{entry.duplicate_note_id ?? 'multiple'} will not be modified.</small>}
          </article>)}
          {!batch.entries.length && <div className="no-entries">No cards were returned. Try scanning a clearer page.</div>}
        </div>
        <div className="preview-actions"><span><ShieldCheck size={14}/> Existing notes are never edited; Anki schedules only the new cards.</span><button className="add-button" disabled={!selectedCount || adding} onClick={() => setConfirming(true)}><Check size={16}/> Add {selectedCount} note{selectedCount === 1 ? '' : 's'} to Anki <ArrowRight size={15}/></button></div>
        {confirming && <div className="confirm-panel"><div><b>Ready to add {selectedCount} new note{selectedCount === 1 ? '' : 's'}?</b><span>Each note creates {batch.card_type === 'qa' ? 'one card' : 'two cards'} in “{batch.deck_name}”. Existing notes and their review schedules will not be changed.</span></div><button className="confirm-add" onClick={() => void confirmAdd()} disabled={adding}>{adding ? <><LoaderCircle size={15} className="spin"/> Adding…</> : 'Confirm and add'}</button><button className="cancel-confirm" onClick={() => setConfirming(false)} disabled={adding}>Cancel</button></div>}
      </section>}

      <aside className="bridge-prerequisite"><CircleHelp size={16}/><span><b>First time?</b> The PC needs Anki Desktop with AnkiConnect installed and running. The bridge sends API calls to Anki on the same PC; the phone never connects to Anki directly. Keep the bridge on a trusted private network; LAN API calls are not authenticated.</span></aside>
    </main>
    <footer className="bridge-footer"><span>wortkarten<span className="bridge-accent">.</span></span><span>{cardType === 'qa' ? 'Textbook pages' : `${pairName(languagePair)} ↔ German`} · Anki local bridge</span></footer>
  </div>;
}
