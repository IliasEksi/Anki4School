// Prepares a page photo on the phone before it is uploaded:
// - applies the EXIF orientation, so a sideways photo reaches the model upright;
// - scales it so the long edge is at most MAX_EDGE (small print stays legible,
//   the upload stays far below the 12 MB limit) and re-encodes it as JPEG,
//   which also drops EXIF metadata such as the GPS position;
// - checks for photos that are too dark, blurry or small to read well.
// If the browser cannot decode the image, the original file is used unchanged.

const MAX_EDGE = 3072;
const JPEG_QUALITY = 0.9;
// Quality checks run on a copy with this long edge.
const CHECK_EDGE = 1024;
const MIN_EDGE = 1200;
const DARK_MEAN = 70;
// Variance of the Laplacian of the grey image: low means few sharp edges.
// Kept low on purpose, so only clearly blurred shots get a warning.
const BLUR_VARIANCE = 40;

export type PreparedPhoto = { file: File; warning: string };

function canvas(width: number, height: number) {
  const element = document.createElement('canvas');
  element.width = width; element.height = height;
  const context = element.getContext('2d');
  if (!context) throw new Error('no 2d canvas');
  return { element, context };
}

function scaled(width: number, height: number, maxEdge: number) {
  const ratio = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}

export function photoWarning(bitmap: ImageBitmap): string {
  const { width, height } = scaled(bitmap.width, bitmap.height, CHECK_EDGE);
  const { context } = canvas(width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  const pixels = context.getImageData(0, 0, width, height).data;
  const grey = new Float32Array(width * height);
  let sum = 0;
  for (let index = 0; index < grey.length; index += 1) {
    const value = 0.299 * pixels[index * 4] + 0.587 * pixels[index * 4 + 1] + 0.114 * pixels[index * 4 + 2];
    grey[index] = value; sum += value;
  }
  if (sum / grey.length < DARK_MEAN) return 'This photo looks dark. Words may be misread — retake it in better light if you can.';
  let count = 0; let mean = 0; let squares = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const at = y * width + x;
      const laplacian = grey[at - width] + grey[at + width] + grey[at - 1] + grey[at + 1] - 4 * grey[at];
      count += 1; mean += laplacian; squares += laplacian * laplacian;
    }
  }
  if (count) {
    mean /= count;
    if (squares / count - mean * mean < BLUR_VARIANCE) return 'This photo looks blurry. Words may be misread — hold the phone still and retake it if you can.';
  }
  if (Math.max(bitmap.width, bitmap.height) < MIN_EDGE) return 'This photo is small. Words may be misread — a full-size photo of the page works better.';
  return '';
}

export async function preparePhoto(input: File): Promise<PreparedPhoto> {
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(input, { imageOrientation: 'from-image' }); }
  catch { return { file: input, warning: '' }; }
  try {
    const warning = photoWarning(bitmap);
    const { width, height } = scaled(bitmap.width, bitmap.height, MAX_EDGE);
    const { element, context } = canvas(width, height);
    context.fillStyle = '#fff'; // transparent PNG areas would turn black in a JPEG
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => element.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
    if (!blob) return { file: input, warning };
    const name = (input.name.replace(/\.[^.]*$/, '') || 'page') + '.jpg';
    return { file: new File([blob], name, { type: 'image/jpeg' }), warning };
  } catch {
    return { file: input, warning: '' };
  } finally {
    bitmap.close();
  }
}

// Several consecutive pages go up in one request and are read together.
export const MAX_PAGES = 6;

/** Appends pages up to MAX_PAGES; returns the new list and how many did not fit. */
export function addPages<T>(pages: T[], added: T[], max = MAX_PAGES): { pages: T[]; skipped: number } {
  const room = Math.max(0, max - pages.length);
  return { pages: [...pages, ...added.slice(0, room)], skipped: Math.max(0, added.length - room) };
}

/** Moves the page with this id one place earlier (-1) or later (+1); unchanged at either end. */
export function movePage<T extends { id: string }>(pages: T[], id: string, delta: -1 | 1): T[] {
  const from = pages.findIndex((page) => page.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= pages.length) return pages;
  const next = [...pages];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}
