// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { shownText } from '../../lib/assistant/prose-text';
import { Prose } from './Prose';

const html = (text: string) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <Prose text={text} />
    </MemoryRouter>,
  );

describe('the text of the model', () => {
  it('becomes paragraphs, lists and headings', () => {
    expect(html('# Заглавие\nПърви ред\nвтори ред\n\nНов')).toBe(
      '<p><strong>Заглавие</strong></p><p>Първи ред\nвтори ред</p><p>Нов</p>',
    );
    expect(html('Ето:\n- а\n* б\n\n• в\nКрай')).toBe(
      '<p>Ето:</p><ul><li>а</li><li>б</li><li>в</li></ul><p>Край</p>',
    );
    expect(html('3. а\n4) б')).toBe('<ol start="3"><li>а</li><li>б</li></ol>');
    expect(html('2024 е година, а -5 е число')).toBe('<p>2024 е година, а -5 е число</p>');
    expect(html(' \n\n')).toBe('');
  });

  it('knows bold, italic and code', () => {
    expect(html('**а *б* в** `x*y*` 2*3*4 ** не *')).toBe(
      '<p><strong>а <em>б</em> в</strong> <code>x*y*</code> 2*3*4 ** не *</p>',
    );
  });

  it('never becomes HTML', () => {
    const attack = '<img src=x onerror=alert(1)><script>alert(1)</script> &lt;b&gt;';
    const host = document.createElement('div');
    host.innerHTML = html(`${attack}\n- ${attack}\n\n**${attack}**`);
    expect(host.querySelector('img, script, b')).toBeNull();
    expect(host.querySelector('li')!.textContent).toBe(attack);
  });

  it('links to the pages of the site and says where any other link leads', () => {
    expect(html('[договор](/contracts/1 "заглавие")')).toBe(
      '<p><a href="/contracts/1" data-discover="true">договор</a></p>',
    );
    expect(html('[АОП](https://example.org/x)')).toBe(
      '<p><a href="https://example.org/x" rel="noopener noreferrer nofollow">АОП</a> (example.org)</p>',
    );
    expect(html('[https://example.org/x](https://example.org/x)')).not.toContain('(example.org)');
    expect(html('[а](https://example.org/x_(y))')).toContain('href="https://example.org/x_(y)"');
    expect(html('[пиши](mailto:test@example.org)')).toContain('href="mailto:test@example.org"');
  });

  it('leaves the words of a link that is not allowed', () => {
    for (const address of [
      'javascript:alert(1)',
      '//evil.example',
      '/\\evil.example',
      'java\tscript:x',
      '',
    ])
      expect(html(`виж [тук](${address})!`)).toBe('<p>виж тук!</p>');
    // A host that only looks like the site's own is named.
    expect(html('[sigma](https://sigma.evil.example)')).toContain('(sigma.evil.example)');
  });

  it('is read by the checks of the server as it is shown', () => {
    for (const text of [
      '# Заглавие\nред с **дебел *и* наклонен** и `[код](1)`',
      'виж [договор](/contracts/1 "з"), [АОП](https://example.org/x_(1)) и [т](javascript:a(1))',
      '- ![графика](/x.svg)\n- [ ](/contracts)\n- ** **',
      '**[АОП](https://example.org/x)** 2*3*4 [а](https://a@example.org) [ а',
    ]) {
      const host = document.createElement('div');
      host.innerHTML = html(text);
      const read = (words: string) => words.replace(/\s+/g, '');
      expect(read(shownText(text))).toBe(read(host.textContent!));
    }
  });

  it('loads no image', () => {
    const out = html('![графика](https://evil.example/?q=тайна) ![](https://evil.example/x)');
    expect(out).toBe('<p>графика </p>');
  });

  it('is quick with a text made to be slow', () => {
    const started = performance.now();
    for (const piece of ['[', '**', '*а', '![', '`', '[а](', '[а](а', '[а]((', '**а'])
      html(piece.repeat(8000 / piece.length));
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
