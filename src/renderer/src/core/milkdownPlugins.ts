import type { MilkdownPlugin } from '@milkdown/kit/ctx';
import {
  bulletListSchema,
  codeBlockSchema,
  htmlSchema,
  imageSchema,
  listItemSchema,
} from '@milkdown/kit/preset/commonmark';
import { InputRule } from '@milkdown/kit/prose/inputrules';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { splitListItem } from '@milkdown/kit/prose/schema-list';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { isInTable, selectedRect } from '@milkdown/kit/prose/tables';
import { findWrapping } from '@milkdown/kit/prose/transform';
import type { EditorView, NodeView } from '@milkdown/kit/prose/view';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { $inputRule, $nodeSchema, $prose, $remark, $shortcut, $view } from '@milkdown/kit/utils';
import { isHtmlCommentOnly, sanitizeReadingHtml } from './htmlSanitizer';
import { resolveImageSrc } from './localImageUrl';
import { ensureLowlightLoaded, getLowlightSync } from './lowlightLoader';
import { renderMermaidDiagram } from './mermaidRenderer';

const CODE_HIGHLIGHT_PLUGIN_KEY = new PluginKey('ELMARK_CODE_HIGHLIGHT');
const INLINE_HTML_PAIR_PLUGIN_KEY = new PluginKey('ELMARK_INLINE_HTML_PAIR');
const DIRTY_HINT_PLUGIN_KEY = new PluginKey('ELMARK_DIRTY_HINT');
const MERMAID_DEBOUNCE_MS = 300;
const BLOCK_HTML_TAG_RE = /<(?:details|div|p|table|ul|ol|pre|hr|blockquote|section|article|h[1-6])\b/i;
const BARE_INLINE_OPEN_TAG_RE = /^<(kbd|sub|sup)\s*>$/i;
const BARE_INLINE_CLOSE_TAG_RE = /^<\/(kbd|sub|sup)\s*>$/i;
const BARE_INLINE_PAIR_TAG_RE = /^<\/?(?:kbd|sub|sup)\s*>$/i;

interface HastChild {
  type: string;
  value?: string;
  properties?: {
    className?: unknown;
  };
  children?: HastChild[];
}

function walkHastNodes(
  children: HastChild[],
  offset: number,
  decorations: Decoration[],
): number {
  let cursor = offset;

  for (const child of children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      cursor += child.value.length;
      continue;
    }

    if (child.type === 'element' && Array.isArray(child.children)) {
      const start = cursor;
      cursor = walkHastNodes(child.children, cursor, decorations);
      const classNames = Array.isArray(child.properties?.className)
        ? child.properties.className.filter(
            (item): item is string => typeof item === 'string',
          )
        : [];

      if (classNames.length > 0 && cursor > start) {
        decorations.push(
          Decoration.inline(start, cursor, {
            class: classNames.join(' '),
          }),
        );
      }
    }
  }

  return cursor;
}

function docHasHighlightableCode(doc: ProseNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) {
      return false;
    }
    if (node.type.name === 'code_block') {
      const language = String(node.attrs.language ?? '')
        .trim()
        .toLowerCase();
      if (language && language !== 'mermaid' && node.textContent.length > 0) {
        found = true;
        return false;
      }
    }
    return true;
  });
  return found;
}

function buildCodeDecorations(doc: ProseNode): DecorationSet {
  const lowlight = getLowlightSync();
  if (!lowlight) {
    return DecorationSet.empty;
  }

  const decorations: Decoration[] = [];

  doc.descendants((node, pos) => {
    if (node.type.name !== 'code_block') {
      return;
    }

    const language = String(node.attrs.language ?? '')
      .trim()
      .toLowerCase();
    if (!language || language === 'mermaid' || !lowlight.registered(language)) {
      return;
    }

    const text = node.textContent;
    if (!text) {
      return;
    }

    try {
      const tree = lowlight.highlight(language, text);
      walkHastNodes(tree.children as HastChild[], pos + 1, decorations);
    } catch {
      // Skip decoration if lowlight encounters an unexpected grammar error.
    }
  });

  return DecorationSet.create(doc, decorations);
}

/**
 * ProseMirror decoration plugin for lightweight syntax highlighting in code blocks.
 */
export const codeHighlightPlugin = $prose(() => {
  return new Plugin({
    key: CODE_HIGHLIGHT_PLUGIN_KEY,
    state: {
      init: (_, state) => buildCodeDecorations(state.doc),
      apply: (tr, prevSet) =>
        tr.docChanged || Boolean(tr.getMeta(CODE_HIGHLIGHT_PLUGIN_KEY))
          ? buildCodeDecorations(tr.doc)
          : prevSet,
    },
    view(editorView) {
      let destroyed = false;
      const maybeLoad = (doc: ProseNode): void => {
        if (getLowlightSync() !== null || !docHasHighlightableCode(doc)) {
          return;
        }
        void ensureLowlightLoaded()
          .then(() => {
            if (!destroyed) {
              editorView.dispatch(
                editorView.state.tr.setMeta(CODE_HIGHLIGHT_PLUGIN_KEY, { loaded: true }),
              );
            }
          })
          .catch(() => {
            // Ignore lazy-load failures so code blocks remain readable unhighlighted.
          });
      };

      maybeLoad(editorView.state.doc);

      return {
        update(view, prevState) {
          if (view.state.doc !== prevState.doc) {
            maybeLoad(view.state.doc);
          }
        },
        destroy() {
          destroyed = true;
        },
      };
    },
    props: {
      decorations(state) {
        return CODE_HIGHLIGHT_PLUGIN_KEY.getState(state);
      },
    },
  });
});

function updateCodeBlockLanguage(
  view: EditorView,
  getPos: () => number | undefined,
  nextLanguage: string,
): void {
  const pos = getPos();
  if (typeof pos !== 'number') {
    return;
  }
  const node = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'code_block') {
    return;
  }
  const normalized = nextLanguage.trim();
  if (String(node.attrs.language ?? '') === normalized) {
    return;
  }
  view.dispatch(
    view.state.tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      language: normalized,
    }),
  );
}

function updateCodeBlockText(
  view: EditorView,
  getPos: () => number | undefined,
  nextText: string,
): void {
  const pos = getPos();
  if (typeof pos !== 'number') {
    return;
  }
  const node = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'code_block') {
    return;
  }
  if (node.textContent === nextText) {
    return;
  }

  const from = pos + 1;
  const to = from + node.content.size;
  const tr = view.state.tr;
  if (nextText.length > 0) {
    tr.replaceWith(from, to, view.state.schema.text(nextText));
  } else {
    tr.delete(from, to);
  }
  view.dispatch(tr);
}

function createStandardCodeBlockView(
  initialNode: ProseNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let currentNode = initialNode;

  const dom = document.createElement('div');
  dom.className = 'elmark-code-block';
  dom.style.position = 'relative';

  const langInput = document.createElement('input');
  langInput.type = 'text';
  langInput.value = String(initialNode.attrs.language ?? '');
  langInput.placeholder = '语言';
  langInput.setAttribute('aria-label', '代码块语言');
  Object.assign(langInput.style, {
    position: 'absolute',
    top: '6px',
    right: '8px',
    width: '92px',
    height: '22px',
    padding: '0 6px',
    border: '1px solid var(--border-subtle)',
    borderRadius: '3px',
    background: 'var(--bg-canvas)',
    color: 'var(--text-muted)',
    fontFamily: 'var(--font-mono)',
    fontSize: '11px',
    textAlign: 'right',
    opacity: '0',
    transition: 'opacity 150ms ease',
    outline: 'none',
  });

  const pre = document.createElement('pre');
  pre.style.margin = '0';
  pre.style.padding = '0';
  pre.style.border = 'none';
  pre.style.background = 'transparent';

  const code = document.createElement('code');
  const syncLanguageAttr = (lang: string): void => {
    const clean = lang.trim();
    dom.dataset.language = clean;
    code.className = clean ? `language-${clean} hljs` : 'hljs';
    if (document.activeElement !== langInput) {
      langInput.value = clean;
    }
  };
  syncLanguageAttr(String(initialNode.attrs.language ?? ''));

  pre.appendChild(code);
  dom.appendChild(langInput);
  dom.appendChild(pre);

  let isHovered = false;
  let isInputFocused = false;
  const syncInputVisibility = (): void => {
    langInput.style.opacity = isHovered || isInputFocused ? '1' : '0';
  };

  dom.addEventListener('mouseenter', () => {
    isHovered = true;
    syncInputVisibility();
  });
  dom.addEventListener('mouseleave', () => {
    isHovered = false;
    syncInputVisibility();
  });
  langInput.addEventListener('focus', () => {
    isInputFocused = true;
    syncInputVisibility();
  });
  langInput.addEventListener('blur', () => {
    isInputFocused = false;
    syncInputVisibility();
    updateCodeBlockLanguage(view, getPos, langInput.value);
  });
  langInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      updateCodeBlockLanguage(view, getPos, langInput.value);
      view.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      langInput.value = String(currentNode.attrs.language ?? '');
      view.focus();
    }
  });

  return {
    dom,
    contentDOM: code,
    update(nextNode) {
      if (nextNode.type !== currentNode.type) {
        return false;
      }
      const nextLang = String(nextNode.attrs.language ?? '');
      if (nextLang.toLowerCase() === 'mermaid') {
        return false;
      }
      currentNode = nextNode;
      syncLanguageAttr(nextLang);
      return true;
    },
    stopEvent(event) {
      return event.target === langInput;
    },
    ignoreMutation(record) {
      return record.target === langInput || langInput.contains(record.target);
    },
  };
}

function createMermaidCodeBlockView(
  initialNode: ProseNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let currentNode = initialNode;
  let isEditing = false;
  let destroyed = false;
  let renderSeq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const seed = `${Math.random().toString(36).slice(2, 8)}`;

  const dom = document.createElement('div');
  dom.className = 'elmark-mermaid';
  dom.contentEditable = 'false';
  dom.tabIndex = -1;

  const header = document.createElement('div');
  header.className = 'elmark-mermaid-header';
  header.style.display = 'none';
  header.style.alignItems = 'center';
  header.style.justifyContent = 'space-between';
  header.style.gap = '8px';
  header.style.marginBottom = '8px';
  header.style.fontSize = '12px';
  header.style.color = 'var(--text-muted)';

  const langInput = document.createElement('input');
  langInput.type = 'text';
  langInput.value = String(initialNode.attrs.language ?? 'mermaid');
  langInput.setAttribute('aria-label', '代码块语言');
  Object.assign(langInput.style, {
    width: '100px',
    height: '22px',
    padding: '0 6px',
    border: '1px solid var(--border-strong)',
    borderRadius: '3px',
    background: 'var(--bg-canvas)',
    color: 'var(--text-secondary)',
    fontFamily: 'var(--font-mono)',
    fontSize: '11.5px',
  });

  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.textContent = '完成 (Esc)';
  Object.assign(doneBtn.style, {
    height: '22px',
    padding: '0 8px',
    border: '1px solid var(--border-strong)',
    borderRadius: '3px',
    background: 'var(--bg-canvas)',
    color: 'var(--text-secondary)',
    fontSize: '11.5px',
    cursor: 'pointer',
  });

  header.appendChild(langInput);
  header.appendChild(doneBtn);

  const textarea = document.createElement('textarea');
  textarea.className = 'elmark-mermaid-source';
  textarea.value = initialNode.textContent;
  textarea.rows = Math.max(3, initialNode.textContent.split('\n').length);
  Object.assign(textarea.style, {
    display: 'none',
    width: '100%',
    minHeight: '84px',
    marginBottom: '10px',
    padding: '10px 12px',
    border: '1px solid var(--border-strong)',
    borderRadius: '4px',
    background: 'var(--bg-code)',
    color: 'var(--text-primary)',
    fontFamily: 'var(--font-mono)',
    fontSize: '13px',
    lineHeight: '1.5',
    resize: 'vertical',
    outline: 'none',
  });

  const previewContainer = document.createElement('div');
  previewContainer.className = 'elmark-mermaid-preview';
  previewContainer.style.cursor = 'pointer';

  const errorBanner = document.createElement('div');
  errorBanner.className = 'elmark-mermaid-error';
  errorBanner.style.display = 'none';
  errorBanner.style.cursor = 'pointer';

  dom.appendChild(header);
  dom.appendChild(textarea);
  dom.appendChild(previewContainer);
  dom.appendChild(errorBanner);

  const renderCode = async (source: string): Promise<void> => {
    const seq = ++renderSeq;
    const result = await renderMermaidDiagram(source, seed);
    if (destroyed || seq !== renderSeq) {
      return;
    }

    if (result.ok) {
      errorBanner.style.display = 'none';
      errorBanner.textContent = '';
      previewContainer.style.display = 'block';
      previewContainer.innerHTML = result.svg;
    } else {
      previewContainer.style.display = 'none';
      previewContainer.innerHTML = '';
      errorBanner.style.display = 'block';
      errorBanner.textContent = result.error;
    }
  };

  const scheduleRender = (source: string): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void renderCode(source);
    }, MERMAID_DEBOUNCE_MS);
  };

  const setEditingMode = (editing: boolean, focusTextarea = false): void => {
    isEditing = editing;
    header.style.display = editing ? 'flex' : 'none';
    textarea.style.display = editing ? 'block' : 'none';
    dom.style.textAlign = editing ? 'left' : 'center';
    if (editing && focusTextarea) {
      textarea.focus();
    }
  };

  previewContainer.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!isEditing) {
      setEditingMode(true, true);
    }
  });

  errorBanner.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!isEditing) {
      setEditingMode(true, true);
    }
  });

  doneBtn.addEventListener('mousedown', (event) => {
    event.preventDefault();
  });
  doneBtn.addEventListener('click', () => {
    setEditingMode(false);
    view.focus();
  });

  langInput.addEventListener('blur', () => {
    updateCodeBlockLanguage(view, getPos, langInput.value);
  });
  langInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      updateCodeBlockLanguage(view, getPos, langInput.value);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setEditingMode(false);
      view.focus();
    }
  });

  textarea.addEventListener('input', () => {
    const nextText = textarea.value;
    textarea.rows = Math.max(3, nextText.split('\n').length);
    updateCodeBlockText(view, getPos, nextText);
    scheduleRender(nextText);
  });

  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setEditingMode(false);
      view.focus();
    }
  });

  dom.addEventListener('mousedown', (event) => {
    if (!isEditing) {
      return;
    }
    const target = event.target;
    if (
      target === textarea ||
      target === langInput ||
      target === doneBtn ||
      (target instanceof Node && (textarea.contains(target) || langInput.contains(target)))
    ) {
      return;
    }
    // Keep focus inside the active Mermaid editor when clicking preview/error/header surfaces.
    event.preventDefault();
  });

  dom.addEventListener('focusout', (event) => {
    if (!isEditing) {
      return;
    }
    const related = event.relatedTarget as Node | null;
    if (related && dom.contains(related)) {
      return;
    }
    setEditingMode(false);
  });

  void renderCode(initialNode.textContent);

  return {
    dom,
    update(nextNode) {
      if (nextNode.type !== currentNode.type) {
        return false;
      }
      const nextLang = String(nextNode.attrs.language ?? '');
      if (nextLang.toLowerCase() !== 'mermaid') {
        return false;
      }
      const textChanged = nextNode.textContent !== currentNode.textContent;
      currentNode = nextNode;

      if (textChanged) {
        if (textarea.value !== nextNode.textContent) {
          textarea.value = nextNode.textContent;
          textarea.rows = Math.max(3, nextNode.textContent.split('\n').length);
        }
        scheduleRender(nextNode.textContent);
      }
      return true;
    },
    stopEvent() {
      return true;
    },
    ignoreMutation() {
      return true;
    },
    destroy() {
      destroyed = true;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    },
  };
}

/**
 * Custom `code_block` NodeView routing `mermaid` blocks to a dual-state
 * SVG preview/source editor and all other blocks to a clean `.elmark-code-block`.
 */
export const codeBlockViewPlugin = $view(
  codeBlockSchema.node,
  () => (node, view, getPos) => {
    const language = String(node.attrs.language ?? '')
      .trim()
      .toLowerCase();
    if (language === 'mermaid') {
      return createMermaidCodeBlockView(node, view, getPos);
    }
    return createStandardCodeBlockView(node, view, getPos);
  },
);

export type RegisterRefreshCallback = (refresh: () => void) => () => void;

/**
 * Creates the custom `html` NodeView plugin that hides comment-only HTML
 * and safely renders sanitized reading HTML via DOMPurify.
 */
export function createHtmlViewPlugin(
  getDocumentDir: () => string | null,
  onOpenExternalUrl: (url: string) => void,
  registerRefresh?: RegisterRefreshCallback,
): MilkdownPlugin {
  return $view(htmlSchema.node, () => (initialNode) => {
    let currentNode = initialNode;
    const dom = document.createElement('span');
    dom.dataset.type = 'html';
    dom.contentEditable = 'false';

    const syncHtmlDom = (raw: string): void => {
      dom.dataset.value = raw;
      const hideHtmlNode = (className: string): void => {
        dom.className = className;
        dom.setAttribute('aria-hidden', 'true');
        dom.style.display = 'none';
        dom.style.padding = '';
        dom.style.margin = '';
        dom.style.border = '';
        dom.style.background = '';
        dom.innerHTML = '';
      };

      if (isHtmlCommentOnly(raw)) {
        hideHtmlNode('elmark-html-comment');
        return;
      }

      if (BARE_INLINE_PAIR_TAG_RE.test(raw.trim())) {
        hideHtmlNode('elmark-html-hidden');
        return;
      }

      const sanitized = sanitizeReadingHtml(raw, getDocumentDir());
      if (!sanitized.trim()) {
        hideHtmlNode('elmark-html-hidden');
        return;
      }

      const isBlockHtml = BLOCK_HTML_TAG_RE.test(sanitized);
      dom.className = 'elmark-html-block';
      dom.removeAttribute('aria-hidden');
      dom.style.display = isBlockHtml ? 'block' : 'inline';
      dom.style.padding = isBlockHtml ? '' : '0';
      dom.style.margin = isBlockHtml ? '' : '0';
      dom.style.border = isBlockHtml ? '' : 'none';
      dom.style.background = isBlockHtml ? '' : 'transparent';
      dom.innerHTML = sanitized;
    };

    dom.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) {
        return;
      }
      const anchor = target.closest('a[href]');
      if (anchor instanceof HTMLAnchorElement) {
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) {
          const href = anchor.getAttribute('href');
          if (href) {
            onOpenExternalUrl(href);
          }
        }
      }
    });

    syncHtmlDom(String(initialNode.attrs.value ?? ''));
    const unregister = registerRefresh?.(() => {
      syncHtmlDom(String(currentNode.attrs.value ?? ''));
    });

    return {
      dom,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        currentNode = nextNode;
        syncHtmlDom(String(nextNode.attrs.value ?? ''));
        return true;
      },
      stopEvent(event) {
        const target = event.target;
        if (!(target instanceof Element)) {
          return false;
        }
        return Boolean(target.closest('details, summary, a[href]'));
      },
      ignoreMutation() {
        return true;
      },
      destroy() {
        unregister?.();
      },
    };
  });
}

/**
 * Creates the custom `image` NodeView plugin that resolves local paths
 * dynamically via `resolveImageSrc`.
 */
export function createImageViewPlugin(
  getDocumentDir: () => string | null,
  registerRefresh?: RegisterRefreshCallback,
): MilkdownPlugin {
  return $view(imageSchema.node, () => (initialNode) => {
    let currentNode = initialNode;
    const img = document.createElement('img');

    const syncImageAttrs = (node: ProseNode): void => {
      const rawSrc = String(node.attrs.src ?? '');
      const resolved = resolveImageSrc(rawSrc, getDocumentDir());
      if (resolved) {
        img.setAttribute('src', resolved);
      } else {
        img.removeAttribute('src');
      }
      img.alt = String(node.attrs.alt ?? '');
      const title = String(node.attrs.title ?? '');
      if (title) {
        img.title = title;
      } else {
        img.removeAttribute('title');
      }
    };

    syncImageAttrs(initialNode);
    const unregister = registerRefresh?.(() => {
      syncImageAttrs(currentNode);
    });

    return {
      dom: img,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        currentNode = nextNode;
        syncImageAttrs(nextNode);
        return true;
      },
      destroy() {
        unregister?.();
      },
    };
  });
}

function buildInlineHtmlPairDecorations(doc: ProseNode): DecorationSet {
  const decorations: Decoration[] = [];

  doc.descendants((node, pos) => {
    if (!node.isTextblock) {
      return true;
    }

    const openStack: Array<{ tag: string; start: number }> = [];
    node.forEach((child, offset) => {
      if (child.type.name !== 'html') {
        return;
      }
      const raw = String(child.attrs.value ?? '').trim();
      const childPos = pos + 1 + offset;
      const openMatch = BARE_INLINE_OPEN_TAG_RE.exec(raw);
      if (openMatch) {
        openStack.push({
          tag: openMatch[1].toLowerCase(),
          start: childPos + child.nodeSize,
        });
        return;
      }

      const closeMatch = BARE_INLINE_CLOSE_TAG_RE.exec(raw);
      if (closeMatch) {
        const tag = closeMatch[1].toLowerCase();
        for (let i = openStack.length - 1; i >= 0; i -= 1) {
          if (openStack[i].tag === tag) {
            const [entry] = openStack.splice(i, 1);
            if (childPos > entry.start) {
              decorations.push(
                Decoration.inline(entry.start, childPos, {
                  class: `elmark-inline-${tag}`,
                }),
              );
            }
            break;
          }
        }
      }
    });

    return false;
  });

  return DecorationSet.create(doc, decorations);
}

/**
 * ProseMirror decoration plugin that styles paired inline HTML tags
 * (`<kbd>...</kbd>`, `<sub>...</sub>`, `<sup>...</sup>`) cleanly in place.
 */
export const inlineHtmlPairPlugin = $prose(() => {
  return new Plugin({
    key: INLINE_HTML_PAIR_PLUGIN_KEY,
    state: {
      init: (_, state) => buildInlineHtmlPairDecorations(state.doc),
      apply: (tr, prevSet) =>
        tr.docChanged ? buildInlineHtmlPairDecorations(tr.doc) : prevSet,
    },
    props: {
      decorations(state) {
        return INLINE_HTML_PAIR_PLUGIN_KEY.getState(state);
      },
    },
  });
});

/**
 * Custom `list_item` NodeView rendering interactive checkboxes for GFM task lists
 * while keeping standard bullet/ordered list items lightweight.
 */
export const taskListItemViewPlugin = $view(
  listItemSchema.node,
  () => (initialNode, view, getPos) => {
    let currentNode = initialNode;
    const isTask = initialNode.attrs.checked !== null && initialNode.attrs.checked !== undefined;

    const li = document.createElement('li');
    const syncBaseAttrs = (node: ProseNode): void => {
      const taskItem = node.attrs.checked !== null && node.attrs.checked !== undefined;
      li.dataset.itemType = taskItem ? 'task' : String(node.attrs.listType ?? 'bullet');
      if (node.attrs.label != null) {
        li.dataset.label = String(node.attrs.label);
      }
      if (node.attrs.listType != null) {
        li.dataset.listType = String(node.attrs.listType);
      }
      if (node.attrs.spread != null) {
        li.dataset.spread = String(node.attrs.spread);
      }
      if (taskItem) {
        li.dataset.checked = String(Boolean(node.attrs.checked));
      } else {
        delete li.dataset.checked;
      }
    };

    syncBaseAttrs(initialNode);

    if (!isTask) {
      return {
        dom: li,
        contentDOM: li,
        update(nextNode) {
          if (nextNode.type !== currentNode.type) {
            return false;
          }
          const nextIsTask =
            nextNode.attrs.checked !== null && nextNode.attrs.checked !== undefined;
          if (nextIsTask) {
            return false;
          }
          currentNode = nextNode;
          syncBaseAttrs(nextNode);
          return true;
        },
      };
    }

    li.className = 'elmark-task-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'elmark-task-checkbox';
    checkbox.contentEditable = 'false';
    checkbox.setAttribute('aria-label', '切换任务状态');
    checkbox.checked = Boolean(initialNode.attrs.checked);

    const content = document.createElement('div');
    content.className = 'elmark-task-content';

    li.appendChild(checkbox);
    li.appendChild(content);

    checkbox.addEventListener('mousedown', (event) => {
      event.stopPropagation();
    });

    checkbox.addEventListener('change', (event) => {
      event.stopPropagation();
      const pos = getPos();
      if (typeof pos !== 'number') {
        return;
      }
      const latestNode = view.state.doc.nodeAt(pos);
      if (!latestNode || latestNode.attrs.checked == null) {
        return;
      }
      const nextChecked = checkbox.checked;
      if (Boolean(latestNode.attrs.checked) === nextChecked) {
        return;
      }
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...latestNode.attrs,
          checked: nextChecked,
        }),
      );
    });

    return {
      dom: li,
      contentDOM: content,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        const nextIsTask =
          nextNode.attrs.checked !== null && nextNode.attrs.checked !== undefined;
        if (!nextIsTask) {
          return false;
        }
        currentNode = nextNode;
        syncBaseAttrs(nextNode);
        checkbox.checked = Boolean(nextNode.attrs.checked);
        return true;
      },
      stopEvent(event) {
        return event.target === checkbox;
      },
      ignoreMutation(record) {
        return (
          record.target === checkbox ||
          (record.type === 'attributes' && record.target === li)
        );
      },
    };
  },
);

const EMPTY_TASK_LIST_RE = /^\[([ xX])\]$/;
const TASK_LIST_INPUT_RE = /^\[([ xX])\]\s$/;
const TABLE_CELL_CHECKBOX_RE = /(?:^|(?<=\s))\[([ xX])\](?=\s|$)/g;
const INLINE_CHECKBOX_INPUT_RE = /(?:^|\s)(\[([ xX])\])\s$/;
const TABLE_CELL_SKIP_TYPES = new Set([
  'code',
  'inlineCode',
  'math',
  'inlineMath',
  'html',
  'link',
  'wikiLink',
  'inlineCheckbox',
]);

interface TaskMdastNode {
  type: string;
  checked?: boolean | null;
  value?: string;
  children?: TaskMdastNode[];
}

interface UnifiedProcessorLike {
  data: () => Record<string, unknown>;
}

function registerTaskToMarkdownExtension(
  processor: unknown,
  extension: Record<string, unknown>,
): void {
  const proc = processor as UnifiedProcessorLike | undefined;
  if (!proc || typeof proc.data !== 'function') {
    return;
  }
  const data = proc.data();
  const list =
    (data.toMarkdownExtensions as Record<string, unknown>[] | undefined) ?? [];
  data.toMarkdownExtensions = list;
  list.push(extension);
}

function splitTableCellCheckboxes(value: string): TaskMdastNode[] | null {
  TABLE_CELL_CHECKBOX_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let lastIndex = 0;
  const parts: TaskMdastNode[] = [];
  let changed = false;

  while ((match = TABLE_CELL_CHECKBOX_RE.exec(value)) !== null) {
    changed = true;
    if (match.index > lastIndex) {
      parts.push({ type: 'text', value: value.slice(lastIndex, match.index) });
    }
    parts.push({
      type: 'inlineCheckbox',
      checked: match[1].toLowerCase() === 'x',
    });
    lastIndex = match.index + match[0].length;
  }

  if (!changed) {
    return null;
  }
  if (lastIndex < value.length) {
    parts.push({ type: 'text', value: value.slice(lastIndex) });
  }
  return parts;
}

function transformTableCellCheckboxes(node: TaskMdastNode, inTableCell = false): void {
  if (TABLE_CELL_SKIP_TYPES.has(node.type) || !Array.isArray(node.children)) {
    return;
  }
  const insideCell = inTableCell || node.type === 'tableCell';

  if (!insideCell) {
    for (const child of node.children) {
      transformTableCellCheckboxes(child, false);
    }
    return;
  }

  const nextChildren: TaskMdastNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const split = splitTableCellCheckboxes(child.value);
      if (split) {
        nextChildren.push(...split);
      } else {
        nextChildren.push(child);
      }
      continue;
    }
    transformTableCellCheckboxes(child, true);
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

/**
 * Parses `[ ]` / `[x]` / `[X]` inside Markdown table cells into `inlineCheckbox`
 * nodes and serializes them back without escaping `[` / `]`.
 */
export const tableCellCheckboxRemarkPlugin = $remark(
  'remarkTableCellCheckbox',
  () => {
    return function remarkTableCellCheckbox(this: unknown) {
      registerTaskToMarkdownExtension(this, {
        handlers: {
          inlineCheckbox(node: TaskMdastNode) {
            return node.checked ? '[x]' : '[ ]';
          },
        },
      });
      return (tree: unknown) => {
        transformTableCellCheckboxes(tree as TaskMdastNode);
      };
    };
  },
);

/**
 * Inline atom node representing a clickable `[ ]` / `[x]` checkbox inside table cells.
 */
export const inlineCheckboxSchema = $nodeSchema('inline_checkbox', () => ({
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  attrs: {
    checked: {
      default: false,
      validate: 'boolean',
    },
  },
  parseDOM: [
    {
      tag: 'span[data-type="inline_checkbox"]',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) {
          return false;
        }
        return {
          checked: dom.dataset.checked === 'true',
        };
      },
    },
  ],
  toDOM: (node) => {
    const checked = Boolean(node.attrs.checked);
    return [
      'span',
      {
        class: 'elmark-inline-checkbox',
        'data-type': 'inline_checkbox',
        'data-checked': String(checked),
      },
      [
        'input',
        {
          type: 'checkbox',
          class: 'elmark-task-checkbox elmark-inline-checkbox-input',
          ...(checked ? { checked: 'checked' } : {}),
        },
      ],
    ];
  },
  parseMarkdown: {
    match: (node) => node.type === 'inlineCheckbox',
    runner: (state, node, type) => {
      state.addNode(type, {
        checked: Boolean((node as unknown as TaskMdastNode).checked),
      });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'inline_checkbox',
    runner: (state, node) => {
      state.addNode('inlineCheckbox', undefined, undefined, {
        checked: Boolean(node.attrs.checked),
      });
    },
  },
}));

/**
 * Interactive NodeView for `inline_checkbox` inside Markdown table cells.
 */
export const inlineCheckboxViewPlugin = $view(
  inlineCheckboxSchema.node,
  () => (initialNode, view, getPos): NodeView => {
    let currentNode = initialNode;

    const dom = document.createElement('span');
    dom.className = 'elmark-inline-checkbox';
    dom.dataset.type = 'inline_checkbox';
    dom.contentEditable = 'false';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'elmark-task-checkbox elmark-inline-checkbox-input';
    checkbox.contentEditable = 'false';
    checkbox.setAttribute('aria-label', '切换表格复选框状态');

    const syncChecked = (node: ProseNode): void => {
      const checked = Boolean(node.attrs.checked);
      dom.dataset.checked = String(checked);
      checkbox.checked = checked;
    };

    syncChecked(initialNode);
    dom.appendChild(checkbox);

    checkbox.addEventListener('mousedown', (event) => {
      event.stopPropagation();
    });

    checkbox.addEventListener('change', (event) => {
      event.stopPropagation();
      const pos = getPos();
      if (typeof pos !== 'number') {
        return;
      }
      const latestNode = view.state.doc.nodeAt(pos);
      if (!latestNode || latestNode.type.name !== 'inline_checkbox') {
        return;
      }
      const nextChecked = checkbox.checked;
      if (Boolean(latestNode.attrs.checked) === nextChecked) {
        return;
      }
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...latestNode.attrs,
          checked: nextChecked,
        }),
      );
    });

    return {
      dom,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        currentNode = nextNode;
        syncChecked(nextNode);
        return true;
      },
      stopEvent(event) {
        return event.target === checkbox || dom.contains(event.target as Node);
      },
      ignoreMutation() {
        return true;
      },
    };
  },
);

/**
 * Converts typed `[ ] `, `[x] `, or `[X] ` inside table cells into `inline_checkbox`.
 */
export const inlineCheckboxInputRule = $inputRule((ctx) => {
  return new InputRule(INLINE_CHECKBOX_INPUT_RE, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type.spec.code) {
      return null;
    }
    const codeMark = state.schema.marks.inlineCode ?? state.schema.marks.code;
    if (codeMark && (state.storedMarks?.some((m) => m.type === codeMark) || state.doc.rangeHasMark(start, end, codeMark))) {
      return null;
    }

    let inTableCell = false;
    for (let d = $start.depth; d > 0; d -= 1) {
      const name = $start.node(d).type.name;
      if (name === 'table_cell' || name === 'table_header') {
        inTableCell = true;
        break;
      }
    }
    if (!inTableCell) {
      return null;
    }

    const tokenStart = end - match[1].length;
    const checked = match[2].toLowerCase() === 'x';
    return state.tr.replaceWith(
      tokenStart,
      end,
      inlineCheckboxSchema.type(ctx).create({ checked }),
    );
  });
});

function normalizeEmptyTaskItems(node: TaskMdastNode): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  for (const child of node.children) {
    if (child.type === 'listItem' && child.checked == null && Array.isArray(child.children)) {
      const first = child.children[0];
      if (
        first &&
        first.type === 'paragraph' &&
        Array.isArray(first.children) &&
        first.children.length === 1 &&
        first.children[0].type === 'text' &&
        typeof first.children[0].value === 'string'
      ) {
        const match = EMPTY_TASK_LIST_RE.exec(first.children[0].value.trim());
        if (match) {
          child.checked = match[1].toLowerCase() === 'x';
          first.children = [];
        }
      }
    }
    if (child.type !== 'code') {
      normalizeEmptyTaskItems(child);
    }
  }
}

/**
 * Normalizes empty `- [ ]` / `- [x]` list items that `remark-gfm` leaves as
 * unchecked plain bullets when no trailing task label follows the checkbox.
 */
export const emptyTaskListRemarkPlugin = $remark('remarkEmptyTaskList', () => {
  return () => (tree: unknown) => {
    normalizeEmptyTaskItems(tree as TaskMdastNode);
  };
});

/**
 * Supports typing `[ ] `, `[x] `, or `[X] ` either inside an existing list item
 * (including uppercase `[X]`) or directly at the start of a plain paragraph.
 */
export const taskListCompatInputRule = $inputRule((ctx) => {
  return new InputRule(TASK_LIST_INPUT_RE, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type.name !== 'paragraph' || start !== $start.start()) {
      return null;
    }
    if ($start.parent.type.spec.code) {
      return null;
    }

    const checked = match[1].toLowerCase() === 'x';

    for (let d = $start.depth; d > 0; d -= 1) {
      const ancestor = $start.node(d);
      if (ancestor.type.name === 'list_item') {
        if (ancestor.attrs.checked != null) {
          return null;
        }
        const listItemPos = $start.before(d);
        return state.tr
          .deleteRange(start, end)
          .setNodeMarkup(listItemPos, undefined, {
            ...ancestor.attrs,
            checked,
          });
      }
    }

    const tr = state.tr.deleteRange(start, end);
    const mappedStart = tr.mapping.map(start);
    const $mapped = tr.doc.resolve(mappedStart);
    const range = $mapped.blockRange($mapped);
    if (!range) {
      return null;
    }

    const bulletWrapping = findWrapping(range, bulletListSchema.type(ctx));
    if (!bulletWrapping) {
      return null;
    }

    const listItemType = listItemSchema.type(ctx);
    const wrappers = bulletWrapping.map((entry) =>
      entry.type === listItemType
        ? {
            type: listItemType,
            attrs: {
              label: '•',
              listType: 'bullet',
              spread: false,
              checked,
            },
          }
        : entry,
    );

    return tr.wrap(range, wrappers);
  });
});

/**
 * Continues GFM task lists with an unchecked `- [ ]` item when pressing Enter
 * inside a non-empty task item (empty items still fall through to lift/exit).
 */
export const taskListEnterShortcut = $shortcut((ctx) => ({
  Enter: (state, dispatch) => {
    const { selection } = state;
    if (!selection.empty) {
      return false;
    }
    const { $from } = selection;
    if ($from.depth < 2 || $from.parent.content.size === 0) {
      return false;
    }
    const parentItem = $from.node(-1);
    if (
      parentItem.type.name !== 'list_item' ||
      parentItem.attrs.checked === null ||
      parentItem.attrs.checked === undefined
    ) {
      return false;
    }
    return splitListItem(listItemSchema.type(ctx), {
      ...parentItem.attrs,
      checked: false,
    })(state, dispatch);
  },
}));

/**
 * Complete task-list plugin bundle: empty `- [ ]` remark normalization,
 * interactive checkbox NodeView, standalone/list `[ ] ` input rule, and Enter continuation.
 */
export const taskListPlugins: MilkdownPlugin[] = [
  emptyTaskListRemarkPlugin,
  taskListItemViewPlugin,
  taskListCompatInputRule,
  taskListEnterShortcut,
  tableCellCheckboxRemarkPlugin,
  inlineCheckboxSchema,
  inlineCheckboxViewPlugin,
  inlineCheckboxInputRule,
].flat();

/**
 * Lightweight ProseMirror plugin that notifies immediately (0ms) when a non-sync
 * document transaction mutates the editor state.
 */
export function createDirtyHintPlugin(
  shouldIgnore: () => boolean,
  onDirty: () => void,
): MilkdownPlugin {
  return $prose(() => {
    return new Plugin({
      key: DIRTY_HINT_PLUGIN_KEY,
      state: {
        init: () => null,
        apply(tr) {
          if (tr.docChanged && !shouldIgnore()) {
            onDirty();
          }
          return null;
        },
      },
    });
  });
}

/**
 * Applies column alignment to the header cell and all body cells in the active
 * table column(s) in a single transaction so Milkdown GFM's `keepTableAlignPlugin`
 * preserves the alignment from any cell (header or body).
 */
export function applyColumnAlignment(
  view: EditorView,
  align: 'left' | 'center' | 'right',
): boolean {
  const { state } = view;
  if (!isInTable(state)) {
    return false;
  }

  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }

  const tr = state.tr;
  const seen = new Set<number>();
  let changed = false;

  for (let row = 0; row < rect.map.height; row += 1) {
    for (let col = rect.left; col < rect.right; col += 1) {
      const relPos = rect.map.map[row * rect.map.width + col];
      if (seen.has(relPos)) {
        continue;
      }
      seen.add(relPos);
      const absPos = rect.tableStart + relPos;
      const cellNode = state.doc.nodeAt(absPos);
      if (!cellNode) {
        continue;
      }
      if (cellNode.attrs.alignment !== align) {
        tr.setNodeMarkup(absPos, undefined, {
          ...cellNode.attrs,
          alignment: align,
        });
        changed = true;
      }
    }
  }

  if (changed) {
    view.dispatch(tr);
  }
  view.focus();
  return changed;
}
