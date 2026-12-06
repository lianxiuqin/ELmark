// @vitest-environment jsdom
import {
  Editor,
  defaultValueCtx,
  editorViewCtx,
  rootCtx,
} from '@milkdown/kit/core';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
import { TextSelection } from '@milkdown/kit/prose/state';
import { getMarkdown } from '@milkdown/kit/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blockSyntaxPlugins,
  formatWikiLinkMarkdown,
  parseWikiLinkContent,
  wikiLinkOptionsCtx,
  type WikiLinkOptions,
} from '../../../src/renderer/src/core/syntax/blockPlugins';

interface CreatedEditorHandle {
  editor: Editor;
  root: HTMLDivElement;
}

const activeEditors: CreatedEditorHandle[] = [];

async function createBlockEditor(
  markdown: string,
  options?: Partial<WikiLinkOptions>,
): Promise<CreatedEditorHandle> {
  const root = document.createElement('div');
  document.body.appendChild(root);

  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, root);
      ctx.set(defaultValueCtx, markdown);
      if (options) {
        ctx.set(wikiLinkOptionsCtx.key, {
          getDocumentDir: options.getDocumentDir ?? (() => null),
          onOpenWikiLink: options.onOpenWikiLink,
          registerRefresh: options.registerRefresh,
        });
      }
    })
    .use(commonmark)
    .use(gfm)
    .use(blockSyntaxPlugins)
    .create();

  const handle = { editor, root };
  activeEditors.push(handle);
  return handle;
}

function triggerTextInput(editor: Editor, text: string, pos?: number): boolean {
  const view = editor.ctx.get(editorViewCtx);
  const targetPos = pos ?? view.state.selection.from;
  let handled = false;
  view.someProp('handleTextInput', (fn) => {
    if (fn(view, targetPos, targetPos, text, () => view.state.tr.insertText(text, targetPos, targetPos))) {
      handled = true;
      return true;
    }
    return false;
  });
  return handled;
}

afterEach(async () => {
  while (activeEditors.length > 0) {
    const handle = activeEditors.pop();
    if (!handle) {
      continue;
    }
    await handle.editor.destroy();
    handle.root.remove();
  }
});

describe('blockSyntaxPlugins — Callouts / Alerts', () => {
  it('parses all callout types, renders styled DOM with editable contentDOM, and round-trips losslessly', async () => {
    const md = [
      '> [!NOTE]',
      '> Simple note body.',
      '',
      '> [!WARNING] Watch Out',
      '> First paragraph with **bold**.',
      '>',
      '> * Item one',
      '> * Item two',
      '',
      '> [!TIP] Pro Tip',
      '> Useful hint.',
      '',
      '> [!IMPORTANT]',
      '> Critical info.',
      '',
      '> [!CAUTION] Danger Zone',
      '> Proceed carefully.',
    ].join('\n');

    const { editor, root } = await createBlockEditor(md);
    const callouts = root.querySelectorAll('.elmark-callout');
    expect(callouts).toHaveLength(5);

    expect(callouts[0].getAttribute('data-callout-type')).toBe('note');
    expect(callouts[0].querySelector('.elmark-callout-title')?.textContent).toBe('Note');
    expect(callouts[0].querySelector('.elmark-callout-body')?.textContent).toContain('Simple note body.');

    expect(callouts[1].getAttribute('data-callout-type')).toBe('warning');
    expect(callouts[1].querySelector('.elmark-callout-title')?.textContent).toBe('Watch Out');
    expect(callouts[1].querySelectorAll('.elmark-callout-body li')).toHaveLength(2);

    expect(callouts[2].getAttribute('data-callout-type')).toBe('tip');
    expect(callouts[3].getAttribute('data-callout-type')).toBe('important');
    expect(callouts[4].getAttribute('data-callout-type')).toBe('caution');

    const serialized = editor.action(getMarkdown()).trim();
    expect(serialized).toBe(md);
  });

  it('edits callout title & type via header controls and supports blockquote inputRule', async () => {
    const { editor, root } = await createBlockEditor('> [!NOTE]\n> Body text');

    const titleEl = root.querySelector('.elmark-callout-title') as HTMLElement;
    titleEl.click();
    const titleInput = root.querySelector('.elmark-callout-title-input') as HTMLInputElement;
    expect(titleInput.style.display).not.toBe('none');
    titleInput.value = 'Updated Title';
    titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    const typeSelect = root.querySelector('.elmark-callout-type-select') as HTMLSelectElement;
    typeSelect.value = 'caution';
    typeSelect.dispatchEvent(new Event('change', { bubbles: true }));

    expect(editor.action(getMarkdown()).trim()).toBe('> [!CAUTION] Updated Title\n> Body text');

    // InputRule inside blockquote: "> [!TIP] "
    const { editor: ed2, root: root2 } = await createBlockEditor('> [!TIP]');
    const view = ed2.ctx.get(editorViewCtx);
    // Insert text into the blockquote paragraph by starting with "> [!TIP" and typing "]" then " "
    await ed2.destroy();
    root2.remove();
    const { editor: ed3, root: root3 } = await createBlockEditor('> [!TIP');
    const view3 = ed3.ctx.get(editorViewCtx);
    let endPos = 0;
    view3.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === '[!TIP') {
        endPos = pos + node.text.length;
      }
    });
    expect(endPos).toBeGreaterThan(0);
    view3.dispatch(view3.state.tr.insertText(']', endPos));
    const afterBracketPos = endPos + 1;
    view3.dispatch(view3.state.tr.setSelection(TextSelection.create(view3.state.doc, afterBracketPos)));
    const triggered = triggerTextInput(ed3, ' ', afterBracketPos);
    expect(triggered).toBe(true);
    expect(root3.querySelector('.elmark-callout')?.getAttribute('data-callout-type')).toBe('tip');
    expect(ed3.action(getMarkdown()).trim()).toBe('> [!TIP]');
  });
});

describe('blockSyntaxPlugins — Custom Containers', () => {
  it('parses tight and loose containers (info/tip/warning/danger/details) and round-trips losslessly', async () => {
    const md = [
      '::: warning Careful',
      'Tight container body.',
      ':::',
      '',
      '::: tip Pro Tip',
      'First paragraph.',
      '',
      '* Bullet one',
      '* Bullet two',
      ':::',
      '',
      '::: details Click to expand',
      'Hidden details content.',
      ':::',
    ].join('\n');

    const { editor, root } = await createBlockEditor(md);
    const containers = root.querySelectorAll('.elmark-container');
    expect(containers).toHaveLength(3);

    expect(containers[0].getAttribute('data-container-kind')).toBe('warning');
    expect(containers[0].querySelector('.elmark-container-title')?.textContent).toBe('Careful');

    expect(containers[1].getAttribute('data-container-kind')).toBe('tip');
    expect(containers[1].querySelectorAll('.elmark-container-body li')).toHaveLength(2);

    const detailsEl = containers[2] as HTMLElement;
    expect(detailsEl.getAttribute('data-container-kind')).toBe('details');
    expect(detailsEl.getAttribute('data-open')).toBe('false');
    expect(detailsEl.classList.contains('is-collapsed')).toBe(true);

    const detailsBody = detailsEl.querySelector('.elmark-container-body') as HTMLElement;
    expect(detailsBody.style.display).toBe('none');

    // Toggle details open
    const toggleBtn = detailsEl.querySelector('.elmark-container-toggle') as HTMLButtonElement;
    toggleBtn.click();
    expect(detailsEl.getAttribute('data-open')).toBe('true');
    expect(detailsBody.style.display).toBe('');

    const serialized = editor.action(getMarkdown()).trim();
    expect(serialized).toBe(md);
  });

  it('converts ::: kind <space> via inputRule without escaping ::: on serialization', async () => {
    const { editor, root } = await createBlockEditor(':::danger');
    const view = editor.ctx.get(editorViewCtx);
    let endPos = 0;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === ':::danger') {
        endPos = pos + node.text.length;
      }
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, endPos)));
    expect(triggerTextInput(editor, ' ', endPos)).toBe(true);

    const container = root.querySelector('.elmark-container');
    expect(container?.getAttribute('data-container-kind')).toBe('danger');
    expect(editor.action(getMarkdown()).trim()).toBe('::: danger\n:::');
  });
});

describe('blockSyntaxPlugins — Definition Lists', () => {
  it('parses tight, multi-definition, formatted, and loose definition lists and serializes cleanly', async () => {
    const tightMd = [
      'Apple',
      ': Pomaceous fruit of the apple tree.',
      ': Also a technology company.',
      '',
      '**Markdown**',
      ': A *lightweight* markup language.',
    ].join('\n');

    const { editor, root } = await createBlockEditor(tightMd);
    const dl = root.querySelector('dl.elmark-def-list');
    expect(dl).not.toBeNull();
    const terms = root.querySelectorAll('dt.elmark-def-term');
    const descs = root.querySelectorAll('dd.elmark-def-desc');
    expect(terms).toHaveLength(2);
    expect(descs).toHaveLength(3);
    expect(terms[0].textContent).toBe('Apple');
    expect(terms[1].querySelector('strong')?.textContent).toBe('Markdown');
    expect(descs[2].querySelector('em')?.textContent).toBe('lightweight');

    expect(editor.action(getMarkdown()).trim()).toBe(tightMd);

    // Loose definition list (blank line between term and : def)
    const looseMd = 'Loose Term\n\n: Loose definition.';
    const { editor: looseEditor, root: looseRoot } = await createBlockEditor(looseMd);
    expect(looseRoot.querySelector('dt.elmark-def-term')?.textContent).toBe('Loose Term');
    expect(looseRoot.querySelector('dd.elmark-def-desc')?.textContent).toBe('Loose definition.');
    expect(looseEditor.action(getMarkdown()).trim()).toBe('Loose Term\n: Loose definition.');
  });
});

describe('blockSyntaxPlugins — Live TOC', () => {
  it('parses [TOC] and [[_TOC_]], preserves exact raw syntax, updates live & memoizes by heading signature, and smooth-scrolls', async () => {
    const md = [
      '[TOC]',
      '',
      '# Introduction',
      '',
      'Some intro text.',
      '',
      '## Getting Started',
      '',
      '### Deep Dive',
    ].join('\n');

    const { editor, root } = await createBlockEditor(md);
    const nav = root.querySelector('nav.elmark-toc') as HTMLElement;
    expect(nav).not.toBeNull();
    expect(nav.getAttribute('data-raw')).toBe('[TOC]');

    const links = nav.querySelectorAll('.elmark-toc-link');
    expect(links).toHaveLength(3);
    expect(Array.from(links).map((el) => el.textContent)).toEqual([
      'Introduction',
      'Getting Started',
      'Deep Dive',
    ]);

    // Click smooth-scroll check
    const targetHeading = root.querySelectorAll('h2')[0];
    const scrollSpy = vi.fn();
    targetHeading.scrollIntoView = scrollSpy;
    (links[1] as HTMLAnchorElement).click();
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });

    // Memoization: editing body paragraph without changing headings keeps the exact same DOM <ul> children
    const firstLinkRef = nav.querySelector('.elmark-toc-link');
    const view = editor.ctx.get(editorViewCtx);
    let paraPos = 0;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'Some intro text.') {
        paraPos = pos;
      }
    });
    view.dispatch(view.state.tr.insertText(' Updated.', paraPos + 'Some intro text.'.length));
    expect(nav.querySelector('.elmark-toc-link')).toBe(firstLinkRef);

    // Changing a heading updates the TOC live
    let headingPos = 0;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === 'Deep Dive') {
        headingPos = pos;
      }
    });
    view.dispatch(view.state.tr.insertText(' Now', headingPos + 'Deep Dive'.length));
    const updatedLinks = nav.querySelectorAll('.elmark-toc-link');
    expect(updatedLinks[2].textContent).toBe('Deep Dive Now');

    // Preserves [TOC] without escaping brackets
    expect(editor.action(getMarkdown()).split('\n')[0]).toBe('[TOC]');

    // Also preserves [[_TOC_]] exactly and does not parse it as a wiki link
    const { editor: gitlabTocEditor, root: gitlabRoot } = await createBlockEditor(
      '[[_TOC_]]\n\n# Alpha',
    );
    expect(gitlabRoot.querySelector('nav.elmark-toc')?.getAttribute('data-raw')).toBe('[[_TOC_]]');
    expect(gitlabRoot.querySelector('.elmark-wikilink')).toBeNull();
    expect(gitlabTocEditor.action(getMarkdown()).trim()).toBe('[[_TOC_]]\n\n# Alpha');
  });

  it('converts [TOC] via inputRule', async () => {
    const { editor, root } = await createBlockEditor('[TOC');
    const view = editor.ctx.get(editorViewCtx);
    let endPos = 0;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === '[TOC') {
        endPos = pos + node.text.length;
      }
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, endPos)));
    expect(triggerTextInput(editor, ']', endPos)).toBe(true);
    expect(root.querySelector('nav.elmark-toc')).not.toBeNull();
    expect(editor.action(getMarkdown()).trim()).toBe('[TOC]');
  });
});

describe('blockSyntaxPlugins — Wiki Links & Embeds', () => {
  it('parses & formats all wiki link variants and skips [[_TOC_]]', () => {
    expect(parseWikiLinkContent('page', false)).toEqual({
      target: 'page',
      heading: '',
      alias: '',
      embed: false,
    });
    expect(parseWikiLinkContent('page|Display Name', false)).toEqual({
      target: 'page',
      heading: '',
      alias: 'Display Name',
      embed: false,
    });
    expect(parseWikiLinkContent('page#Section 1|Alias', false)).toEqual({
      target: 'page',
      heading: 'Section 1',
      alias: 'Alias',
      embed: false,
    });
    expect(parseWikiLinkContent('_TOC_', false)).toBeNull();
    expect(
      formatWikiLinkMarkdown({
        target: 'page',
        heading: 'Section',
        alias: 'Alias',
        embed: false,
      }),
    ).toBe('[[page#Section|Alias]]');
  });

  it('renders chips, image embeds, note embeds, handles click edit & Ctrl/Cmd+Click navigation, and round-trips losslessly', async () => {
    const onOpenWikiLink = vi.fn();
    let docDir = 'C:\\Notes';
    const refreshCallbacks = new Set<() => void>();

    const md = [
      'See [[Architecture]], [[Guide|User Guide]], [[Spec#API|API Ref]].',
      '',
      'Image: ![[assets/diagram.png]]',
      '',
      'Embed: ![[Embedded Note#Summary|Summary Card]]',
      '',
      '`[[ignored-in-code]]`',
    ].join('\n');

    const { editor, root } = await createBlockEditor(md, {
      getDocumentDir: () => docDir,
      onOpenWikiLink,
      registerRefresh: (cb) => {
        refreshCallbacks.add(cb);
        return () => {
          refreshCallbacks.delete(cb);
        };
      },
    });

    const chips = root.querySelectorAll('.elmark-wikilink');
    expect(chips).toHaveLength(3);
    expect(chips[0].textContent).toBe('Architecture');
    expect(chips[1].textContent).toBe('User Guide');
    expect(chips[2].textContent).toBe('API Ref');

    // Ctrl/Cmd+Click invokes onOpenWikiLink(target, heading)
    chips[2].querySelector('.elmark-wikilink-label')?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, ctrlKey: true }),
    );
    expect(onOpenWikiLink).toHaveBeenCalledWith('Spec', 'API');

    // Image embed resolves via resolveImageSrc and refreshes on documentDir change
    const imgBefore = root.querySelector('.elmark-wiki-embed-img') as HTMLImageElement;
    expect(imgBefore).not.toBeNull();
    expect(imgBefore.getAttribute('src')).toBe(
      'elmark-local://asset?path=C%3A%5CNotes%5Cassets%5Cdiagram.png',
    );
    docDir = 'C:\\OtherVault';
    refreshCallbacks.forEach((cb) => cb());
    const imgAfter = root.querySelector('.elmark-wiki-embed-img') as HTMLImageElement;
    expect(imgAfter.getAttribute('src')).toBe(
      'elmark-local://asset?path=C%3A%5COtherVault%5Cassets%5Cdiagram.png',
    );

    // Note embed card
    const noteEmbed = root.querySelector('.elmark-wiki-embed-note') as HTMLElement;
    expect(noteEmbed).not.toBeNull();
    expect(noteEmbed.querySelector('.elmark-wiki-embed-title')?.textContent).toBe('Summary Card');
    noteEmbed.querySelector('.elmark-wiki-embed-title')?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, metaKey: true }),
    );
    expect(onOpenWikiLink).toHaveBeenCalledWith('Embedded Note', 'Summary');

    // Code span was not converted
    expect(root.querySelector('code')?.textContent).toBe('[[ignored-in-code]]');

    // Lossless serialization before edit
    expect(editor.action(getMarkdown()).trim()).toBe(md);

    // Normal click edits wiki link inline
    (chips[0].querySelector('.elmark-wikilink-label') as HTMLElement).click();
    const editInput = chips[0].querySelector('.elmark-wikilink-input') as HTMLInputElement;
    expect(editInput.style.display).not.toBe('none');
    editInput.value = 'NewTarget#Intro|New Alias';
    editInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    expect(editor.action(getMarkdown())).toContain('[[NewTarget#Intro|New Alias]]');
  });

  it('converts [[page|alias]] via inputRule', async () => {
    const { editor, root } = await createBlockEditor('Hello [[My Page|Alias]');
    const view = editor.ctx.get(editorViewCtx);
    let endPos = 0;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text?.includes('[[My Page|Alias]')) {
        endPos = pos + node.text.length;
      }
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, endPos)));
    expect(triggerTextInput(editor, ']', endPos)).toBe(true);

    const chip = root.querySelector('.elmark-wikilink');
    expect(chip?.textContent).toBe('Alias');
    expect(editor.action(getMarkdown()).trim()).toBe('Hello [[My Page|Alias]]');
  });

  it('supports wiki links inside callouts, containers, and definition lists, plus unclosed container safety', async () => {
    const md = [
      '> [!NOTE] Links',
      '> Check [[Inner Note|Inner]] inside callout.',
      '',
      '::: info',
      'Container with [[Ref Page]] and no custom title.',
      ':::',
      '',
      'Unclosed',
      '::: note stay plain',
      '',
      'Term with [[TermLink]]',
      ': Definition with [[DefLink|Alias]]',
    ].join('\n');

    const { editor, root } = await createBlockEditor(md);
    expect(root.querySelectorAll('.elmark-callout')).toHaveLength(1);
    expect(root.querySelectorAll('.elmark-container')).toHaveLength(1);
    expect(root.querySelectorAll('.elmark-wikilink')).toHaveLength(4);
    expect(editor.action(getMarkdown()).trim()).toBe(md);
  });
});
