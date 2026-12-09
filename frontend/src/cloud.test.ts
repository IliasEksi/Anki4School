import { describe, expect, it } from 'vitest';
import { decodeAccessCode } from './cloud';

const encode = (url: string, token: string) => 'wk1-' + btoa(`${url} ${token}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('access codes', () => {
  it('round-trips and tolerates line breaks and the /extract suffix', () => {
    const code = encode('https://svc.example/extract', 'abc123');
    expect(decodeAccessCode(code.slice(0, 10) + '\n ' + code.slice(10))).toEqual({ base: 'https://svc.example', token: 'abc123' });
  });

  it('rejects garbage', () => {
    for (const bad of ['', 'hello', 'wk1-!!!', encode('ftp://svc.example', 't'), encode('http://svc.example', 't'), encode('https://svc.example', '')]) {
      expect(() => decodeAccessCode(bad)).toThrow();
    }
  });

  it('allows plain HTTP only for a local service', () => {
    expect(decodeAccessCode(encode('http://127.0.0.1:8080', 't'))).toEqual({ base: 'http://127.0.0.1:8080', token: 't' });
  });
});

describe('scan form', () => {
  it('sends every page as an image field, in order', async () => {
    const { scanForm } = await import('./cloud');
    const files = ['1', '2', '3'].map((n) => new File([n], `page${n}.jpg`, { type: 'image/jpeg' }));
    const form = scanForm(files, 'fr-de');
    expect((form.getAll('image') as File[]).map((file) => file.name)).toEqual(['page1.jpg', 'page2.jpg', 'page3.jpg']);
    expect(form.get('language_pair')).toBe('fr-de');
    // The model works out the page kind; no instruction field when there is none.
    expect(form.get('card_type')).toBe('auto');
    expect(form.has('instructions')).toBe(false);
  });

  it('sends the instruction, trimmed', async () => {
    const { scanForm } = await import('./cloud');
    const form = scanForm([new File(['1'], 'p.jpg', { type: 'image/jpeg' })], 'ru-de', '  only the nouns ');
    expect(form.get('instructions')).toBe('only the nouns');
  });
});

describe('service errors', () => {
  it('keep the request id, and the message names it for server failures', async () => {
    const { CloudError, extractOnPc } = await import('./cloud');
    const { message } = await import('./ui');
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'No English vocabulary was found on the page.' }), { status: 502, headers: { 'X-Request-ID': 'a1b2c3d4e5f6' } });
    try {
      const caught = await extractOnPc('token', [new File(['x'], 'p.jpg', { type: 'image/jpeg' })], 'en-de').catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(CloudError);
      expect((caught as InstanceType<typeof CloudError>).requestId).toBe('a1b2c3d4e5f6');
      expect(message(caught)).toBe('No English vocabulary was found on the page. (Ref: a1b2c3d4e5f6)');
      expect(message(new CloudError('Invalid access code.', 401, 'zzz'))).toBe('Invalid access code.');
    } finally { globalThis.fetch = original; }
  });
});
