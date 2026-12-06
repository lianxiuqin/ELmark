// @vitest-environment jsdom
import { Editor, defaultValueCtx, editorViewCtx, rootCtx } from '@milkdown/kit/core';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
import type { EditorView } from '@milkdown/kit/prose/view';
import { getMarkdown } from '@milkdown/kit/utils';
import { fireEvent, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMOJI_MAP, resolveEmoji } from '../../../src/renderer/src/core/emojiMap';
import { renderKatex } from '../../../src/renderer/src/core/katexRenderer';
import { extractOutline } from '../../../src/renderer/src/core/outline';
import {
  configureInlineGfm,
  inlineSyntaxPlugins,
} from '../../../src/renderer/src/core/syntax/inlinePlugins';

async function createInlineEditor(markdown: string): Promise<{
  editor: Editor;
  view: EditorView;
  host: HTMLDivElement;
}> {
  const host = document.createElement('div');
  document.body.appendChild(host);

  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, host);
      ctx.set(defaultValueCtx, markdown);
      configureInlineGfm(ctx);
    })
    .use(commonmark)
    .use(gfm)
    .use(inlineSyntaxPlugins)
    .create();

  const view = editor.ctx.get(editorViewCtx);
  return { editor, view, host };
}

function simulateTyping(view: EditorView, text: string): void {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    let handled = false;
    view.someProp('handleTextInput', (fn) => {
      if (fn(view, from, to, ch, () => view.state.tr.insertText(ch, from, to))) {
        handled = true;
        return true;
      }
      return false;
    });
    if (!handled) {
      view.dispatch(view.state.tr.insertText(ch, from, to));
    }
  }
}

const activeEditors: Array<{ editor: Editor; host: HTMLDivElement }> = [];

async function mountEditor(markdown: string) {
  const created = await createInlineEditor(markdown);
  activeEditors.push({ editor: created.editor, host: created.host });
  return created;
}

afterEach(async () => {
  while (activeEditors.length > 0) {
    const entry = activeEditors.pop()!;
    await entry.editor.destroy();
    entry.host.remove();
  }
});

describe('emojiMap & emoji shortcode plugin', () => {
  it('provides a curated map of ~250 shortcodes and resolves case-insensitively', () => {
    expect(Object.keys(EMOJI_MAP).length).toBeGreaterThanOrEqual(220);
    expect(resolveEmoji('rocket')).toBe('🚀');
    expect(resolveEmoji('ROCKET')).toBe('🚀');
    expect(resolveEmoji('+1')).toBe('👍');
    expect(resolveEmoji('nonexistent_code_xyz')).toBeUndefined();
  });

  it('renders known :emoji: shortcodes, skips code spans & unknown tokens, and round-trips losslessly', async () => {
    const md = 'Launch :rocket: with :+1: at 12:30:45 or `:rocket:` and :unknown_xyz:';
    const { editor, host } = await mountEditor(md);

    const emojis = host.querySelectorAll('span.elmark-emoji');
    expect(emojis.length).toBe(2);
    expect(emojis[0].getAttribute('data-shortcode')).toBe('rocket');
    expect(emojis[0].textContent).toBe('🚀');
    expect(emojis[1].getAttribute('data-shortcode')).toBe('+1');
    expect(emojis[1].textContent).toBe('👍');
    expect(host.querySelector('code')?.textContent).toBe(':rocket:');
    expect(host.textContent).toContain('12:30:45');
    expect(host.textContent).toContain(':unknown_xyz:');

    const serialized = editor.action(getMarkdown());
    expect(serialized.trim()).toBe(md);
  });

  it('converts typed :shortcode: via inputRule', async () => {
    const { editor, view, host } = await mountEditor('');
    simulateTyping(view, 'Go :rocket:');

    const emoji = host.querySelector('span.elmark-emoji[data-shortcode="rocket"]');
    expect(emoji).not.toBeNull();
    expect(emoji?.textContent).toBe('🚀');
    expect(editor.action(getMarkdown()).trim()).toBe('Go :rocket:');
  });
});

describe('footnotes UX plugin', () => {
  it('scrolls & highlights definition on click, shows hover preview, and jumps back on ↩', async () => {
    const md = 'Paragraph with note[^n1].\n\n[^n1]: Detailed footnote explanation.';
    const { editor, host } = await mountEditor(md);

    const refEl = host.querySelector<HTMLElement>('sup[data-type="footnote_reference"]');
    const defEl = host.querySelector<HTMLElement>('dl[data-type="footnote_definition"]');
    expect(refEl).not.toBeNull();
    expect(defEl).not.toBeNull();

    const defScrollSpy = vi.fn();
    const refScrollSpy = vi.fn();
    defEl!.scrollIntoView = defScrollSpy;
    refEl!.scrollIntoView = refScrollSpy;

    // Click reference -> scroll & highlight definition
    fireEvent.click(refEl!);
    expect(defScrollSpy).toHaveBeenCalledTimes(1);
    expect(defEl!.classList.contains('elmark-footnote-highlight')).toBe(true);

    // Hover reference -> show preview tooltip
    fireEvent.mouseOver(refEl!);
    const tooltip = document.querySelector<HTMLElement>('.elmark-footnote-tooltip');
    expect(tooltip).not.toBeNull();
    expect(tooltip!.style.display).toBe('block');
    expect(tooltip!.textContent).toContain('Detailed footnote explanation.');

    fireEvent.mouseOut(refEl!);
    expect(tooltip!.style.display).toBe('none');

    // Click ↩ backlink -> scroll & highlight reference
    const backBtn = defEl!.querySelector<HTMLButtonElement>('.elmark-footnote-backref');
    expect(backBtn).not.toBeNull();
    fireEvent.click(backBtn!);
    expect(refScrollSpy).toHaveBeenCalledTimes(1);
    expect(refEl!.classList.contains('elmark-footnote-highlight')).toBe(true);

    const serialized = editor.action(getMarkdown());
    expect(serialized).toContain('[^n1]');
    expect(serialized).toContain('[^n1]: Detailed footnote explanation.');
  });

  it('converts typed [^label] via inputRule', async () => {
    const { editor, view, host } = await mountEditor('');
    simulateTyping(view, 'See [^abc]');

    const refEl = host.querySelector('sup[data-type="footnote_reference"][data-label="abc"]');
    expect(refEl).not.toBeNull();
    expect(editor.action(getMarkdown())).toContain('[^abc]');
  });
});

describe('katexRenderer & math plugins', () => {
  it('renders valid TeX, gracefully handles invalid/empty TeX with throwOnError:false, and enforces trust:false', async () => {
    const valid = await renderKatex('E = mc^2', false);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.html).toContain('katex');
    }

    const empty = await renderKatex('   ', false);
    expect(empty.ok).toBe(false);

    const invalid = await renderKatex('\\unknowncmd{1}', false);
    expect(invalid.ok).toBe(true);
    if (invalid.ok) {
      expect(invalid.html).toContain('#cc0000');
    }

    const untrusted = await renderKatex('\\href{javascript:alert(1)}{click}', false);
    expect(untrusted.ok).toBe(true);
    if (untrusted.ok) {
      expect(untrusted.html).not.toContain('<a ');
      expect(untrusted.html).toContain('#cc0000');
    }
  });

  it('parses, renders, edits, and round-trips inline and block math', async () => {
    const md = [
      'Inline $a^2 + b^2 = c^2$ here.',
      '',
      '$$',
      '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
      '$$',
    ].join('\n');

    const { editor, host } = await mountEditor(md);

    await waitFor(() => {
      const inlineEl = host.querySelector('[data-type="math_inline"] .katex');
      const blockEl = host.querySelector('[data-type="math_block"] .katex');
      expect(inlineEl).not.toBeNull();
      expect(blockEl).not.toBeNull();
    });

    // Click inline math to edit TeX and commit with Enter
    const inlinePreview = host.querySelector<HTMLElement>(
      '[data-type="math_inline"] .elmark-math-inline-preview',
    )!;
    fireEvent.click(inlinePreview);
    const inlineInput = host.querySelector<HTMLInputElement>(
      '[data-type="math_inline"] .elmark-math-inline-input',
    )!;
    expect(inlineInput.style.display).toBe('inline-block');
    fireEvent.change(inlineInput, { target: { value: 'x + y' } });
    fireEvent.keyDown(inlineInput, { key: 'Enter' });

    // Click block math to toggle textarea editing
    const blockPreview = host.querySelector<HTMLElement>(
      '[data-type="math_block"] .elmark-math-block-preview',
    )!;
    fireEvent.click(blockPreview);
    const blockTextarea = host.querySelector<HTMLTextAreaElement>(
      '[data-type="math_block"] .elmark-math-block-source',
    )!;
    expect(blockTextarea.style.display).toBe('block');
    fireEvent.keyDown(blockTextarea, { key: 'Escape' });
    expect(blockTextarea.style.display).toBe('none');

    const serialized = editor.action(getMarkdown());
    expect(serialized).toContain('$x + y$');
    expect(serialized).toContain('$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$');
  });

  it('supports $...$ and $$ inputRules', async () => {
    const { editor, view, host } = await mountEditor('');
    simulateTyping(view, 'Formula $x^2$');
    expect(host.querySelector('[data-type="math_inline"]')).not.toBeNull();
    expect(editor.action(getMarkdown())).toContain('$x^2$');

    const blockCase = await mountEditor('');
    simulateTyping(blockCase.view, '$$ ');
    expect(blockCase.host.querySelector('[data-type="math_block"]')).not.toBeNull();
  });
});

describe('heading custom ID plugin & outline.ts', () => {
  it('parses {#id}, sets DOM id + data-custom-id, and round-trips losslessly', async () => {
    const md = [
      '# Plain Heading',
      '',
      '### Custom **Section** {#sec-alpha}',
    ].join('\n');

    const { editor, host } = await mountEditor(md);

    const h1 = host.querySelector('h1');
    const h3 = host.querySelector('h3');
    expect(h1?.getAttribute('data-custom-id')).toBeNull();
    expect(h3?.id).toBe('sec-alpha');
    expect(h3?.getAttribute('data-custom-id')).toBe('sec-alpha');
    expect(h3?.textContent).toBe('Custom Section');

    const serialized = editor.action(getMarkdown());
    expect(serialized).toContain('# Plain Heading');
    expect(serialized).toContain('### Custom **Section** {#sec-alpha}');
  });

  it('extractOutline strips {#id} from heading text and populates OutlineItem.id', () => {
    const md = [
      '# Overview',
      '## Architecture {#arch-1}',
      '### **Core** *Loop* {#core_loop-2} ###',
    ].join('\n');

    expect(extractOutline(md)).toEqual([
      { id: 'heading-0', level: 1, text: 'Overview', index: 0 },
      { id: 'arch-1', level: 2, text: 'Architecture', index: 1 },
      { id: 'core_loop-2', level: 3, text: 'Core Loop', index: 2 },
    ]);
  });
});

describe('subscript (~text~) & superscript (^text^)', () => {
  it('parses H~2~O and X^2^ without breaking ~~strikethrough~~ or footnotes, and serializes without escaping', async () => {
    const md = 'Water is H~2~O, area is X^2^, and ~~deleted~~ with note[^1].\n\n[^1]: Note';
    const { editor, host } = await mountEditor(md);

    expect(host.querySelector('sub.elmark-sub')?.textContent).toBe('2');
    expect(host.querySelector('sup.elmark-sup')?.textContent).toBe('2');
    expect(host.querySelector('del')?.textContent).toBe('deleted');
    expect(
      host.querySelector<HTMLElement>('sup[data-type="footnote_reference"]')?.dataset.label,
    ).toBe('1');

    const serialized = editor.action(getMarkdown());
    expect(serialized).toContain('H~2~O');
    expect(serialized).toContain('X^2^');
    expect(serialized).toContain('~~deleted~~');
    expect(serialized).not.toContain('\\~');
    expect(serialized).not.toContain('\\^');
  });

  it('converts typed ~sub~, ^sup^, and ~~strike~~ cleanly via inputRules', async () => {
    const { editor, view, host } = await mountEditor('');
    simulateTyping(view, 'H~2~O and X^2^ and ~~old~~');

    expect(host.querySelector('sub.elmark-sub')?.textContent).toBe('2');
    expect(host.querySelector('sup.elmark-sup')?.textContent).toBe('2');
    expect(host.querySelector('del')?.textContent).toBe('old');

    const serialized = editor.action(getMarkdown());
    expect(serialized).toContain('H~2~O');
    expect(serialized).toContain('X^2^');
    expect(serialized).toContain('~~old~~');
  });
});

describe('highlight (==text==)', () => {
  it('renders <mark class="elmark-highlight">, composes with sub/sup, skips code, and round-trips', async () => {
    const md = 'This is ==very important== and ==H~2~O== and `==code==`.';
    const { editor, host } = await mountEditor(md);

    const marks = host.querySelectorAll('mark.elmark-highlight');
    expect(marks.length).toBe(2);
    expect(marks[0].textContent).toBe('very important');
    expect(marks[1].querySelector('sub.elmark-sub')?.textContent).toBe('2');
    expect(host.querySelector('code')?.textContent).toBe('==code==');

    const serialized = editor.action(getMarkdown());
    expect(serialized.trim()).toBe(md);
  });

  it('converts typed ==text== via inputRule', async () => {
    const { editor, view, host } = await mountEditor('');
    simulateTyping(view, 'Mark ==key point==');

    const mark = host.querySelector('mark.elmark-highlight');
    expect(mark?.textContent).toBe('key point');
    expect(editor.action(getMarkdown()).trim()).toBe('Mark ==key point==');
  });
});
