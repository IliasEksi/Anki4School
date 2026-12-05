// Pieces shared by the PC and phone screens.
import { useEffect, useRef, useState } from 'react';
import { Camera, Check, CircleAlert, ImageUp, LoaderCircle, X } from 'lucide-react';
import { preparePhoto } from './photo';
import type { CardType, Pair } from './cards';

// One switch covers both the card type and the language pair.
export type Mode = Pair | 'qa';
export const MODES: { mode: Mode; label: string; detail: string }[] = [
  { mode: 'en-de', label: 'English', detail: '↔ German' },
  { mode: 'fr-de', label: 'French', detail: '↔ German' },
  { mode: 'qa', label: 'Textbook', detail: 'Q&A cards' },
];
const PAIR_KEY = 'wortkarten-language-pair';
const CARD_TYPE_KEY = 'wortkarten-card-type';

export const pairName = (pair: string) => pair === 'fr-de' ? 'French' : 'English';
export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

export function stored(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function store(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* private mode: just don't remember */ }
}

/** The page kind chosen on the scan screen, remembered between visits. */
export function useMode() {
  const [cardType, setCardType] = useState<CardType>(() => stored(CARD_TYPE_KEY) === 'qa' ? 'qa' : 'vocabulary');
  const [languagePair, setLanguagePair] = useState<Pair>(() => stored(PAIR_KEY) === 'fr-de' ? 'fr-de' : 'en-de');
  const mode: Mode = cardType === 'qa' ? 'qa' : languagePair;
  function chooseMode(next: Mode) {
    const nextType: CardType = next === 'qa' ? 'qa' : 'vocabulary';
    setCardType(nextType); store(CARD_TYPE_KEY, nextType);
    if (next !== 'qa') { setLanguagePair(next); store(PAIR_KEY, next); }
  }
  return { cardType, languagePair, mode, chooseMode };
}

export function ModeSwitch({ mode, onChange, disabled }: { mode: Mode; onChange: (mode: Mode) => void; disabled?: boolean }) {
  return <div className="segmented" role="radiogroup" aria-label="What's on the page?">
    {MODES.map((option) => <button key={option.mode} role="radio" aria-label={`${option.label} ${option.detail}`} aria-checked={mode === option.mode} className={mode === option.mode ? 'is-active' : ''} onClick={() => onChange(option.mode)} disabled={disabled}><b>{option.label}</b><small>{option.detail}</small></button>)}
  </div>;
}

/** The chosen page photo, prepared (oriented, scaled, re-encoded) for upload. */
export function usePhoto(onError: (text: string) => void) {
  const [file, setFile] = useState<File | null>(null);
  const [warning, setWarning] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [previewUrl, setPreviewUrl] = useState('');
  const choice = useRef(0);
  useEffect(() => {
    if (!file) { setPreviewUrl(''); return; }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  async function choose(value?: File) {
    const current = ++choice.current;
    setFile(null); setWarning('');
    if (!value) { setPreparing(false); return; }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(value.type)) { setPreparing(false); onError('Choose a JPG, PNG or WebP image.'); return; }
    setPreparing(true);
    const prepared = await preparePhoto(value);
    if (current !== choice.current) return; // another photo was chosen meanwhile
    setFile(prepared.file); setWarning(prepared.warning); setPreparing(false);
  }
  return { file, warning, preparing, previewUrl, choose };
}

export function PhotoPicker({ photo, busy, onPhone }: { photo: ReturnType<typeof usePhoto>; busy: boolean; onPhone: boolean }) {
  const cameraInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);
  const primary = onPhone ? cameraInput : galleryInput;
  return <>
    <input ref={cameraInput} className="hidden-input" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={(event) => { void photo.choose(event.target.files?.[0]); event.target.value = ''; }}/>
    <input ref={galleryInput} className="hidden-input" type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => { void photo.choose(event.target.files?.[0]); event.target.value = ''; }}/>
    {photo.preparing
      ? <div className="photo photo-preparing" role="status"><LoaderCircle size={28} className="spin"/><span>Preparing the photo…</span></div>
      : photo.previewUrl
      ? <div className="photo photo-selected">
          <img src={photo.previewUrl} alt="Selected page"/>
          <button className="photo-remove" onClick={() => void photo.choose()} disabled={busy} aria-label="Remove photo"><X size={18}/></button>
        </div>
      : <div className="photo-empty" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void photo.choose(event.dataTransfer.files[0]); }}>
          <button className={`photo ${onPhone ? '' : 'photo-compact'}`} onClick={() => primary.current?.click()}>
            {onPhone ? <Camera size={32}/> : <ImageUp size={28}/>}
            <b>{onPhone ? 'Photograph a page' : 'Choose a page photo'}</b>
            <span>{onPhone ? 'Hold the phone straight over the page, fill the screen with it, in good light' : 'or drop an image here'}</span>
          </button>
          {onPhone && <button className="link-button" onClick={() => galleryInput.current?.click()}><ImageUp size={16}/> Choose from gallery</button>}
        </div>}
    {photo.file && photo.warning && <div className="alert alert-warning photo-warning" role="status">
      <CircleAlert size={16}/>
      <span>{photo.warning}</span>
      <button className="link-button" onClick={() => primary.current?.click()} disabled={busy}>{onPhone ? 'Retake' : 'Choose another'}</button>
    </div>}
  </>;
}

export function Banner({ error, notice, onClose }: { error: string; notice: string; onClose: () => void }) {
  if (!error && !notice) return null;
  return <div className={`alert ${error ? 'alert-error' : 'alert-success'}`} role="status">
    {error ? <CircleAlert size={16}/> : <Check size={16}/>}
    <span>{error || notice}</span>
    <button className="alert-close" onClick={onClose} aria-label="Dismiss"><X size={16}/></button>
  </div>;
}

export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return plural(Math.round(hours / 24), 'day') + ' ago';
}
