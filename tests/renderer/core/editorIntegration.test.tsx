// @vitest-environment jsdom
import { createRef } from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ElmarkApi } from '../../../src/shared/ipc';
import { App } from '../../../src/renderer/src/App';
import {
  WysiwygEditor,
  type WysiwygEditorHandle,
} from '../../../src/renderer/src/components/WysiwygEditor';

afterEach(() => {
  cleanup();
});

function createMockApi(files: Record<string, { fileName: string; dirPath: string; content: string }>, initialFile: string | null = null): ElmarkApi {
  return {
    readFile: vi.fn(async (targetPath: string) => {
      const entry = files[targetPath];
      if (!entry) {
        throw new Error(`ENOENT: ${targetPath}`);
      }
      return {
        filePath: targetPath,
        fileName: entry.fileName,
        dirPath: entry.dirPath,
        content: entry.content,
      };
    }),
    openFileDialog: vi.fn().mockResolvedValue(null),
    saveFile: vi.fn().mockResolvedValue(true),
    saveFileAs: vi.fn().mockResolvedValue(null),
    openFolderDialog: vi.fn().mockResolvedValue(null),
    readFolderTree: vi.fn().mockResolvedValue([]),
    confirmDiscard: vi.fn().mockResolvedValue('discard'),
    setWindowDirty: vi.fn(),
    onCloseRequest: vi.fn().mockReturnValue(() => {}),
    confirmClose: vi.fn(),
    watchFile: vi.fn(),
    stopWatchFile: vi.fn(),
    onExternalFileChange: vi.fn().mockReturnValue(() => {}),
    popupMenu: vi.fn(),
    onMenuAction: vi.fn().mockReturnValue(() => {}),
    findInPage: vi.fn(),
    stopFindInPage: vi.fn(),
    onFindResult: vi.fn().mockReturnValue(() => {}),
    exportPdf: vi.fn().mockResolvedValue(null),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    getInitialFile: vi.fn().mockResolvedValue(initialFile),
    newWindow: vi.fn(),
  };
}

describe('WysiwygEditor extended syntax integration', () => {
  it('mounts and renders all inline + block syntaxes together and preserves round-trip serialization', async () => {
    const onChange = vi.fn();
    const onOpenExternalUrl = vi.fn();
    const onOpenWikiLink = vi.fn();
    const ref = createRef<WysiwygEditorHandle>();

    const md = [
      '[TOC]',
      '',
      '## Architecture Overview {#arch-id}',
      '',
      'Rocket :rocket: with ==highlight==, H~2~O, x^2^, ~~old~~, $E=mc^2$, and footnote[^fn1].',
      '',
      '$$',
      'a^2 + b^2 = c^2',
      '$$',
      '',
      '> [!TIP] Pro Tip',
      '> Helpful callout body.',
      '',
      '::: warning Caution',
      'Careful inside container.',
      ':::',
      '',
      'Term',
      ': Definition text',
      '',
      'See [[other-note#Section|Other Note]] and ![[diagram.png]].',
      '',
      '[^fn1]: Footnote detail.',
    ].join('\n');

    const { container } = render(
      <WysiwygEditor
        ref={ref}
        markdown={md}
        documentDir="E:\\notes"
        onChange={onChange}
        onOpenExternalUrl={onOpenExternalUrl}
        onOpenWikiLink={onOpenWikiLink}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('.ProseMirror')).not.toBeNull();
    });

    // Block syntaxes
    expect(container.querySelector('.elmark-toc')).not.toBeNull();
    expect(container.querySelectorAll('.elmark-toc-link').length).toBeGreaterThanOrEqual(1);
    expect(container.querySelector('.elmark-callout[data-callout-type="tip"]')).not.toBeNull();
    expect(container.querySelector('.elmark-container[data-container-kind="warning"]')).not.toBeNull();
    expect(container.querySelector('dl.elmark-def-list')).not.toBeNull();

    // Inline syntaxes
    const heading = container.querySelector('h2#arch-id');
    expect(heading).not.toBeNull();
    expect(container.querySelector('span.elmark-emoji[data-shortcode="rocket"]')?.textContent).toBe('🚀');
    expect(container.querySelector('mark.elmark-highlight')?.textContent).toBe('highlight');
    expect(container.querySelector('sub.elmark-sub')?.textContent).toBe('2');
    expect(container.querySelector('sup.elmark-sup')?.textContent).toBe('2');
    expect(container.querySelector('del')?.textContent).toBe('old');
    expect(container.querySelector('.elmark-math-inline')).not.toBeNull();
    expect(container.querySelector('.elmark-math-block')).not.toBeNull();
    expect(container.querySelector('sup[data-type="footnote_reference"]')).not.toBeNull();
    expect(container.querySelector('dl[data-type="footnote_definition"]')).not.toBeNull();

    // Wiki link & image embed
    const wikiLink = container.querySelector('.elmark-wikilink');
    expect(wikiLink).not.toBeNull();
    expect(wikiLink?.textContent).toContain('Other Note');
    const embedImg = container.querySelector('.elmark-wiki-embed-img') as HTMLImageElement | null;
    expect(embedImg?.getAttribute('src')).toBe(
      `elmark-local://asset?path=${encodeURIComponent('E:\\notes\\diagram.png')}`,
    );

    // KaTeX async render completes cleanly without errors
    await waitFor(() => {
      expect(container.querySelector('.elmark-math-inline .katex')).not.toBeNull();
      expect(container.querySelector('.elmark-math-block .katex')).not.toBeNull();
    });

    // Ctrl+Click wiki link triggers onOpenWikiLink
    const wikiContent = wikiLink!.querySelector('.elmark-wikilink-content')!;
    fireEvent.click(wikiContent, { ctrlKey: true });
    expect(onOpenWikiLink).toHaveBeenCalledWith('other-note', 'Section');

    // Round-trip serialization preserves extended syntaxes and does not emit spurious onChange
    const serialized = ref.current?.getMarkdown() ?? '';
    expect(serialized).toContain('[TOC]');
    expect(serialized).toContain('{#arch-id}');
    expect(serialized).toContain(':rocket:');
    expect(serialized).toContain('==highlight==');
    expect(serialized).toContain('~2~');
    expect(serialized).toContain('^2^');
    expect(serialized).toContain('~~old~~');
    expect(serialized).toContain('> [!TIP] Pro Tip');
    expect(serialized).toContain('::: warning Caution');
    expect(serialized).toContain('[[other-note#Section|Other Note]]');
    expect(serialized).toContain('![[diagram.png]]');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('intercepts #anchor link clicks to smooth-scroll instead of calling openExternalUrl', async () => {
    const onOpenExternalUrl = vi.fn();
    const md = [
      'Jump to [Architecture](#arch-id) or [External](https://example.com).',
      '',
      '## Architecture {#arch-id}',
    ].join('\n');

    const { container } = render(
      <WysiwygEditor
        markdown={md}
        documentDir={null}
        onChange={vi.fn()}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('h2#arch-id')).not.toBeNull();
    });

    const heading = container.querySelector('h2#arch-id') as HTMLElement;
    const scrollMock = vi.fn();
    heading.scrollIntoView = scrollMock;

    const anchors = Array.from(container.querySelectorAll('.ProseMirror a'));
    const anchorLink = anchors.find((a) => a.getAttribute('href') === '#arch-id')!;
    const externalLink = anchors.find((a) => a.getAttribute('href') === 'https://example.com')!;

    fireEvent.click(anchorLink, { ctrlKey: true });
    expect(scrollMock).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
    expect(onOpenExternalUrl).not.toHaveBeenCalled();

    fireEvent.click(externalLink, { ctrlKey: true });
    expect(onOpenExternalUrl).toHaveBeenCalledWith('https://example.com');
  });

  it('resolves wiki links relative to documentDir through App -> EditorHost -> WysiwygEditor and scrolls to target heading', async () => {
    const api = createMockApi(
      {
        'E:\\notes\\index.md': {
          fileName: 'index.md',
          dirPath: 'E:\\notes',
          content: [
            '# Index',
            '',
            'Jump local [[#Local Section]] and open [[sub/guide#Setup Guide]].',
            '',
            '## Local Section {#local-section}',
          ].join('\n'),
        },
        'E:\\notes\\sub\\guide.md': {
          fileName: 'guide.md',
          dirPath: 'E:\\notes\\sub',
          content: [
            '# Guide',
            '',
            '## Setup Guide {#setup-guide}',
            '',
            'Guide content.',
          ].join('\n'),
        },
      },
      'E:\\notes\\index.md',
    );
    window.elmark = api;

    const { container } = render(<App />);

    await waitFor(() => {
      expect(container.querySelector('h2#local-section')).not.toBeNull();
    });

    // Local heading wiki link scrolls within current document without re-reading file
    const localHeading = container.querySelector('h2#local-section') as HTMLElement;
    const localScrollMock = vi.fn();
    localHeading.scrollIntoView = localScrollMock;

    const wikiLinks = Array.from(container.querySelectorAll('.elmark-wikilink'));
    const localWiki = wikiLinks.find((el) => el.getAttribute('data-heading') === 'Local Section')!;
    fireEvent.click(localWiki.querySelector('.elmark-wikilink-content')!, { ctrlKey: true });
    expect(localScrollMock).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });

    // Cross-file wiki link resolves relative path with .md appended, opens file, and scrolls to heading
    const protoScrollIntoView = vi.fn();
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = protoScrollIntoView;
    try {
      const guideWiki = wikiLinks.find((el) => el.getAttribute('data-target') === 'sub/guide')!;
      fireEvent.click(guideWiki.querySelector('.elmark-wikilink-content')!, { ctrlKey: true });

      await waitFor(() => {
        expect(api.readFile).toHaveBeenCalledWith('E:\\notes\\sub\\guide.md');
        expect(document.title).toBe('guide.md — ELmark');
        expect(container.querySelector('h2#setup-guide')).not.toBeNull();
      });

      await waitFor(() => {
        expect(protoScrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('renders GFM task list items (- [ ] / - [x] and empty - [ ]) as clickable checkboxes in WysiwygEditor', async () => {
    const onChange = vi.fn();
    const ref = createRef<WysiwygEditorHandle>();
    const md = ['- [ ] todo', '- [x] done', '- [ ]', '- [x]'].join('\n');

    const { container } = render(
      <WysiwygEditor
        ref={ref}
        markdown={md}
        documentDir={null}
        onChange={onChange}
        onOpenExternalUrl={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('.ProseMirror')).not.toBeNull();
    });

    const checkboxes = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"].elmark-task-checkbox'),
    );
    expect(checkboxes.length).toBe(4);
    expect(checkboxes[0].checked).toBe(false);
    expect(checkboxes[1].checked).toBe(true);
    expect(checkboxes[2].checked).toBe(false);
    expect(checkboxes[3].checked).toBe(true);

    // Toggle first checkbox -> updates checked state and serialized markdown
    fireEvent.click(checkboxes[0]);
    expect(checkboxes[0].checked).toBe(true);
    expect(ref.current?.getMarkdown()).toContain('[x] todo');
  });

  it('converts typed - [ ] , [ ] , and - [X]  into interactive task checkboxes and continues on Enter', async () => {
    const { Editor, defaultValueCtx, editorViewCtx, rootCtx } = await import('@milkdown/kit/core');
    const { commonmark } = await import('@milkdown/kit/preset/commonmark');
    const { gfm } = await import('@milkdown/kit/preset/gfm');
    const { getMarkdown } = await import('@milkdown/kit/utils');
    const { taskListPlugins } = await import('../../../src/renderer/src/core/milkdownPlugins');
    const { configureInlineGfm, inlineSyntaxPlugins } = await import('../../../src/renderer/src/core/syntax/inlinePlugins');
    const { blockSyntaxPlugins } = await import('../../../src/renderer/src/core/syntax/blockPlugins');

    const runTyping = async (input: string) => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const ed = await Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, host);
          ctx.set(defaultValueCtx, '');
          configureInlineGfm(ctx);
        })
        .use(commonmark)
        .use(gfm)
        .use(inlineSyntaxPlugins)
        .use(blockSyntaxPlugins)
        .use(taskListPlugins)
        .create();

      const view = ed.ctx.get(editorViewCtx);
      for (const ch of input) {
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

      const checkboxes = Array.from(
        host.querySelectorAll<HTMLInputElement>('input[type="checkbox"].elmark-task-checkbox'),
      );
      const result = {
        ed,
        view,
        host,
        count: checkboxes.length,
        checked: checkboxes.map((c) => c.checked),
        markdown: ed.action(getMarkdown()),
      };
      return result;
    };

    const bulletTask = await runTyping('- [ ] buy milk');
    expect(bulletTask.count).toBe(1);
    expect(bulletTask.checked).toEqual([false]);
    expect(bulletTask.markdown).toContain('[ ] buy milk');

    // Pressing Enter inside a non-empty task item continues with a second unchecked checkbox
    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    bulletTask.view.someProp('handleKeyDown', (fn) => fn(bulletTask.view, enterEvent));
    expect(bulletTask.host.querySelectorAll('input[type="checkbox"].elmark-task-checkbox').length).toBe(2);
    await bulletTask.ed.destroy();
    bulletTask.host.remove();

    const directTask = await runTyping('[ ] standalone task');
    expect(directTask.count).toBe(1);
    expect(directTask.checked).toEqual([false]);
    expect(directTask.markdown).toContain('[ ] standalone task');
    await directTask.ed.destroy();
    directTask.host.remove();

    const upperChecked = await runTyping('- [X] done uppercase');
    expect(upperChecked.count).toBe(1);
    expect(upperChecked.checked).toEqual([true]);
    expect(upperChecked.markdown).toContain('[x] done uppercase');
    await upperChecked.ed.destroy();
    upperChecked.host.remove();
  });

  it('renders interactive checkboxes inside Markdown table cells (| [ ] | and | [x] |), toggles state, supports typing, and round-trips without escaping', async () => {
    const onChange = vi.fn();
    const ref = createRef<WysiwygEditorHandle>();
    const md = [
      '| 状态 | 任务 | 代码 |',
      '| --- | --- | --- |',
      '| [ ] | 待办事项 | `[ ]` |',
      '| [x] | 已完成 | `ok` |',
      '| [ ] 拆分任务 | 说明 | plain |',
    ].join('\n');

    const { container } = render(
      <WysiwygEditor
        ref={ref}
        markdown={md}
        documentDir={null}
        onChange={onChange}
        onOpenExternalUrl={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('.ProseMirror table')).not.toBeNull();
    });

    const tableCheckboxes = Array.from(
      container.querySelectorAll<HTMLInputElement>(
        'table input[type="checkbox"].elmark-inline-checkbox-input',
      ),
    );
    expect(tableCheckboxes).toHaveLength(3);
    expect(tableCheckboxes[0].checked).toBe(false);
    expect(tableCheckboxes[1].checked).toBe(true);
    expect(tableCheckboxes[2].checked).toBe(false);

    // Inline code `[ ]` inside table cell must remain literal code text, not a checkbox
    expect(container.querySelector('table code')?.textContent).toBe('[ ]');

    // Toggle first table checkbox on and second off
    fireEvent.click(tableCheckboxes[0]);
    fireEvent.click(tableCheckboxes[1]);
    expect(tableCheckboxes[0].checked).toBe(true);
    expect(tableCheckboxes[1].checked).toBe(false);

    const serialized = ref.current?.getMarkdown() ?? '';
    expect(serialized).not.toContain('\\[ ]');
    expect(serialized).not.toContain('\\[x]');
    expect(serialized).toMatch(/\|\s*\[x\]\s*\|\s*待办事项/);
    expect(serialized).toMatch(/\|\s*\[ \]\s*\|\s*已完成/);
    expect(serialized).toMatch(/\|\s*\[ \] 拆分任务/);
  });

  it('converts typed [ ]  and [x]  inside a table_cell via inlineCheckboxInputRule', async () => {
    const { Editor, defaultValueCtx, editorViewCtx, rootCtx } = await import('@milkdown/kit/core');
    const { commonmark } = await import('@milkdown/kit/preset/commonmark');
    const { gfm } = await import('@milkdown/kit/preset/gfm');
    const { TextSelection } = await import('@milkdown/kit/prose/state');
    const { getMarkdown } = await import('@milkdown/kit/utils');
    const { taskListPlugins } = await import('../../../src/renderer/src/core/milkdownPlugins');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const ed = await Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, host);
        ctx.set(defaultValueCtx, '| A | B |\n| --- | --- |\n| cell | text |');
      })
      .use(commonmark)
      .use(gfm)
      .use(taskListPlugins)
      .create();

    try {
      const view = ed.ctx.get(editorViewCtx);
      let cellEndPos = -1;
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'table_cell' && node.textContent === 'cell') {
          cellEndPos = pos + 1 + node.firstChild!.nodeSize - 1;
          return false;
        }
        return true;
      });
      expect(cellEndPos).toBeGreaterThan(0);

      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, cellEndPos)));
      for (const ch of ' [X] ') {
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

      const cb = host.querySelector<HTMLInputElement>('table input[type="checkbox"].elmark-inline-checkbox-input');
      expect(cb).not.toBeNull();
      expect(cb?.checked).toBe(true);
      expect(ed.action(getMarkdown())).toMatch(/\|\s*cell \[x\]\s*\|/);
    } finally {
      await ed.destroy();
      host.remove();
    }
  });
});
