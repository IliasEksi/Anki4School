// Pieces shared by the PC and phone screens.
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type RefObject } from 'react';
import { Camera, Check, ChevronLeft, ChevronRight, CircleAlert, ImageUp, LoaderCircle, Plus, X } from 'lucide-react';
import { addPages, MAX_PAGES, movePage, preparePhoto } from './photo';
import { isCardType, isPair, LANGUAGE_NAMES, LEARNED_LANGUAGES, pairNames, TRANSLATION_LANGUAGES, type CardType, type Learned, type Pair, type Translation } from './cards';
import { CloudError } from './cloud';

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
      <select name="translation" value={selection.translation} onChange={(event) => onChange({ translation: event.target.value as Translation })} disabled={disabled}>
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
  if (!(error instanceof Error)) return 'Something went wrong. Please try again.';
  // A server-side failure carries the id of its log record (cloud/logs.sh <ref>).
  const ref = error instanceof CloudError && error.status >= 500 && error.requestId ? ` (Ref: ${error.requestId})` : '';
  return error.message + ref;
}

export function stored(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function store(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* private mode: just don't remember */ }
}

export type PagePhoto = { id: string; file: File; warning: string; previewUrl: string };

/** The chosen page photos, in reading order, each prepared (oriented, scaled,
 *  re-encoded) for upload. They are sent together and read as one document. */
export function usePhotos(onError: (text: string) => void) {
  const [pages, setPages] = useState<PagePhoto[]>([]);
  const [preparing, setPreparing] = useState(0);
  // Bumped by clear(), so photos still being prepared are dropped.
  const generation = useRef(0);
  const urls = useRef(new Set<string>());
  useEffect(() => () => { for (const url of urls.current) URL.revokeObjectURL(url); }, []);

  function release(page: PagePhoto) { URL.revokeObjectURL(page.previewUrl); urls.current.delete(page.previewUrl); }

  async function prepare(files: File[]): Promise<PagePhoto[]> {
    const usable = files.filter((file) => ['image/jpeg', 'image/png', 'image/webp'].includes(file.type));
    if (usable.length < files.length) onError('Choose JPG, PNG or WebP images.');
    return Promise.all(usable.map(async (file) => {
      const prepared = await preparePhoto(file);
      const previewUrl = URL.createObjectURL(prepared.file);
      urls.current.add(previewUrl);
      return { id: crypto.randomUUID(), file: prepared.file, warning: prepared.warning, previewUrl };
    }));
  }

  /** Adds pages at the end, or replaces the page `replaceId` with the first file (Retake). */
  async function add(files: File[], replaceId?: string) {
    if (!files.length) return;
    const current = generation.current;
    if (!replaceId && pages.length + files.length > MAX_PAGES) files = files.slice(0, Math.max(0, MAX_PAGES - pages.length));
    if (!files.length) { onError(`At most ${MAX_PAGES} pages can be read together. Send these first.`); return; }
    setPreparing((count) => count + files.length);
    try {
      const prepared = await prepare(replaceId ? files.slice(0, 1) : files);
      if (current !== generation.current) { prepared.forEach(release); return; }
      setPages((list) => {
        if (replaceId) {
          const old = list.find((page) => page.id === replaceId);
          if (!old || !prepared[0]) return addPages(list, prepared).pages;
          release(old);
          return list.map((page) => page.id === replaceId ? prepared[0] : page);
        }
        const result = addPages(list, prepared);
        prepared.slice(prepared.length - result.skipped).forEach(release);
        if (result.skipped) onError(`At most ${MAX_PAGES} pages can be read together. Send these first.`);
        return result.pages;
      });
    } finally {
      setPreparing((count) => count - files.length);
    }
  }

  function remove(id: string) {
    setPages((list) => { const page = list.find((item) => item.id === id); if (page) release(page); return list.filter((item) => item.id !== id); });
  }

  function move(id: string, delta: -1 | 1) { setPages((list) => movePage(list, id, delta)); }

  function clear() {
    generation.current++;
    setPages((list) => { list.forEach(release); return []; });
  }

  return { pages, files: pages.map((page) => page.file), preparing: preparing > 0, add, remove, move, clear };
}

export function PhotoPicker({ photos, busy, onPhone }: { photos: ReturnType<typeof usePhotos>; busy: boolean; onPhone: boolean }) {
  const cameraInput = useRef<HTMLInputElement>(null);
  const galleryInput = useRef<HTMLInputElement>(null);
  const replacing = useRef<string | undefined>(undefined);
  const primary = onPhone ? cameraInput : galleryInput;
  const { pages } = photos;
  const full = pages.length >= MAX_PAGES;

  function pick(input: RefObject<HTMLInputElement | null>, replaceId?: string) {
    replacing.current = replaceId;
    input.current?.click();
  }
  function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = '';
    void photos.add(files, replacing.current);
    replacing.current = undefined;
  }
  function onDrop(event: DragEvent) {
    event.preventDefault();
    if (!busy) void photos.add([...event.dataTransfer.files]);
  }

  const inputs = <>
    <input ref={cameraInput} name="camera-photo" aria-label="Take a photo" className="hidden-input" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={onFiles}/>
    <input ref={galleryInput} name="gallery-photos" aria-label="Choose photos" className="hidden-input" type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={onFiles}/>
  </>;

  if (!pages.length && !photos.preparing) {
    return <>
      {inputs}
      <div className="photo-empty" onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
        <button className={`photo ${onPhone ? '' : 'photo-compact'}`} onClick={() => pick(primary)}>
          {onPhone ? <Camera size={32}/> : <ImageUp size={28}/>}
          <b>{onPhone ? 'Photograph a page' : 'Choose page photos'}</b>
          <span>{onPhone ? 'Hold the phone straight over the page, fill the screen with it, in good light. You can add more pages next.' : `or drop images here (up to ${MAX_PAGES} pages, in reading order)`}</span>
        </button>
        {onPhone && <button className="link-button" onClick={() => pick(galleryInput)}><ImageUp size={16}/> Choose from gallery</button>}
      </div>
    </>;
  }

  return <>
    {inputs}
    <ol className="pages" aria-label="Pages to send, in reading order" onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
      {pages.map((page, index) => <li key={page.id} className="page">
        <img src={page.previewUrl} alt={`Page ${index + 1}`}/>
        <span className="page-number">{index + 1}</span>
        <button className="photo-remove" onClick={() => photos.remove(page.id)} disabled={busy} aria-label={`Remove page ${index + 1}`}><X size={16}/></button>
        {pages.length > 1 && <div className="page-move">
          <button onClick={() => photos.move(page.id, -1)} disabled={busy || index === 0} aria-label={`Move page ${index + 1} earlier`}><ChevronLeft size={16}/></button>
          <button onClick={() => photos.move(page.id, 1)} disabled={busy || index === pages.length - 1} aria-label={`Move page ${index + 1} later`}><ChevronRight size={16}/></button>
        </div>}
        {page.warning && <div className="page-warning" title={page.warning}>
          <CircleAlert size={14}/>
          <button className="link-button" onClick={() => pick(primary, page.id)} disabled={busy}>{onPhone ? 'Retake' : 'Replace'}</button>
        </div>}
      </li>)}
      {photos.preparing && <li className="page page-preparing" role="status"><LoaderCircle size={24} className="spin"/><span>Preparing…</span></li>}
      {!full && !photos.preparing && <li className="page page-add">
        <button onClick={() => pick(primary)} disabled={busy}>{onPhone ? <Camera size={24}/> : <Plus size={24}/>}<span>Add page</span></button>
        {onPhone && <button className="link-button" onClick={() => pick(galleryInput)} disabled={busy}>Gallery</button>}
      </li>}
    </ol>
    {pages.filter((page) => page.warning).map((page) => <div key={page.id} className="alert alert-warning photo-warning" role="status">
      <CircleAlert size={16}/>
      <span>Page {pages.indexOf(page) + 1}: {page.warning}</span>
    </div>)}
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
