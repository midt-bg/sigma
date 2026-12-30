import { describe, expect, it } from 'vitest';

import { safeHref } from './safe-link';

describe('the address of a link in the text of the model', () => {
  it.each([
    'https://example.org/a?b=c#d',
    'http://example.org',
    'HTTPS://example.org',
    'mailto:test@example.org',
    '/',
    '/contracts/c:1',
    '/companies?q=%D1%82',
  ])('lets %s through', (address) => expect(safeHref(address)).toBe(address));

  it.each([
    '',
    'example.org',
    'contracts/1',
    '#top',
    '?q=1',
    '//evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    'https:\\\\evil.example',
    'https:evil.example',
    'https://',
    'https://sigma.example@evil.example',
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\u0001javascript:alert(1)',
    ' javascript:alert(1)',
    '\u00a0/x',
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    'blob:https://example.org/x',
    'tel:112',
    'ftp://example.org',
  ])('makes %j plain text', (address) => expect(safeHref(address)).toBeUndefined());
});
