// The phone is only the camera: it uploads page photos to the cloud, and the
// PC tab collects the cards for review. It never talks to the PC directly, so
// it works on any network, mobile data included.
import { useEffect, useState } from 'react';
import { BookOpen, LoaderCircle, QrCode, RefreshCw, Send } from 'lucide-react';
import { CloudError, loadPhonePairing, savePhonePairing, sessionStatus, takePairingFromUrl, uploadScan, type PhonePairing } from './cloud';
import { Banner, InstructionsField, LanguagePicker, message, PhotoPicker, plural, timeAgo, useInstructions, usePhotos, useSelection } from './ui';

const STATUS_POLL_MS = 10_000;
// The PC tab refreshes its "seen" time at most every 30 s while it is open.
const PC_ONLINE_MS = 90_000;

export default function PhoneApp() {
  const [pairing, setPairing] = useState<PhonePairing | null>(() => {
    const fromUrl = takePairingFromUrl();
    if (fromUrl) { savePhonePairing(fromUrl); return fromUrl; }
    return loadPhonePairing();
  });
  const [pcSeenAt, setPcSeenAt] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const { selection, pair, choose } = useSelection();
  const instructions = useInstructions();
  const photos = usePhotos(setError);

  function forget(reason: string) {
    savePhonePairing(null);
    setPairing(null);
    setError(reason);
  }

  async function checkStatus() {
    if (!pairing) return;
    setChecking(true);
    try {
      setPcSeenAt((await sessionStatus(pairing)).pc_seen_at);
    } catch (caught) {
      if (caught instanceof CloudError && caught.status === 401) forget(caught.message);
    } finally { setChecking(false); }
  }

  useEffect(() => {
    if (!pairing) return;
    void checkStatus();
    const poll = window.setInterval(() => { if (document.visibilityState === 'visible') void checkStatus(); }, STATUS_POLL_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') void checkStatus(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { window.clearInterval(poll); document.removeEventListener('visibilitychange', onVisible); };
  }, [pairing]);

  async function send() {
    if (!pairing || !photos.files.length || !consent) return;
    const pages = photos.files.length;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await uploadScan(pairing, photos.files, pair, instructions.text);
      const noun = 'word';
      const pcOpen = pcSeenAt && Date.now() - Date.parse(pcSeenAt) < PC_ONLINE_MS;
      setNotice(`${plural(result.rows, noun)} from ${plural(pages, 'page')} sent to the PC. ${pcOpen ? 'Review and add them there.' : 'They wait there until you open Wortkarten on the PC (up to a day).'}`);
      photos.clear();
      setConsent(false);
      instructions.used();
      window.scrollTo({ top: 0 });
    } catch (caught) {
      if (caught instanceof CloudError && caught.status === 401) forget(caught.message);
      else setError(message(caught));
    } finally { setBusy(false); }
  }

  const pcOnline = Boolean(pcSeenAt && Date.now() - Date.parse(pcSeenAt) < PC_ONLINE_MS);

  return <div className="app">
    <header className="topbar">
      <span className="brand"><BookOpen size={20}/> wortkarten</span>
      {pairing && <button className={`status ${pcSeenAt === null ? '' : pcOnline ? 'is-ok' : 'is-off'}`} onClick={() => void checkStatus()} disabled={checking} title="Check whether the PC is open">
        <span className="status-dot"/>{pcSeenAt === null ? 'Connecting…' : pcOnline ? 'PC ready' : 'PC closed'}
        <RefreshCw size={14} className={checking ? 'spin' : ''}/>
      </button>}
    </header>

    <main className="content">
      {!pairing
        ? <section className="panel">
            <h1>Pair this phone</h1>
            {error && <Banner error={error} notice="" onClose={() => setError('')}/>}
            <div className="info-row"><QrCode size={18}/><div><b>Scan the code shown on the PC</b><small>Open {window.location.host} on the PC that runs Anki, then point this phone's camera at the code there. You only need to do this once.</small></div></div>
          </section>
        : <section className="scan">
            {pcSeenAt !== null && !pcOnline && <div className="alert alert-warning" role="status"><span>Wortkarten isn't open on the PC{pcSeenAt ? ` (last seen ${timeAgo(pcSeenAt)})` : ''}. You can keep scanning: pages wait for the PC for up to a day.</span></div>}
            <LanguagePicker selection={selection} onChange={choose} disabled={busy}/>
            <PhotoPicker photos={photos} busy={busy} onPhone/>
            <InstructionsField instructions={instructions} disabled={busy}/>
            {photos.files.length > 0 && <label className="check-row">
              <input name="consent" type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} disabled={busy}/>
              <span><b>Send {photos.files.length === 1 ? 'this photo' : `these ${photos.files.length} photos`} to {window.location.host}</b><small>Used once to read the {photos.files.length === 1 ? 'page' : 'pages'}, then discarded. Only the cards are kept until the PC collects them.</small></span>
            </label>}
            <Banner error={error} notice={notice} onClose={() => { setError(''); setNotice(''); }}/>
            <button className="button-primary" onClick={() => void send()} disabled={!photos.files.length || photos.preparing || !consent || busy}>
              {busy ? <><LoaderCircle size={20} className="spin"/> {photos.files.length > 1 ? `Reading ${photos.files.length} pages…` : 'Reading the page…'}</> : <><Send size={20}/> Send to the PC</>}
            </button>
          </section>}
    </main>
  </div>;
}
