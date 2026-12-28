import { isRouteErrorResponse } from 'react-router';
import { RATE_LIMIT_COPY } from './rate-limit-copy';

export interface ErrorCopy {
  kicker: string;
  title: string;
  lede: string;
  /** The document title; the error boundary bypasses route `meta`. */
  documentTitle: string;
}

/** What the worker answered over a rate limit: what there was too much of and when to try again. React Router
 *  keeps the body of a refused `.data` request but not its headers, so the wait of Retry-After reaches the page
 *  only in these words. Any other body, however alike, came from something else in front of the site. */
function rateLimitMessage(data: unknown): string | undefined {
  return Object.values(RATE_LIMIT_COPY).find((message) => message === data);
}

/** The site-wide error page in the reader's terms: a missing record, too many requests from this address, a
 *  busy database — the 503 an overloaded D1 becomes, nothing broken, try again shortly — or anything else. */
export function errorCopy(error: unknown): ErrorCopy {
  const status = isRouteErrorResponse(error) ? error.status : null;
  if (status === 404)
    return {
      kicker: 'Грешка 404',
      title: 'Страницата не е намерена',
      lede: 'Такъв запис няма или адресът се е променил. Започни от търсенето или от някой от списъците.',
      documentTitle: 'Страницата не е намерена — СИГМА',
    };
  if (isRouteErrorResponse(error) && status === 429)
    return {
      kicker: 'Грешка',
      title: 'Твърде много заявки',
      lede:
        rateLimitMessage(error.data) ??
        'Твърде много отворени страници за кратко време. Опитай пак след малко.',
      documentTitle: 'Твърде много заявки — СИГМА',
    };
  if (status === 503)
    return {
      kicker: 'Грешка',
      title: 'Сайтът е зает в момента',
      lede: 'В момента идват твърде много заявки наведнъж. Опитай пак след малко.',
      documentTitle: 'Грешка — СИГМА',
    };
  return {
    kicker: 'Грешка',
    title: 'Възникна грешка',
    lede: 'Нещо се обърка при зареждането. Опитай пак или се върни в началото.',
    documentTitle: 'Грешка — СИГМА',
  };
}
