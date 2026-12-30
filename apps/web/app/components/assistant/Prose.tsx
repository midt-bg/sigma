import type { ReactNode } from 'react';
import { Link } from 'react-router';

import { BULLET, HEADING, INLINE, linkOf, NUMBER } from '../../lib/assistant/prose-text';

// The model's own text. It is not trusted: it may repeat what somebody wrote into a name or a contract. So it is
// never HTML: the little markdown a model uses becomes React elements here, everything else stays the text it is.
// An image is not loaded, since its address alone could carry the conversation away. The patterns are in
// lib/assistant/prose-text.ts, where the server reads the same text before it lets it out.

function SafeLink({ address, children }: { address: string; children: string }) {
  const { href, host } = linkOf(children, address);
  if (!href) return children;
  if (href.startsWith('/')) return <Link to={href}>{children}</Link>;
  return (
    <>
      <a href={href} rel="noopener noreferrer nofollow">
        {children}
      </a>
      {host && ` (${host})`}
    </>
  );
}

function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    nodes.push(text.slice(end, match.index));
    end = match.index + match[0].length;
    const [, image, label, address, strong, code, emphasis] = match;
    if (image !== undefined) nodes.push(image);
    else if (label !== undefined)
      nodes.push(
        <SafeLink key={match.index} address={address!}>
          {label}
        </SafeLink>,
      );
    else if (strong !== undefined) nodes.push(<strong key={match.index}>{inline(strong)}</strong>);
    else if (code !== undefined) nodes.push(<code key={match.index}>{code}</code>);
    else nodes.push(<em key={match.index}>{inline(emphasis!)}</em>);
  }
  nodes.push(text.slice(end));
  return nodes.filter((node) => node !== '');
}

/** Paragraphs, lists and headings, in the order of the text. A heading is bold text: the page has its own. */
export function Prose({ text }: { text: string }) {
  const blocks: { type: 'p' | 'ul' | 'ol' | 'heading'; lines: string[]; start?: number }[] = [];
  let open = false; // whether the next line goes on with the last block
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      open = false;
      continue;
    }
    const type = HEADING.test(line)
      ? 'heading'
      : BULLET.test(line)
        ? 'ul'
        : NUMBER.test(line)
          ? 'ol'
          : 'p';
    const content = line
      .replace(HEADING, '')
      .replace(type === 'ul' ? BULLET : NUMBER, (mark) =>
        type === 'ul' || type === 'ol' ? '' : mark,
      );
    const last = blocks.at(-1);
    if (last?.type === type && type !== 'heading' && (open || type !== 'p'))
      last.lines.push(content);
    else blocks.push({ type, lines: [content], start: Number.parseInt(line.trim(), 10) });
    open = true;
  }
  return blocks.map(({ type, lines, start }, i) => {
    if (type === 'heading')
      return (
        <p key={i}>
          <strong>{inline(lines[0]!)}</strong>
        </p>
      );
    if (type === 'p') return <p key={i}>{inline(lines.join('\n'))}</p>;
    const items = lines.map((line, j) => <li key={j}>{inline(line)}</li>);
    return type === 'ul' ? (
      <ul key={i}>{items}</ul>
    ) : (
      <ol key={i} start={start}>
        {items}
      </ol>
    );
  });
}
