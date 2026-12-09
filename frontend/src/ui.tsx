// Pieces shared by the PC and phone screens.
import { useEffect, useRef, useState } from 'react';
import { Camera, Check, CircleAlert, ImageUp, LoaderCircle, X } from 'lucide-react';
import { preparePhoto } from './photo';
import { isCardType, isPair, LANGUAGE_NAMES, LEARNED_LANGUAGES, pairNames, TRANSLATION_LANGUAGES, type CardType, type Learned, type Pair, type Translation } from './cards';

// What can be scanned, per language. A new page kind is a new PAGE_TYPES entry
// listed under the languages that support it.
export const PAGE_TYPES: Record<CardType, { label: string; detail: string }> = {
  vocabulary: { label: 'Vocab sheet', detail: 'word list' },
  textbook: { label: 'Textbook page', detail: 'any page' },
};
export const LANGUAGES: { code: Learned; pageTypes: CardType[] }[] = LEARNED_LANGUAGES.map((code) => ({ code, pageTypes: ['vocabulary', 'textbook'] }));

export type Selection = { learned: Learned; translation: Translation; cardType: CardType };
const LANGUAGE_KEY = 'wortkarten-language';
const TRANSLATION_KEY = 'wortkarten-translation';
const CARD_TYPE_KEY = 'wortkarten-card-type';
const LEGACY_PAIR_KEY = 'wortkarten-language-pair';

/** The selection from stored values, with fallbacks for missing, outdated or
 *  impossible ones (a stored 'qa', or learning and translating into English). */
export function resolveSelection(values: { language?: string | null; translation?: string | null; cardType?: string | null; legacyPair?: string | null }): Selection {
  const fromLegacy = values.legacyPair === 'fr-de' ? 'fr' : values.legacyPair === 'en-de' ? 'en' : null;
  const language = LANGUAGES.find((option) => option.code === (values.language ?? fromLegacy)) ?? LANGUAGES[0];
  const cardType = language.pageTypes.find((type) => type === values.cardType) ?? language.pageTypes[0];
  let translation = TRANSLATION_LANGUAGES.find((code) => code === values.translation) ?? TRANSLATION_LANGUAGES[0];
  if (translation === language.code) translation = TRANSLATION_LANGUAGES.find((code) => code !== language.code)!;
  return { learned: language.code, translation, cardType };
}

export const selectionPair = (selection: Selection): Pair => `${selection.learned}-${selection.translation}`;

/** The language and page kind chosen on the scan screen, remembered between visits. */
export function useSelection() {
  // The user's choices as made; the selection derived from them. Learning
  // English switches the translation to German without forgetting a preferred English.
  const [chosen, setChosen] = useState(() => {
    const initial = resolveSelection({ language: stored(LANGUAGE_KEY), translation: stored(TRANSLATION_KEY), cardType: stored(CARD_TYPE_KEY), legacyPair: stored(LEGACY_PAIR_KEY) });
    return { language: initial.learned as string, translation: stored(TRANSLATION_KEY) ?? initial.translation, cardType: initial.cardType as string };
  });
  const selection = resolveSelection(chosen);
  function choose(change: Partial<Selection>) {
    const next = {
      language: change.learned ?? chosen.language,
      translation: change.translation ?? chosen.translation,
      // A page kind the next language lacks falls back to its first one.
      cardType: change.cardType ?? chosen.cardType,
    };
    setChosen(next);
    store(LANGUAGE_KEY, next.language); store(TRANSLATION_KEY, next.translation); store(CARD_TYPE_KEY, next.cardType);
  }
  return { selection, pair: selectionPair(selection), cardType: selection.cardType, choose };
}

/** First the language, then what kind of page of it; plus the translation language. */
export function LanguagePicker({ selection, onChange, disabled }: { selection: Selection; onChange: (change: Partial<Selection>) => void; disabled?: boolean }) {
  const language = LANGUAGES.find((option) => option.code === selection.learned) ?? LANGUAGES[0];
  return <div className="picker">
    <div className="segmented" role="radiogroup" aria-label="Language you learn">
      {LANGUAGES.map((option) => <button key={option.code} role="radio" aria-checked={selection.learned === option.code} className={selection.learned === option.code ? 'is-active' : ''} onClick={() => onChange({ learned: option.code })} disabled={disabled}><b>{LANGUAGE_NAMES[option.code]}</b></button>)}
    </div>
    <div className="segmented segmented-sub" role="radiogroup" aria-label="What's on the page?">
      {language.pageTypes.map((type) => <button key={type} role="radio" aria-label={`${PAGE_TYPES[type].label} (${PAGE_TYPES[type].detail})`} aria-checked={selection.cardType === type} className={selection.cardType === type ? 'is-active' : ''} onClick={() => onChange({ cardType: type })} disabled={disabled}><b>{PAGE_TYPES[type].label}</b><small>{PAGE_TYPES[type].detail}</small></button>)}
    </div>
    <label className="translate-into">
      Translate into
      <select value={selection.translation} onChange={(event) => onChange({ translation: event.target.value as Translation })} disabled={disabled}>
        {TRANSLATION_LANGUAGES.filter((code) => code !== selection.learned).map((code) => <option key={code} value={code}>{LANGUAGE_NAMES[code]}</option>)}
      </select>
    </label>
  </div>;
}

/** "Russian → German · Textbook page" for a stored page. */
export function pageLabel(batch: { card_type: string; language_pair: string }): string {
  if (!isPair(batch.language_pair) || !isCardType(batch.card_type)) return 'Older page';
  const names = pairNames(batch.language_pair);
  return `${names.learned} → ${names.translation} · ${PAGE_TYPES[batch.card_type].label}`;
}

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
