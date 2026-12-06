import type { Ctx, MilkdownPlugin } from '@milkdown/kit/ctx';
import { SchemaReady, inputRulesCtx } from '@milkdown/kit/core';
import { headingSchema } from '@milkdown/kit/preset/commonmark';
import {
  footnoteDefinitionSchema,
  footnoteReferenceSchema,
  remarkGFMPlugin,
  strikethroughSchema,
} from '@milkdown/kit/preset/gfm';
import { markRule } from '@milkdown/kit/prose';
import { InputRule } from '@milkdown/kit/prose/inputrules';
import {
  Fragment,
  type MarkType,
  type Node as ProseNode,
} from '@milkdown/kit/prose/model';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import type { EditorView, NodeView } from '@milkdown/kit/prose/view';
import {
  $inputRule,
  $markSchema,
  $nodeSchema,
  $prose,
  $remark,
  $view,
} from '@milkdown/kit/utils';
import remarkMath from 'remark-math';
import { resolveEmoji } from '../emojiMap';
import { renderKatex } from '../katexRenderer';

interface MdastNode {
  type: string;
  value?: string;
  shortcode?: string;
  depth?: number;
  data?: Record<string, unknown>;
  children?: MdastNode[];
  [key: string]: unknown;
}

interface UnifiedProcessorLike {
  data: () => Record<string, unknown>;
}

const SKIP_TEXT_TRANSFORM_TYPES = new Set([
  'code',
  'inlineCode',
  'math',
  'inlineMath',
  'html',
  'yaml',
  'toml',
  'emoji',
  'headingCustomId',
]);

const HEADING_CUSTOM_ID_RE = /\s*\{#([A-Za-z0-9_:-]+)\}\s*$/;
const EMOJI_TOKEN_RE = /:([a-z0-9_+-]+):/gi;
const SUBSCRIPT_TOKEN_RE = /(?<!~)~(?![~\s])([^~\n]*?[^\s~]|[^\s~])(?<!~)~(?!~)/;
const SUPERSCRIPT_TOKEN_RE =
  /(?<![[\^])\^(?![\^\s])([^\^\n]*?[^\s^]|[^\s^])(?<!\^)\^(?!\^)/;
const HIGHLIGHT_TOKEN_RE = /==(?![=\s])([^=\n]*?[^\s=]|[^\s=])==/;

const FOOTNOTE_UX_PLUGIN_KEY = new PluginKey('ELMARK_FOOTNOTE_UX');
const MATH_DEBOUNCE_MS = 180;
const FOOTNOTE_HIGHLIGHT_MS = 1600;

const lastClickedFootnoteRefByView = new WeakMap<
  EditorView,
  Map<string, HTMLElement>
>();

function registerToMarkdownExtension(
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

function transformTextNodes(
  node: MdastNode,
  splitText: (value: string) => MdastNode[] | null,
): void {
  if (SKIP_TEXT_TRANSFORM_TYPES.has(node.type) || !Array.isArray(node.children)) {
    return;
  }

  const nextChildren: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const replaced = splitText(child.value);
      if (replaced && replaced.length > 0) {
        nextChildren.push(...replaced);
      } else {
        nextChildren.push(child);
      }
      continue;
    }

    transformTextNodes(child, splitText);
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

function createRemarkSyntaxPlugin(
  id: string,
  transformTree: (tree: MdastNode) => void,
  handlers: Record<string, (...args: never[]) => string>,
) {
  return $remark(id, () => {
    return function remarkSyntaxPlugin(this: unknown) {
      registerToMarkdownExtension(this, { handlers });
      return (tree: unknown) => {
        transformTree(tree as MdastNode);
      };
    };
  });
}

function makeInlineWrapperHandler(marker: string, constructName: string) {
  function handler(
    node: MdastNode,
    _parent: unknown,
    state: {
      createTracker: (info: unknown) => {
        move: (value: string) => string;
        current: () => Record<string, unknown>;
      };
      enter: (name: string) => () => void;
      containerPhrasing: (
        node: MdastNode,
        info: Record<string, unknown>,
      ) => string;
    },
    info: unknown,
  ): string {
    const tracker = state.createTracker(info);
    const exit = state.enter(constructName);
    let value = tracker.move(marker);
    value += state.containerPhrasing(node, {
      ...tracker.current(),
      before: value,
      after: marker[0],
    });
    value += tracker.move(marker);
    exit();
    return value;
  }
  handler.peek = () => marker[0];
  return handler;
}

function isInCodeContext(
  state: EditorView['state'],
  from: number,
  to: number,
): boolean {
  const $from = state.doc.resolve(from);
  if ($from.parent.type.spec.code) {
    return true;
  }
  const codeMark = state.schema.marks.inlineCode ?? state.schema.marks.code;
  if (!codeMark) {
    return false;
  }
  if (state.storedMarks?.some((m) => m.type === codeMark)) {
    return true;
  }
  return state.doc.rangeHasMark(from, to, codeMark);
}

function createInlineMarkInputRule(
  regex: RegExp,
  getMarkType: (ctx: Ctx) => MarkType,
  ctx: Ctx,
): InputRule {
  return new InputRule(regex, (state, match, start, end) => {
    const inner = match[1];
    if (!inner || isInCodeContext(state, start, end)) {
      return null;
    }
    const markType = getMarkType(ctx);
    const tr = state.tr;
    tr.replaceWith(
      start,
      end,
      state.schema.text(inner, [markType.create()]),
    );
    tr.removeStoredMark(markType);
    return tr;
  });
}

// ============================================================================
// 1. GFM Single-Tilde Configuration & InputRule Guard
// ============================================================================

/**
 * Configures Milkdown's GFM plugin with `singleTilde: false` so `~sub~` does
 * not collide with `~~strikethrough~~`.
 */
export function configureInlineGfm(ctx: Ctx): void {
  ctx.set(remarkGFMPlugin.options.key, { singleTilde: false });
}

const fixGfmTildeInputRulePlugin: MilkdownPlugin = (ctx) => async () => {
  await ctx.wait(SchemaReady);
  const strikeType = strikethroughSchema.type(ctx);
  ctx.update(inputRulesCtx, (rules) =>
    rules.map((rule) => {
      const matchSource = (rule as unknown as { match?: RegExp }).match?.source;
      if (matchSource && matchSource.includes('~{1,2}')) {
        return markRule(/(?<![\w:/])(~~)(.+?)\1(?!\w|\/)$/, strikeType);
      }
      return rule;
    }),
  );
};

// ============================================================================
// 2. Emoji Shortcodes (:rocket:)
// ============================================================================

function splitEmojiText(value: string): MdastNode[] | null {
  EMOJI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let lastIndex = 0;
  const parts: MdastNode[] = [];
  let changed = false;

  while ((match = EMOJI_TOKEN_RE.exec(value)) !== null) {
    const rawCode = match[1];
    const normalized = rawCode.toLowerCase();
    if (!resolveEmoji(normalized)) {
      continue;
    }
    changed = true;
    if (match.index > lastIndex) {
      parts.push({ type: 'text', value: value.slice(lastIndex, match.index) });
    }
    parts.push({ type: 'emoji', shortcode: normalized });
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

export const remarkEmojiPlugin = createRemarkSyntaxPlugin(
  'remarkEmoji',
  (tree) => transformTextNodes(tree, splitEmojiText),
  {
    emoji(node: MdastNode) {
      const code = String(node.shortcode ?? node.value ?? '');
      return `:${code}:`;
    },
  },
);

export const emojiSchema = $nodeSchema('emoji', () => ({
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  attrs: {
    shortcode: {
      default: '',
      validate: 'string',
    },
  },
  parseDOM: [
    {
      tag: 'span.elmark-emoji[data-shortcode]',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) {
          return false;
        }
        return { shortcode: dom.dataset.shortcode ?? '' };
      },
    },
  ],
  toDOM: (node) => {
    const shortcode = String(node.attrs.shortcode ?? '');
    const glyph = resolveEmoji(shortcode) ?? `:${shortcode}:`;
    return [
      'span',
      {
        class: 'elmark-emoji',
        'data-shortcode': shortcode,
        title: `:${shortcode}:`,
      },
      glyph,
    ];
  },
  parseMarkdown: {
    match: (node) => node.type === 'emoji',
    runner: (state, node, type) => {
      state.addNode(type, {
        shortcode: String((node as MdastNode).shortcode ?? ''),
      });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'emoji',
    runner: (state, node) => {
      state.addNode('emoji', undefined, undefined, {
        shortcode: String(node.attrs.shortcode ?? ''),
      });
    },
  },
}));

export const emojiInputRule = $inputRule((ctx) => {
  return new InputRule(/:([a-z0-9_+-]+):$/i, (state, match, start, end) => {
    const shortcode = match[1].toLowerCase();
    if (!resolveEmoji(shortcode) || isInCodeContext(state, start, end)) {
      return null;
    }
    return state.tr.replaceWith(
      start,
      end,
      emojiSchema.type(ctx).create({ shortcode }),
    );
  });
});

// ============================================================================
// 3. Footnotes UX (Click-to-jump, Hover Tooltip, Backlink, InputRule)
// ============================================================================

function findFootnoteElement(
  root: HTMLElement,
  selector: string,
  label: string,
): HTMLElement | null {
  const candidates = root.querySelectorAll<HTMLElement>(selector);
  for (const el of candidates) {
    if (el.dataset.label === label) {
      return el;
    }
  }
  return null;
}

function flashFootnoteHighlight(
  el: HTMLElement,
  activeTimers: Set<ReturnType<typeof setTimeout>>,
): void {
  el.classList.add('elmark-footnote-highlight');
  const timer = setTimeout(() => {
    activeTimers.delete(timer);
    el.classList.remove('elmark-footnote-highlight');
  }, FOOTNOTE_HIGHLIGHT_MS);
  activeTimers.add(timer);
}

export const footnoteDefinitionViewPlugin = $view(
  footnoteDefinitionSchema.node,
  () => (initialNode, view) => {
    let currentNode = initialNode;
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();

    const dl = document.createElement('dl');
    dl.dataset.type = 'footnote_definition';

    const dt = document.createElement('dt');
    const dd = document.createElement('dd');

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'elmark-footnote-backref';
    backBtn.contentEditable = 'false';
    backBtn.textContent = '↩';
    backBtn.title = '返回脚注引用处';
    backBtn.setAttribute('aria-label', '返回脚注引用处');

    const syncLabel = (node: ProseNode): void => {
      const label = String(node.attrs.label ?? '');
      dl.dataset.label = label;
      dt.textContent = label;
    };

    syncLabel(initialNode);

    backBtn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    backBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const label = String(currentNode.attrs.label ?? '');
      if (!label) {
        return;
      }
      const tracked = lastClickedFootnoteRefByView.get(view)?.get(label);
      const targetRef =
        tracked && tracked.isConnected
          ? tracked
          : findFootnoteElement(
              view.dom,
              'sup[data-type="footnote_reference"]',
              label,
            );
      if (!targetRef) {
        return;
      }
      targetRef.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      flashFootnoteHighlight(targetRef, activeTimers);
    });

    dl.appendChild(dt);
    dl.appendChild(dd);
    dl.appendChild(backBtn);

    return {
      dom: dl,
      contentDOM: dd,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        currentNode = nextNode;
        syncLabel(nextNode);
        return true;
      },
      stopEvent(event) {
        return event.target === backBtn || backBtn.contains(event.target as Node);
      },
      ignoreMutation(record) {
        return (
          record.target === backBtn ||
          backBtn.contains(record.target) ||
          record.target === dt ||
          dt.contains(record.target)
        );
      },
      destroy() {
        for (const timer of activeTimers) {
          clearTimeout(timer);
        }
        activeTimers.clear();
      },
    };
  },
);

export const footnoteUxPlugin = $prose(() => {
  return new Plugin({
    key: FOOTNOTE_UX_PLUGIN_KEY,
    view(editorView) {
      const activeTimers = new Set<ReturnType<typeof setTimeout>>();
      const refMap = new Map<string, HTMLElement>();
      lastClickedFootnoteRefByView.set(editorView, refMap);

      let tooltipEl: HTMLDivElement | null = null;
      let activeHoverRef: HTMLElement | null = null;

      const hideTooltip = (): void => {
        activeHoverRef = null;
        if (tooltipEl) {
          tooltipEl.style.display = 'none';
        }
      };

      const ensureTooltip = (): HTMLDivElement => {
        if (!tooltipEl) {
          tooltipEl = document.createElement('div');
          tooltipEl.className = 'elmark-footnote-tooltip';
          tooltipEl.setAttribute('role', 'tooltip');
          tooltipEl.style.display = 'none';
          document.body.appendChild(tooltipEl);
        }
        return tooltipEl;
      };

      const showTooltipForRef = (refEl: HTMLElement): void => {
        const label = refEl.dataset.label ?? '';
        if (!label) {
          return;
        }
        const defEl = findFootnoteElement(
          editorView.dom,
          'dl[data-type="footnote_definition"]',
          label,
        );
        const previewText =
          defEl?.querySelector('dd')?.textContent?.trim() ?? '';
        const tip = ensureTooltip();
        tip.textContent = previewText
          ? `[${label}] ${previewText}`
          : `[${label}] 未定义脚注`;
        tip.style.display = 'block';

        const rect = refEl.getBoundingClientRect();
        const top = rect.top > 72 ? rect.top - 38 : rect.bottom + 8;
        const left = Math.max(
          8,
          Math.min(window.innerWidth - 368, rect.left),
        );
        tip.style.top = `${Math.max(8, top)}px`;
        tip.style.left = `${left}px`;
        activeHoverRef = refEl;
      };

      const handleClick = (event: MouseEvent): void => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        const refEl = target.closest<HTMLElement>(
          'sup[data-type="footnote_reference"]',
        );
        if (!refEl || !editorView.dom.contains(refEl)) {
          return;
        }
        const label = refEl.dataset.label ?? '';
        if (!label) {
          return;
        }
        refMap.set(label, refEl);
        const defEl = findFootnoteElement(
          editorView.dom,
          'dl[data-type="footnote_definition"]',
          label,
        );
        if (!defEl) {
          return;
        }
        defEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        flashFootnoteHighlight(defEl, activeTimers);
      };

      const handleMouseOver = (event: MouseEvent): void => {
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        const refEl = target.closest<HTMLElement>(
          'sup[data-type="footnote_reference"]',
        );
        if (!refEl || !editorView.dom.contains(refEl)) {
          return;
        }
        showTooltipForRef(refEl);
      };

      const handleMouseOut = (event: MouseEvent): void => {
        if (!activeHoverRef) {
          return;
        }
        const related = event.relatedTarget;
        if (related instanceof Node && activeHoverRef.contains(related)) {
          return;
        }
        hideTooltip();
      };

      editorView.dom.addEventListener('click', handleClick);
      editorView.dom.addEventListener('mouseover', handleMouseOver);
      editorView.dom.addEventListener('mouseout', handleMouseOut);

      return {
        destroy() {
          editorView.dom.removeEventListener('click', handleClick);
          editorView.dom.removeEventListener('mouseover', handleMouseOver);
          editorView.dom.removeEventListener('mouseout', handleMouseOut);
          for (const timer of activeTimers) {
            clearTimeout(timer);
          }
          activeTimers.clear();
          refMap.clear();
          lastClickedFootnoteRefByView.delete(editorView);
          if (tooltipEl) {
            tooltipEl.remove();
            tooltipEl = null;
          }
        },
      };
    },
  });
});

export const footnoteRefInputRule = $inputRule((ctx) => {
  return new InputRule(/\[\^([^\s\]]+)\]$/, (state, match, start, end) => {
    const label = match[1];
    if (!label || isInCodeContext(state, start, end)) {
      return null;
    }
    return state.tr.replaceWith(
      start,
      end,
      footnoteReferenceSchema.type(ctx).create({ label }),
    );
  });
});

// ============================================================================
// 4. Math ($...$ & $$...$$ with Lazy KaTeX)
// ============================================================================

export const remarkMathPlugin = $remark('remarkMath', () => remarkMath);

export const mathInlineSchema = $nodeSchema('math_inline', () => ({
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  attrs: {
    value: {
      default: '',
      validate: 'string',
    },
  },
  parseDOM: [
    {
      tag: 'span[data-type="math_inline"]',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) {
          return false;
        }
        return { value: dom.dataset.value ?? dom.textContent ?? '' };
      },
    },
  ],
  toDOM: (node) => {
    const value = String(node.attrs.value ?? '');
    return [
      'span',
      {
        class: 'elmark-math-inline',
        'data-type': 'math_inline',
        'data-value': value,
      },
      value,
    ];
  },
  parseMarkdown: {
    match: ({ type }) => type === 'inlineMath',
    runner: (state, node, type) => {
      state.addNode(type, { value: String((node as MdastNode).value ?? '') });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'math_inline',
    runner: (state, node) => {
      state.addNode('inlineMath', undefined, String(node.attrs.value ?? ''));
    },
  },
}));

function updateMathNodeValue(
  view: EditorView,
  getPos: () => number | undefined,
  expectedTypeName: string,
  nextValue: string,
): void {
  const pos = getPos();
  if (typeof pos !== 'number') {
    return;
  }
  const node = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== expectedTypeName) {
    return;
  }
  if (String(node.attrs.value ?? '') === nextValue) {
    return;
  }
  view.dispatch(
    view.state.tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      value: nextValue,
    }),
  );
}

export const mathInlineViewPlugin = $view(
  mathInlineSchema.node,
  () => (initialNode, view, getPos): NodeView => {
    let currentNode = initialNode;
    let isEditing = false;
    let destroyed = false;
    let renderSeq = 0;

    const dom = document.createElement('span');
    dom.className = 'elmark-math-inline';
    dom.dataset.type = 'math_inline';
    dom.contentEditable = 'false';

    const preview = document.createElement('span');
    preview.className = 'elmark-math-inline-preview';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'elmark-math-inline-input';
    input.setAttribute('aria-label', '行内公式 TeX 源码');
    input.style.display = 'none';

    dom.appendChild(preview);
    dom.appendChild(input);

    const renderTex = async (tex: string): Promise<void> => {
      const seq = ++renderSeq;
      dom.dataset.value = tex;
      if (!tex.trim()) {
        preview.classList.remove('is-error');
        preview.textContent = '$ $';
        return;
      }
      preview.textContent = `$${tex}$`;
      const res = await renderKatex(tex, false);
      if (destroyed || seq !== renderSeq) {
        return;
      }
      if (res.ok) {
        preview.classList.remove('is-error');
        preview.innerHTML = res.html;
      } else {
        preview.classList.add('is-error');
        preview.textContent = tex;
        preview.title = res.error;
      }
    };

    const setEditing = (editing: boolean): void => {
      isEditing = editing;
      if (editing) {
        input.value = String(currentNode.attrs.value ?? '');
        preview.style.display = 'none';
        input.style.display = 'inline-block';
        input.focus();
        input.select();
      } else {
        input.style.display = 'none';
        preview.style.display = 'inline';
      }
    };

    const commitEdit = (): void => {
      const nextVal = input.value;
      updateMathNodeValue(view, getPos, 'math_inline', nextVal);
      setEditing(false);
      void renderTex(nextVal);
    };

    preview.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!isEditing) {
        setEditing(true);
      }
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitEdit();
        view.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        input.value = String(currentNode.attrs.value ?? '');
        setEditing(false);
        view.focus();
      }
    });

    input.addEventListener('blur', () => {
      if (isEditing) {
        commitEdit();
      }
    });

    void renderTex(String(initialNode.attrs.value ?? ''));

    return {
      dom,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        const nextVal = String(nextNode.attrs.value ?? '');
        const prevVal = String(currentNode.attrs.value ?? '');
        currentNode = nextNode;
        if (nextVal !== prevVal) {
          if (!isEditing) {
            input.value = nextVal;
          }
          void renderTex(nextVal);
        }
        return true;
      },
      stopEvent(event) {
        const target = event.target;
        return (
          isEditing ||
          target === input ||
          (target instanceof Node && input.contains(target))
        );
      },
      ignoreMutation() {
        return true;
      },
      destroy() {
        destroyed = true;
      },
    };
  },
);

export const mathInlineInputRule = $inputRule((ctx) => {
  return new InputRule(/\$([^$\n]+)\$$/, (state, match, start, end) => {
    const tex = match[1];
    if (!tex || !tex.trim() || isInCodeContext(state, start, end)) {
      return null;
    }
    if (start > 0 && state.doc.textBetween(start - 1, start) === '$') {
      return null;
    }
    return state.tr.replaceWith(
      start,
      end,
      mathInlineSchema.type(ctx).create({ value: tex }),
    );
  });
});

export const mathBlockSchema = $nodeSchema('math_block', () => ({
  group: 'block',
  atom: true,
  code: true,
  isolating: true,
  selectable: true,
  attrs: {
    value: {
      default: '',
      validate: 'string',
    },
  },
  parseDOM: [
    {
      tag: 'div[data-type="math_block"]',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) {
          return false;
        }
        return { value: dom.dataset.value ?? dom.textContent ?? '' };
      },
    },
  ],
  toDOM: (node) => {
    const value = String(node.attrs.value ?? '');
    return [
      'div',
      {
        class: 'elmark-math-block',
        'data-type': 'math_block',
        'data-value': value,
      },
      value,
    ];
  },
  parseMarkdown: {
    match: ({ type }) => type === 'math',
    runner: (state, node, type) => {
      state.addNode(type, { value: String((node as MdastNode).value ?? '') });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'math_block',
    runner: (state, node) => {
      state.addNode('math', undefined, String(node.attrs.value ?? ''));
    },
  },
}));

export const mathBlockViewPlugin = $view(
  mathBlockSchema.node,
  () => (initialNode, view, getPos): NodeView => {
    let currentNode = initialNode;
    let isEditing = false;
    let destroyed = false;
    let renderSeq = 0;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const dom = document.createElement('div');
    dom.className = 'elmark-math-block';
    dom.dataset.type = 'math_block';
    dom.contentEditable = 'false';
    dom.tabIndex = -1;

    const header = document.createElement('div');
    header.className = 'elmark-math-block-header';
    header.style.display = 'none';

    const label = document.createElement('span');
    label.textContent = 'LaTeX 公式块';

    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'elmark-math-block-done';
    doneBtn.textContent = '完成 (Esc)';

    header.appendChild(label);
    header.appendChild(doneBtn);

    const textarea = document.createElement('textarea');
    textarea.className = 'elmark-math-block-source';
    textarea.placeholder = '输入 LaTeX 公式...';
    textarea.value = String(initialNode.attrs.value ?? '');
    textarea.rows = Math.max(2, textarea.value.split('\n').length);
    textarea.style.display = 'none';

    const preview = document.createElement('div');
    preview.className = 'elmark-math-block-preview';

    const errorBanner = document.createElement('div');
    errorBanner.className = 'elmark-math-error';
    errorBanner.style.display = 'none';

    dom.appendChild(header);
    dom.appendChild(textarea);
    dom.appendChild(preview);
    dom.appendChild(errorBanner);

    const renderTex = async (tex: string): Promise<void> => {
      const seq = ++renderSeq;
      dom.dataset.value = tex;
      if (!tex.trim()) {
        errorBanner.style.display = 'none';
        preview.style.display = 'block';
        preview.innerHTML =
          '<span class="elmark-math-placeholder">点击输入 LaTeX 公式</span>';
        return;
      }

      const res = await renderKatex(tex, true);
      if (destroyed || seq !== renderSeq) {
        return;
      }
      if (res.ok) {
        errorBanner.style.display = 'none';
        errorBanner.textContent = '';
        preview.style.display = 'block';
        preview.innerHTML = res.html;
      } else {
        preview.style.display = 'none';
        preview.innerHTML = '';
        errorBanner.style.display = 'block';
        errorBanner.textContent = res.error;
      }
    };

    const scheduleRender = (tex: string): void => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void renderTex(tex);
      }, MATH_DEBOUNCE_MS);
    };

    const setEditing = (editing: boolean, focusTextarea = false): void => {
      isEditing = editing;
      dom.classList.toggle('is-editing', editing);
      header.style.display = editing ? 'flex' : 'none';
      textarea.style.display = editing ? 'block' : 'none';
      if (editing && focusTextarea) {
        textarea.focus();
      }
    };

    preview.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!isEditing) {
        setEditing(true, true);
      }
    });

    errorBanner.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!isEditing) {
        setEditing(true, true);
      }
    });

    doneBtn.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });
    doneBtn.addEventListener('click', () => {
      setEditing(false);
      view.focus();
    });

    textarea.addEventListener('input', () => {
      const nextTex = textarea.value;
      textarea.rows = Math.max(2, nextTex.split('\n').length);
      updateMathNodeValue(view, getPos, 'math_block', nextTex);
      scheduleRender(nextTex);
    });

    textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setEditing(false);
        view.focus();
      }
    });

    dom.addEventListener('focusout', (event) => {
      if (!isEditing) {
        return;
      }
      const related = event.relatedTarget as Node | null;
      if (related && dom.contains(related)) {
        return;
      }
      setEditing(false);
    });

    const initialTex = String(initialNode.attrs.value ?? '');
    void renderTex(initialTex);
    if (!initialTex.trim()) {
      setEditing(true, true);
    }

    return {
      dom,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        const nextTex = String(nextNode.attrs.value ?? '');
        const prevTex = String(currentNode.attrs.value ?? '');
        currentNode = nextNode;
        if (nextTex !== prevTex) {
          if (textarea.value !== nextTex) {
            textarea.value = nextTex;
            textarea.rows = Math.max(2, nextTex.split('\n').length);
          }
          scheduleRender(nextTex);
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
  },
);

export const mathBlockInputRule = $inputRule((ctx) => {
  return new InputRule(/^\$\$\s$/, (state, _match, start) => {
    const $from = state.doc.resolve(start);
    if (
      $from.parent.type.name !== 'paragraph' ||
      $from.depth < 1 ||
      start !== $from.start()
    ) {
      return null;
    }
    const blockStart = $from.before();
    const blockEnd = $from.after();
    return state.tr.replaceWith(
      blockStart,
      blockEnd,
      mathBlockSchema.type(ctx).create({ value: '' }),
    );
  });
});

// ============================================================================
// 5. Heading Custom ID (### Title {#my-id})
// ============================================================================

function extractHeadingCustomId(tree: MdastNode): void {
  if (!Array.isArray(tree.children)) {
    return;
  }
  for (const child of tree.children) {
    if (child.type === 'heading' && Array.isArray(child.children)) {
      const last = child.children[child.children.length - 1];
      if (last && last.type === 'text' && typeof last.value === 'string') {
        const match = HEADING_CUSTOM_ID_RE.exec(last.value);
        if (match) {
          const customId = match[1];
          last.value = last.value.slice(0, match.index);
          if (last.value.length === 0 && child.children.length > 1) {
            child.children.pop();
          }
          child.data = { ...(child.data ?? {}), customId };
        }
      }
      continue;
    }
    if (Array.isArray(child.children)) {
      extractHeadingCustomId(child);
    }
  }
}

export const remarkHeadingIdPlugin = createRemarkSyntaxPlugin(
  'remarkHeadingId',
  extractHeadingCustomId,
  {
    headingCustomId(node: MdastNode) {
      const id = String(node.value ?? '').trim();
      return id ? ` {#${id}}` : '';
    },
  },
);

export const headingCustomIdExtension = headingSchema.extendSchema(
  (prev) => (ctx) => {
    const base = prev(ctx);
    return {
      ...base,
      attrs: {
        ...base.attrs,
        customId: {
          default: '',
          validate: 'string',
        },
      },
      parseDOM: (base.parseDOM ?? []).map((rule) => {
        if (!('tag' in rule) || typeof rule.getAttrs !== 'function') {
          return rule;
        }
        const origGetAttrs = rule.getAttrs;
        return {
          ...rule,
          getAttrs: (node: HTMLElement) => {
            const baseAttrs = origGetAttrs(node);
            if (baseAttrs === false) {
              return false;
            }
            const customId =
              node instanceof HTMLElement ? (node.dataset.customId ?? '') : '';
            return {
              ...(typeof baseAttrs === 'object' && baseAttrs !== null
                ? baseAttrs
                : {}),
              customId,
            };
          },
        };
      }),
      toDOM: (node) => {
        const spec = base.toDOM?.(node) ?? [
          `h${node.attrs.level}`,
          { id: String(node.attrs.id ?? '') },
          0,
        ];
        const customId = String(node.attrs.customId ?? '').trim();
        if (
          customId &&
          Array.isArray(spec) &&
          typeof spec[1] === 'object' &&
          spec[1] !== null &&
          !Array.isArray(spec[1])
        ) {
          const attrs = {
            ...(spec[1] as Record<string, unknown>),
            id: customId,
            'data-custom-id': customId,
          };
          return [spec[0], attrs, ...spec.slice(2)];
        }
        return spec;
      },
      parseMarkdown: {
        match: base.parseMarkdown.match,
        runner: (state, node, type) => {
          const mdNode = node as unknown as MdastNode;
          const depth = Number(mdNode.depth ?? 1);
          const customId = String(mdNode.data?.customId ?? '');
          state.openNode(type, { level: depth, customId });
          state.next(node.children);
          state.closeNode();
        },
      },
      toMarkdown: {
        match: base.toMarkdown.match,
        runner: (state, node) => {
          state.openNode('heading', undefined, { depth: node.attrs.level });
          const hasTrailingHardbreak =
            node.childCount >= 1 && node.lastChild?.type.name === 'hardbreak';
          if (hasTrailingHardbreak) {
            const children: ProseNode[] = [];
            node.content.forEach((child, _offset, index) => {
              if (index < node.childCount - 1) {
                children.push(child);
              }
            });
            state.next(Fragment.fromArray(children));
          } else {
            state.next(node.content);
          }
          const customId = String(node.attrs.customId ?? '').trim();
          if (customId) {
            state.addNode('headingCustomId', undefined, customId);
          }
          state.closeNode();
        },
      },
    };
  },
);

// ============================================================================
// 6. Subscript (~text~) & Superscript (^text^)
// ============================================================================

function splitSubSupText(value: string): MdastNode[] | null {
  const parts: MdastNode[] = [];
  let cursor = 0;
  let changed = false;

  while (cursor < value.length) {
    const rest = value.slice(cursor);
    const subMatch = SUBSCRIPT_TOKEN_RE.exec(rest);
    const supMatch = SUPERSCRIPT_TOKEN_RE.exec(rest);

    let chosen: {
      kind: 'subscript' | 'superscript';
      match: RegExpExecArray;
    } | null = null;

    if (subMatch && supMatch) {
      chosen =
        subMatch.index <= supMatch.index
          ? { kind: 'subscript', match: subMatch }
          : { kind: 'superscript', match: supMatch };
    } else if (subMatch) {
      chosen = { kind: 'subscript', match: subMatch };
    } else if (supMatch) {
      chosen = { kind: 'superscript', match: supMatch };
    }

    if (!chosen) {
      break;
    }

    changed = true;
    const matchStart = cursor + chosen.match.index;
    const matchEnd = matchStart + chosen.match[0].length;
    if (matchStart > cursor) {
      parts.push({ type: 'text', value: value.slice(cursor, matchStart) });
    }
    parts.push({
      type: chosen.kind,
      children: [{ type: 'text', value: chosen.match[1] }],
    });
    cursor = matchEnd;
  }

  if (!changed) {
    return null;
  }
  if (cursor < value.length) {
    parts.push({ type: 'text', value: value.slice(cursor) });
  }
  return parts;
}

export const remarkSubSupPlugin = createRemarkSyntaxPlugin(
  'remarkSubSup',
  (tree) => transformTextNodes(tree, splitSubSupText),
  {
    subscript: makeInlineWrapperHandler('~', 'subscript'),
    superscript: makeInlineWrapperHandler('^', 'superscript'),
  },
);

export const subscriptSchema = $markSchema('subscript', () => ({
  parseDOM: [{ tag: 'sub' }],
  toDOM: () => ['sub', { class: 'elmark-sub' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'subscript',
    runner: (state, node, markType) => {
      state.openMark(markType);
      state.next(node.children);
      state.closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'subscript',
    runner: (state, mark) => {
      state.withMark(mark, 'subscript');
    },
  },
}));

export const superscriptSchema = $markSchema('superscript', () => ({
  parseDOM: [
    {
      tag: 'sup',
      getAttrs: (dom) => {
        if (
          dom instanceof HTMLElement &&
          dom.dataset.type === 'footnote_reference'
        ) {
          return false;
        }
        return null;
      },
    },
  ],
  toDOM: () => ['sup', { class: 'elmark-sup' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'superscript',
    runner: (state, node, markType) => {
      state.openMark(markType);
      state.next(node.children);
      state.closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'superscript',
    runner: (state, mark) => {
      state.withMark(mark, 'superscript');
    },
  },
}));

export const subscriptInputRule = $inputRule((ctx) =>
  createInlineMarkInputRule(
    /(?<!~)~(?![~\s])([^~\n]*?[^\s~]|[^\s~])~$/,
    (c) => subscriptSchema.type(c),
    ctx,
  ),
);

export const superscriptInputRule = $inputRule((ctx) =>
  createInlineMarkInputRule(
    /(?<![[\^])\^(?![\^\s])([^\^\n]*?[^\s^]|[^\s^])\^$/,
    (c) => superscriptSchema.type(c),
    ctx,
  ),
);

// ============================================================================
// 7. Highlight (==text==)
// ============================================================================

function splitHighlightText(value: string): MdastNode[] | null {
  const parts: MdastNode[] = [];
  let cursor = 0;
  let changed = false;

  while (cursor < value.length) {
    const rest = value.slice(cursor);
    const match = HIGHLIGHT_TOKEN_RE.exec(rest);
    if (!match) {
      break;
    }
    changed = true;
    const matchStart = cursor + match.index;
    const matchEnd = matchStart + match[0].length;
    if (matchStart > cursor) {
      parts.push({ type: 'text', value: value.slice(cursor, matchStart) });
    }
    parts.push({
      type: 'highlight',
      children: [{ type: 'text', value: match[1] }],
    });
    cursor = matchEnd;
  }

  if (!changed) {
    return null;
  }
  if (cursor < value.length) {
    parts.push({ type: 'text', value: value.slice(cursor) });
  }
  return parts;
}

export const remarkHighlightPlugin = createRemarkSyntaxPlugin(
  'remarkHighlight',
  (tree) => transformTextNodes(tree, splitHighlightText),
  {
    highlight: makeInlineWrapperHandler('==', 'highlight'),
  },
);

export const highlightSchema = $markSchema('highlight', () => ({
  parseDOM: [{ tag: 'mark' }],
  toDOM: () => ['mark', { class: 'elmark-highlight' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'highlight',
    runner: (state, node, markType) => {
      state.openMark(markType);
      state.next(node.children);
      state.closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'highlight',
    runner: (state, mark) => {
      state.withMark(mark, 'highlight');
    },
  },
}));

export const highlightInputRule = $inputRule((ctx) =>
  createInlineMarkInputRule(
    /==(?![=\s])([^=\n]*?[^\s=]|[^\s=])==$/,
    (c) => highlightSchema.type(c),
    ctx,
  ),
);

// ============================================================================
// Combined Inline Syntax Plugins Array
// ============================================================================

/**
 * All inline extended-syntax Milkdown plugins:
 * Emoji, Footnotes UX, KaTeX Math (inline & block), Heading Custom ID,
 * Subscript / Superscript, and Highlight.
 *
 * Pair with `configureInlineGfm(ctx)` in `Editor.make().config(...)`.
 */
export const inlineSyntaxPlugins: MilkdownPlugin[] = [
  // Heading custom ID
  remarkHeadingIdPlugin,
  headingCustomIdExtension,

  // Math (remark-math + schemas + NodeViews + inputRules)
  remarkMathPlugin,
  mathInlineSchema,
  mathInlineViewPlugin,
  mathInlineInputRule,
  mathBlockSchema,
  mathBlockViewPlugin,
  mathBlockInputRule,

  // Highlight (runs before sub/sup so ==H~2~O== composes cleanly)
  remarkHighlightPlugin,
  highlightSchema,
  highlightInputRule,

  // Subscript & Superscript (+ GFM tilde InputRule guard)
  remarkSubSupPlugin,
  subscriptSchema,
  superscriptSchema,
  fixGfmTildeInputRulePlugin,
  subscriptInputRule,
  superscriptInputRule,

  // Emoji
  remarkEmojiPlugin,
  emojiSchema,
  emojiInputRule,

  // Footnotes UX
  footnoteDefinitionViewPlugin,
  footnoteUxPlugin,
  footnoteRefInputRule,
].flat();
