import { describe, expect, it } from 'vitest';
import { errorCopy } from './error-copy';

// React Router hands the boundary a Response a loader threw as an ErrorResponse: this shape.
const thrown = (status: number, data: unknown = null) => ({
  status,
  statusText: '',
  internal: false,
  data,
});

describe('errorCopy', () => {
  it('names a missing record as such', () => {
    expect(errorCopy(thrown(404))).toMatchObject({
      kicker: 'Грешка 404',
      title: 'Страницата не е намерена',
      documentTitle: 'Страницата не е намерена — СИГМА',
    });
  });

  it('tells the reader the site is busy for a moment, not broken, on a 503', () => {
    const copy = errorCopy(thrown(503));
    expect(copy.title).toBe('Сайтът е зает в момента');
    expect(copy.lede).toContain('Опитай пак след малко');
  });

  it('says there were too many requests and when to try again on a 429', () => {
    const message = 'Твърде много търсения за кратко време. Опитай пак след минута.';
    expect(errorCopy(thrown(429, message))).toEqual({
      kicker: 'Грешка',
      title: 'Твърде много заявки',
      lede: message,
      documentTitle: 'Твърде много заявки — СИГМА',
    });
  });

  it.each([
    null,
    '',
    { message: 'Твърде много' },
    'error code: 1015',
    'Твърде много <b>заявки</b>',
    `Твърде много ${'а'.repeat(500)}`,
  ])('names no time when the 429 did not come from the worker: %j', (data) => {
    const copy = errorCopy(thrown(429, data));
    expect(copy.title).toBe('Твърде много заявки');
    expect(copy.lede).toBe(
      'Твърде много отворени страници за кратко време. Опитай пак след малко.',
    );
  });

  it('keeps the general message for any other failure', () => {
    expect(errorCopy(new Error('boom')).title).toBe('Възникна грешка');
    expect(errorCopy(thrown(500)).title).toBe('Възникна грешка');
  });
});
