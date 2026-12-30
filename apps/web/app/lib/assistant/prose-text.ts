// The little markdown the assistant shows (components/assistant/Prose.tsx) and what a visitor reads of it. The
// check for figures and the check for an empty answer look at the same words as the visitor does.

import { safeHref } from './safe-link';

// The lengths are bounded, because the text is parsed again with every streamed word.
export const INLINE =
  /!\[([^\]\n]{0,300})\]\((?:[^()\n]|\([^()\n]{0,300}\)){0,2000}\)|\[([^\]\n]{1,300})\]\(((?:[^()\n]|\([^()\n]{0,300}\)){0,2000})\)|\*\*([^\n]{1,1000}?)\*\*|`([^`\n]{1,300})`|(?<![\p{L}\p{N}*])\*([^\s*][^*\n]{0,1000})\*(?![\p{L}\p{N}*])/gu;
export const BULLET = /^\s*[-*•]\s+/;
export const NUMBER = /^\s*\d{1,3}[.)]\s+/;
export const HEADING = /^\s*#{1,6}\s+/;

/** Where a link of the model leads, and the host to say beside it unless its words already do. */
export function linkOf(label: string, address: string): { href?: string; host?: string } {
  const href = safeHref(address.trim().replace(/ "[^"]*"$/, ''));
  if (!href || !/^https?:/i.test(href) || label === href) return { href };
  return { href, host: new URL(href).host };
}

/** For every place in the text whether a cut there would change what is shown: it falls inside a link or other marks,
 *  or after a „`“ that a later one on the same line may still close, and code is shown as it is written. */
export function markedAt(text: string): (at: number) => boolean {
  if (!text.includes('`')) return () => false;
  const masked = text.replace(INLINE, (mark) => '\0'.repeat(mark.length));
  return (at) => masked[at] === '\0' || /`[^\n]*$/.test(masked.slice(Math.max(0, at - 301), at));
}

const plain = (text: string): string =>
  text.replace(INLINE, (_, image, label, address, strong, code, emphasis) => {
    if (label !== undefined) {
      const { host } = linkOf(label, address);
      return host ? `${label} (${host})` : label;
    }
    return image ?? code ?? plain(strong ?? emphasis);
  });

/** The text as Prose shows it, without the marks. The number of a list item stays: it is shown as well. */
export const shownText = (md: string): string =>
  plain(
    md
      .split('\n')
      .map((line) => line.replace(HEADING, '').replace(BULLET, ''))
      .join('\n'),
  );

/** Whether something is left to read beside the number of a list item: a letter, a digit or a sign such as „€“, and
 *  not one that is invisible. */
export const hasWords = (shown: string): boolean =>
  /(?![\p{Default_Ignorable_Code_Point}\u2800\ufffc])[\p{L}\p{N}\p{Sc}\p{So}%]/u.test(
    shown.replace(/^\s*\d{1,3}[.)](?=\s|$)/gm, ''),
  );
