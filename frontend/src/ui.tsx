// Pieces shared by the PC and phone screens.
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type RefObject } from 'react';
import { Camera, Check, ChevronLeft, ChevronRight, CircleAlert, ImageUp, LoaderCircle, Plus, X } from 'lucide-react';
import { addPages, MAX_PAGES, movePage, preparePhoto } from './photo';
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
    <input ref={cameraInput} className="hidden-input" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={onFiles}/>
    <input ref={galleryInput} className="hidden-input" type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={onFiles}/>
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
