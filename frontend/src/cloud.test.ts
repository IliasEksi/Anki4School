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
    const form = scanForm(files, 'vocabulary', 'fr-de');
    expect((form.getAll('image') as File[]).map((file) => file.name)).toEqual(['page1.jpg', 'page2.jpg', 'page3.jpg']);
    expect(form.get('language_pair')).toBe('fr-de');
  });
});
