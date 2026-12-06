import type { Ctx, MilkdownPlugin } from '@milkdown/kit/ctx';
import { paragraphSchema } from '@milkdown/kit/preset/commonmark';
import { InputRule } from '@milkdown/kit/prose/inputrules';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView, NodeView } from '@milkdown/kit/prose/view';
import type { RemarkPluginRaw } from '@milkdown/kit/transformer';
import { $ctx, $inputRule, $nodeSchema, $prose, $remark, $shortcut, $view } from '@milkdown/kit/utils';
import { resolveImageSrc } from '../localImageUrl';

// ---------------------------------------------------------------------------
// Shared Options Context & Types
// ---------------------------------------------------------------------------

export interface WikiLinkOptions {
  getDocumentDir: () => string | null;
  onOpenWikiLink?: (target: string, heading?: string) => void;
  registerRefresh?: (refresh: () => void) => () => void;
}

/**
 * Milkdown slice allowing host editors (e.g. `WysiwygEditor.tsx`) to wire
 * `documentDir`, `onOpenWikiLink`, and refresh callbacks for `wiki_link` views.
 */
export const wikiLinkOptionsCtx = $ctx<WikiLinkOptions, 'wikiLinkOptions'>(
  {
    getDocumentDir: () => null,
  },
  'wikiLinkOptions',
);

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  [key: string]: unknown;
}

interface ToMarkdownInfo {
  before: string;
  after: string;
  now: { line: number; column: number };
  lineShift: number;
}

interface ToMarkdownTracker {
  move: (value: string) => string;
  shift: (value: number) => void;
  current: () => ToMarkdownInfo;
}

interface ToMarkdownState {
  enter: (constructName: string) => () => void;
  containerFlow: (node: MdastNode, info: ToMarkdownInfo) => string;
  containerPhrasing: (node: MdastNode, info: ToMarkdownInfo) => string;
  createTracker: (info: ToMarkdownInfo) => ToMarkdownTracker;
  indentLines: (
    value: string,
    map: (line: string, index: number, blank: boolean) => string,
  ) => string;
}

type ToMarkdownHandler = (
  node: MdastNode,
  parent: MdastNode | undefined,
  state: ToMarkdownState,
  info: ToMarkdownInfo,
) => string;

interface UnifiedProcessorLike {
  data: () => Record<string, unknown>;
}

function registerToMarkdownHandlers(
  processor: UnifiedProcessorLike,
  handlers: Record<string, ToMarkdownHandler>,
): void {
  const data = processor.data();
  const list = (data.toMarkdownExtensions ??= []) as Array<{
    handlers?: Record<string, ToMarkdownHandler>;
  }>;
  list.push({ handlers });
}

function createRemarkPlugin(
  id: string,
  transform: (tree: MdastNode) => void,
  handlers: Record<string, ToMarkdownHandler>,
) {
  return $remark(id, () => {
    function plugin(this: UnifiedProcessorLike) {
      registerToMarkdownHandlers(this, handlers);
      return (tree: MdastNode) => {
        transform(tree);
      };
    }
    return plugin as unknown as RemarkPluginRaw<Record<string, never>>;
  });
}

// ---------------------------------------------------------------------------
// Shared MDAST Helpers
// ---------------------------------------------------------------------------

function extractPlainText(nodes: MdastNode[] | undefined): string {
  if (!nodes || nodes.length === 0) {
    return '';
  }
  let out = '';
  for (const child of nodes) {
    if (typeof child.value === 'string') {
      out += child.value;
    } else if (child.type === 'break') {
      out += ' ';
    } else if (Array.isArray(child.children)) {
      out += extractPlainText(child.children);
    }
  }
  return out;
}

function cloneNodeWithChildren(node: MdastNode, children: MdastNode[]): MdastNode {
  return {
    ...node,
    children,
  };
}

function isEmptyParagraph(node: MdastNode | undefined): boolean {
  if (!node || node.type !== 'paragraph') {
    return false;
  }
  if (!Array.isArray(node.children) || node.children.length === 0) {
    return true;
  }
  return node.children.every(
    (child) => child.type === 'text' && (!child.value || child.value.trim() === ''),
  );
}

/**
 * Splits a phrasing node list into logical lines separated by `\n` in `text` nodes
 * or explicit `break` nodes. Preserves inline marks cleanly within each line.
 */
function splitInlineNodesByLine(children: MdastNode[]): MdastNode[][] {
  const lines: MdastNode[][] = [[]];

  for (const child of children) {
    if (child.type === 'break') {
      lines.push([]);
      continue;
    }
    if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('\n')) {
      const parts = child.value.split('\n');
      for (let i = 0; i < parts.length; i += 1) {
        if (i > 0) {
          lines.push([]);
        }
        const segment = parts[i];
        if (segment.length > 0) {
          lines[lines.length - 1].push({
            ...child,
            value: segment,
          });
        }
      }
      continue;
    }
    lines[lines.length - 1].push(child);
  }

  return lines;
}

function joinInlineLines(lines: MdastNode[][]): MdastNode[] {
  const out: MdastNode[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      out.push({ type: 'text', value: '\n' });
    }
    out.push(...lines[i]);
  }
  return out;
}

function isSingleEmptyOrBrChildParagraph(node: MdastNode): boolean {
  if (!Array.isArray(node.children) || node.children.length === 0) {
    return true;
  }
  if (node.children.length !== 1) {
    return false;
  }
  const only = node.children[0];
  if (isEmptyParagraph(only)) {
    return true;
  }
  if (only.type === 'paragraph' && Array.isArray(only.children) && only.children.length === 1) {
    const inner = only.children[0];
    return (
      inner.type === 'html' &&
      typeof inner.value === 'string' &&
      /^<br\s*\/?\s*>$/i.test(inner.value.trim())
    );
  }
  return false;
}

// ---------------------------------------------------------------------------
// 1. Callouts / Alerts (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION] [title])
// ---------------------------------------------------------------------------

export type CalloutType = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const CALLOUT_LABELS: Record<CalloutType, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
};

const CALLOUT_ICONS: Record<CalloutType, string> = {
  note: 'ℹ',
  tip: '💡',
  important: '❗',
  warning: '⚠',
  caution: '🛑',
};

const CALLOUT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i;
const CALLOUT_INPUT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s$/i;

function normalizeCalloutType(raw: string | undefined): CalloutType {
  const lower = String(raw ?? 'note').trim().toLowerCase();
  if (
    lower === 'note' ||
    lower === 'tip' ||
    lower === 'important' ||
    lower === 'warning' ||
    lower === 'caution'
  ) {
    return lower;
  }
  return 'note';
}

function tryConvertBlockquoteToCallout(node: MdastNode): MdastNode {
  if (node.type !== 'blockquote' || !Array.isArray(node.children) || node.children.length === 0) {
    return node;
  }

  const first = node.children[0];
  if (!first || first.type !== 'paragraph' || !Array.isArray(first.children) || first.children.length === 0) {
    return node;
  }

  const lines = splitInlineNodesByLine(first.children);
  const firstLineText = extractPlainText(lines[0]).trim();
  const match = CALLOUT_HEADER_RE.exec(firstLineText);
  if (!match) {
    return node;
  }

  const calloutType = normalizeCalloutType(match[1]);
  const title = (match[2] ?? '').trim();

  const remainingBlocks: MdastNode[] = [];
  if (lines.length > 1) {
    const restInline = joinInlineLines(lines.slice(1));
    const restParagraph: MdastNode = {
      type: 'paragraph',
      children: restInline,
    };
    if (!isEmptyParagraph(restParagraph)) {
      remainingBlocks.push(restParagraph);
    }
  }
  remainingBlocks.push(...node.children.slice(1));

  if (remainingBlocks.length === 0) {
    remainingBlocks.push({ type: 'paragraph', children: [] });
  }

  return {
    type: 'callout',
    calloutType,
    title,
    children: remainingBlocks,
  };
}

function transformCalloutsInTree(node: MdastNode): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  node.children = node.children.map((child) => {
    transformCalloutsInTree(child);
    return tryConvertBlockquoteToCallout(child);
  });
}

export const remarkCalloutPlugin = createRemarkPlugin(
  'remarkCallout',
  transformCalloutsInTree,
  {
    callout(node, _parent, state, info) {
      const kind = normalizeCalloutType(String(node.calloutType ?? 'note')).toUpperCase();
      const title = String(node.title ?? '').trim();
      const header = title ? `[!${kind}] ${title}` : `[!${kind}]`;

      if (isSingleEmptyOrBrChildParagraph(node)) {
        return `> ${header}`;
      }

      const exit = state.enter('blockquote');
      const tracker = state.createTracker(info);
      tracker.move('> ');
      tracker.shift(2);
      const body = state.containerFlow(node, tracker.current());
      exit();
      const prefixedBody = state.indentLines(
        body,
        (line, _index, blank) => '>' + (blank ? '' : ' ') + line,
      );
      return `> ${header}\n${prefixedBody}`;
    },
  },
);

export const calloutSchema = $nodeSchema('callout', () => ({
  content: 'block+',
  group: 'block',
  defining: true,
  attrs: {
    calloutType: {
      default: 'note',
      validate: 'string',
    },
    title: {
      default: '',
      validate: 'string',
    },
  },
  parseDOM: [
    {
      tag: 'div[data-type="callout"]',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) {
          return false;
        }
        return {
          calloutType: normalizeCalloutType(dom.dataset.calloutType),
          title: dom.dataset.title ?? '',
        };
      },
    },
  ],
  toDOM: (node) => [
    'div',
    {
      class: 'elmark-callout',
      'data-type': 'callout',
      'data-callout-type': normalizeCalloutType(String(node.attrs.calloutType ?? 'note')),
      'data-title': String(node.attrs.title ?? ''),
    },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'callout',
    runner: (state, node, type) => {
      state.openNode(type, {
        calloutType: normalizeCalloutType(String(node.calloutType ?? 'note')),
        title: String(node.title ?? ''),
      });
      state.next(node.children);
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'callout',
    runner: (state, node) => {
      state.openNode('callout', undefined, {
        calloutType: normalizeCalloutType(String(node.attrs.calloutType ?? 'note')),
        title: String(node.attrs.title ?? ''),
      });
      state.next(node.content);
      state.closeNode();
    },
  },
}));

export const calloutViewPlugin = $view(
  calloutSchema.node,
  () => (initialNode, view, getPos): NodeView => {
    let currentNode = initialNode;
    let isEditingTitle = false;

    const dom = document.createElement('div');
    dom.className = 'elmark-callout';
    dom.dataset.type = 'callout';

    const header = document.createElement('div');
    header.className = 'elmark-callout-header';
    header.contentEditable = 'false';

    const icon = document.createElement('span');
    icon.className = 'elmark-callout-icon';
    icon.setAttribute('aria-hidden', 'true');

    const titleSpan = document.createElement('span');
    titleSpan.className = 'elmark-callout-title';
    titleSpan.title = '点击编辑标题';

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'elmark-callout-title-input';
    titleInput.placeholder = '自定义标题（可选）';
    titleInput.style.display = 'none';

    const typeSelect = document.createElement('select');
    typeSelect.className = 'elmark-callout-type-select';
    typeSelect.setAttribute('aria-label', 'Callout 类型');
    for (const kind of ['note', 'tip', 'important', 'warning', 'caution'] as CalloutType[]) {
      const opt = document.createElement('option');
      opt.value = kind;
      opt.textContent = CALLOUT_LABELS[kind];
      typeSelect.appendChild(opt);
    }

    const body = document.createElement('div');
    body.className = 'elmark-callout-body';

    header.appendChild(icon);
    header.appendChild(titleSpan);
    header.appendChild(titleInput);
    header.appendChild(typeSelect);
    dom.appendChild(header);
    dom.appendChild(body);

    const syncAttrs = (node: ProseNode): void => {
      const kind = normalizeCalloutType(String(node.attrs.calloutType ?? 'note'));
      const title = String(node.attrs.title ?? '');
      dom.dataset.calloutType = kind;
      dom.dataset.title = title;
      icon.textContent = CALLOUT_ICONS[kind];
      titleSpan.textContent = title || CALLOUT_LABELS[kind];
      if (!isEditingTitle) {
        titleInput.value = title;
      }
      if (typeSelect.value !== kind) {
        typeSelect.value = kind;
      }
    };

    const commitTitle = (nextTitle: string): void => {
      isEditingTitle = false;
      titleInput.style.display = 'none';
      titleSpan.style.display = '';
      const pos = getPos();
      if (typeof pos !== 'number') {
        return;
      }
      const latest = view.state.doc.nodeAt(pos);
      if (!latest || latest.type.name !== 'callout') {
        return;
      }
      const trimmed = nextTitle.trim();
      if (String(latest.attrs.title ?? '') === trimmed) {
        return;
      }
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...latest.attrs,
          title: trimmed,
        }),
      );
    };

    titleSpan.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      isEditingTitle = true;
      titleInput.value = String(currentNode.attrs.title ?? '');
      titleSpan.style.display = 'none';
      titleInput.style.display = '';
      titleInput.focus();
      titleInput.select();
    });

    titleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitTitle(titleInput.value);
        view.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        isEditingTitle = false;
        titleInput.value = String(currentNode.attrs.title ?? '');
        titleInput.style.display = 'none';
        titleSpan.style.display = '';
        view.focus();
      }
    });

    titleInput.addEventListener('blur', () => {
      if (isEditingTitle) {
        commitTitle(titleInput.value);
      }
    });

    typeSelect.addEventListener('change', (event) => {
      event.stopPropagation();
      const pos = getPos();
      if (typeof pos !== 'number') {
        return;
      }
      const latest = view.state.doc.nodeAt(pos);
      if (!latest || latest.type.name !== 'callout') {
        return;
      }
      const nextKind = normalizeCalloutType(typeSelect.value);
      if (latest.attrs.calloutType === nextKind) {
        return;
      }
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...latest.attrs,
          calloutType: nextKind,
        }),
      );
      view.focus();
    });

    syncAttrs(initialNode);

    return {
      dom,
      contentDOM: body,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        currentNode = nextNode;
        syncAttrs(nextNode);
        return true;
      },
      stopEvent(event) {
        const target = event.target;
        return target instanceof Node && header.contains(target);
      },
      ignoreMutation(record) {
        return (
          record.target === header ||
          header.contains(record.target) ||
          (record.type === 'attributes' && record.target === dom)
        );
      },
    };
  },
);

export const calloutInputRule = $inputRule((ctx) => {
  return new InputRule(CALLOUT_INPUT_RE, (state, match, start, end) => {
    const $from = state.doc.resolve(start);
    if ($from.parent.type.name !== 'paragraph' || start !== $from.start()) {
      return null;
    }

    // Must be inside the first paragraph of a blockquote.
    const blockquoteDepth = $from.depth - 1;
    if (blockquoteDepth < 0) {
      return null;
    }
    const parentBlock = $from.node(blockquoteDepth);
    if (parentBlock.type.name !== 'blockquote' || $from.index(blockquoteDepth) !== 0) {
      return null;
    }

    const blockquotePos = $from.before(blockquoteDepth);
    const kind = normalizeCalloutType(match[1]);
    const tr = state.tr
      .delete(start, end)
      .setNodeMarkup(blockquotePos, calloutSchema.type(ctx), {
        calloutType: kind,
        title: '',
      });
    return tr;
  });
});

// ---------------------------------------------------------------------------
// 2. Custom Containers (::: kind [title] ... :::)
// ---------------------------------------------------------------------------

const CONTAINER_OPEN_RE = /^:::[ \t]*([a-zA-Z0-9_-]+)(?:[ \t]+(.*))?$/;
const CONTAINER_CLOSE_RE = /^[ \t]*:::[ \t]*$/;
const CONTAINER_INPUT_RE = /^:::[ \t]*([a-zA-Z0-9_-]+)\s$/;

const CONTAINER_LABELS: Record<string, string> = {
  info: 'Info',
  tip: 'Tip',
  warning: 'Warning',
  danger: 'Danger',
  details: 'Details',
};

function defaultContainerTitle(kind: string): string {
  const lower = kind.toLowerCase();
  if (CONTAINER_LABELS[lower]) {
    return CONTAINER_LABELS[lower];
  }
  return lower ? lower.charAt(0).toUpperCase() + lower.slice(1) : 'Container';
}

interface ContainerOpenMatch {
  kind: string;
  title: string;
  restParagraph: MdastNode | null;
}

function matchContainerOpen(node: MdastNode): ContainerOpenMatch | null {
  if (node.type !== 'paragraph' || !Array.isArray(node.children) || node.children.length === 0) {
    return null;
  }
  const lines = splitInlineNodesByLine(node.children);
  const firstLine = extractPlainText(lines[0]).trim();
  const match = CONTAINER_OPEN_RE.exec(firstLine);
  if (!match) {
    return null;
  }

  const kind = match[1].toLowerCase();
  const title = (match[2] ?? '').trim();
  let restParagraph: MdastNode | null = null;
  if (lines.length > 1) {
    const restInline = joinInlineLines(lines.slice(1));
    const candidate: MdastNode = { type: 'paragraph', children: restInline };
    if (!isEmptyParagraph(candidate)) {
      restParagraph = candidate;
    }
  }

  return { kind, title, restParagraph };
}

interface ContainerCloseMatch {
  closed: boolean;
  remainingParagraph: MdastNode | null;
}

function matchContainerClose(node: MdastNode): ContainerCloseMatch {
  if (node.type !== 'paragraph' || !Array.isArray(node.children) || node.children.length === 0) {
    return { closed: false, remainingParagraph: null };
  }
  const lines = splitInlineNodesByLine(node.children);
  const lastLine = extractPlainText(lines[lines.length - 1]).trim();
  if (!CONTAINER_CLOSE_RE.test(lastLine)) {
    return { closed: false, remainingParagraph: null };
  }

  if (lines.length === 1) {
    return { closed: true, remainingParagraph: null };
  }

  const remainingInline = joinInlineLines(lines.slice(0, -1));
  const candidate: MdastNode = { type: 'paragraph', children: remainingInline };
  return {
    closed: true,
    remainingParagraph: isEmptyParagraph(candidate) ? null : candidate,
  };
}

function matchContainerCloseInList(node: MdastNode): {
  closed: boolean;
  trimmedList: MdastNode | null;
} {
  if (node.type !== 'list' || !Array.isArray(node.children) || node.children.length === 0) {
    return { closed: false, trimmedList: null };
  }
  const lastItemIndex = node.children.length - 1;
  const lastItem = node.children[lastItemIndex];
  if (!lastItem || lastItem.type !== 'listItem' || !Array.isArray(lastItem.children) || lastItem.children.length === 0) {
    return { closed: false, trimmedList: null };
  }
  const lastBlockIndex = lastItem.children.length - 1;
  const lastBlock = lastItem.children[lastBlockIndex];
  const closeCheck = matchContainerClose(lastBlock);
  if (!closeCheck.closed) {
    return { closed: false, trimmedList: null };
  }
  const nextItemBlocks = lastItem.children.slice(0, -1);
  if (closeCheck.remainingParagraph) {
    nextItemBlocks.push(closeCheck.remainingParagraph);
  }
  const nextItems = node.children.slice(0, -1);
  if (nextItemBlocks.length > 0) {
    nextItems.push(cloneNodeWithChildren(lastItem, nextItemBlocks));
  }
  return {
    closed: true,
    trimmedList: nextItems.length > 0 ? cloneNodeWithChildren(node, nextItems) : null,
  };
}

function transformContainersInChildren(children: MdastNode[]): MdastNode[] {
  const out: MdastNode[] = [];
  let i = 0;

  while (i < children.length) {
    const current = children[i];
    const open = matchContainerOpen(current);

    if (!open) {
      if (Array.isArray(current.children) && current.type !== 'code') {
        out.push(cloneNodeWithChildren(current, transformContainersInChildren(current.children)));
      } else {
        out.push(current);
      }
      i += 1;
      continue;
    }

    // Tight container closed inside the same paragraph as its opening fence.
    if (open.restParagraph) {
      const sameParaClose = matchContainerClose(open.restParagraph);
      if (sameParaClose.closed) {
        const innerBlocks = sameParaClose.remainingParagraph
          ? [sameParaClose.remainingParagraph]
          : [{ type: 'paragraph', children: [] }];
        out.push({
          type: 'customContainer',
          kind: open.kind,
          title: open.title,
          children: transformContainersInChildren(innerBlocks),
        });
        i += 1;
        continue;
      }
    }

    // Loose / multi-block container spanning sibling nodes.
    let depth = 1;
    let closeIndex = -1;
    let closingReplacement: MdastNode | null = null;

    for (let j = i + 1; j < children.length; j += 1) {
      const candidate = children[j];
      if (candidate.type === 'paragraph') {
        const nestedOpen = matchContainerOpen(candidate);
        if (nestedOpen) {
          const nestedSameClose = nestedOpen.restParagraph
            ? matchContainerClose(nestedOpen.restParagraph)
            : { closed: false, remainingParagraph: null };
          if (!nestedSameClose.closed) {
            depth += 1;
          }
          continue;
        }
        const closeCheck = matchContainerClose(candidate);
        if (closeCheck.closed) {
          depth -= 1;
          if (depth === 0) {
            closeIndex = j;
            closingReplacement = closeCheck.remainingParagraph;
            break;
          }
        }
      } else if (candidate.type === 'list' && depth === 1) {
        const listClose = matchContainerCloseInList(candidate);
        if (listClose.closed) {
          closeIndex = j;
          closingReplacement = listClose.trimmedList;
          break;
        }
      }
    }

    if (closeIndex === -1) {
      // Unclosed fence: keep original paragraph untouched.
      out.push(current);
      i += 1;
      continue;
    }

    const innerNodes: MdastNode[] = [];
    if (open.restParagraph) {
      innerNodes.push(open.restParagraph);
    }
    innerNodes.push(...children.slice(i + 1, closeIndex));
    if (closingReplacement) {
      innerNodes.push(closingReplacement);
    }

    const transformedInner =
      innerNodes.length > 0
        ? transformContainersInChildren(innerNodes)
        : [{ type: 'paragraph', children: [] }];

    out.push({
      type: 'customContainer',
      kind: open.kind,
      title: open.title,
      children: transformedInner,
    });
    i = closeIndex + 1;
  }

  return out;
}

function transformContainersInTree(node: MdastNode): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  node.children = transformContainersInChildren(node.children);
}

export const remarkContainerPlugin = createRemarkPlugin(
  'remarkContainer',
  transformContainersInTree,
  {
    customContainer(node, _parent, state, info) {
      const kind = String(node.kind ?? 'info').trim() || 'info';
      const title = String(node.title ?? '').trim();
      const header = title ? `::: ${kind} ${title}` : `::: ${kind}`;

      if (isSingleEmptyOrBrChildParagraph(node)) {
        return `${header}\n:::`;
      }

      const exit = state.enter('customContainer');
      const body = state.containerFlow(node, info);
      exit();
      return `${header}\n${body}\n:::`;
    },
  },
);

export const customContainerSchema = $nodeSchema('custom_container', () => ({
  content: 'block+',
  group: 'block',
  defining: true,
  attrs: {
    kind: {
      default: 'info',
      validate: 'string',
    },
    title: {
      default: '',
      validate: 'string',
    },
    open: {
      default: true,
      validate: 'boolean',
    },
  },
  parseDOM: [
    {
      tag: 'div[data-type="custom_container"]',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) {
          return false;
        }
        return {
          kind: dom.dataset.containerKind || 'info',
          title: dom.dataset.title ?? '',
          open: dom.dataset.open !== 'false',
        };
      },
    },
  ],
  toDOM: (node) => [
    'div',
    {
      class: 'elmark-container',
      'data-type': 'custom_container',
      'data-container-kind': String(node.attrs.kind || 'info'),
      'data-title': String(node.attrs.title ?? ''),
      'data-open': String(node.attrs.open !== false),
    },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'customContainer',
    runner: (state, node, type) => {
      const kind = String(node.kind || 'info').toLowerCase();
      state.openNode(type, {
        kind,
        title: String(node.title ?? ''),
        open: kind === 'details' ? false : true,
      });
      state.next(node.children);
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'custom_container',
    runner: (state, node) => {
      state.openNode('customContainer', undefined, {
        kind: String(node.attrs.kind || 'info'),
        title: String(node.attrs.title ?? ''),
      });
      state.next(node.content);
      state.closeNode();
    },
  },
}));

export const customContainerViewPlugin = $view(
  customContainerSchema.node,
  () => (initialNode, view, getPos): NodeView => {
    let currentNode = initialNode;
    let isDetailsOpen =
      String(initialNode.attrs.kind ?? '').toLowerCase() === 'details'
        ? Boolean(initialNode.attrs.open)
        : true;
    let isEditingTitle = false;

    const dom = document.createElement('div');
    dom.className = 'elmark-container';
    dom.dataset.type = 'custom_container';

    const header = document.createElement('div');
    header.className = 'elmark-container-header';
    header.contentEditable = 'false';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'elmark-container-toggle';
    toggleBtn.setAttribute('aria-label', '展开或折叠详情');

    const titleSpan = document.createElement('span');
    titleSpan.className = 'elmark-container-title';

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'elmark-container-title-input';
    titleInput.placeholder = '容器标题';
    titleInput.style.display = 'none';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'elmark-container-edit-btn';
    editBtn.textContent = '✎';
    editBtn.title = '编辑标题';

    const body = document.createElement('div');
    body.className = 'elmark-container-body';

    header.appendChild(toggleBtn);
    header.appendChild(titleSpan);
    header.appendChild(titleInput);
    header.appendChild(editBtn);
    dom.appendChild(header);
    dom.appendChild(body);

    const syncDom = (node: ProseNode): void => {
      const kind = String(node.attrs.kind || 'info').toLowerCase();
      const title = String(node.attrs.title ?? '');
      const isDetails = kind === 'details';

      dom.dataset.containerKind = kind;
      dom.dataset.title = title;
      dom.dataset.open = isDetails ? String(isDetailsOpen) : 'true';
      dom.classList.toggle('is-collapsed', isDetails && !isDetailsOpen);

      toggleBtn.style.display = isDetails ? '' : 'none';
      toggleBtn.textContent = isDetailsOpen ? '▼' : '▶';
      toggleBtn.setAttribute('aria-expanded', String(isDetailsOpen));

      titleSpan.textContent = title || defaultContainerTitle(kind);
      if (!isEditingTitle) {
        titleInput.value = title;
      }
      body.style.display = isDetails && !isDetailsOpen ? 'none' : '';
    };

    const toggleDetails = (): void => {
      if (String(currentNode.attrs.kind ?? '').toLowerCase() !== 'details') {
        return;
      }
      isDetailsOpen = !isDetailsOpen;
      syncDom(currentNode);
    };

    const startEditTitle = (): void => {
      isEditingTitle = true;
      titleInput.value = String(currentNode.attrs.title ?? '');
      titleSpan.style.display = 'none';
      titleInput.style.display = '';
      titleInput.focus();
      titleInput.select();
    };

    const commitTitle = (nextTitle: string): void => {
      isEditingTitle = false;
      titleInput.style.display = 'none';
      titleSpan.style.display = '';
      const pos = getPos();
      if (typeof pos !== 'number') {
        return;
      }
      const latest = view.state.doc.nodeAt(pos);
      if (!latest || latest.type.name !== 'custom_container') {
        return;
      }
      const trimmed = nextTitle.trim();
      if (String(latest.attrs.title ?? '') === trimmed) {
        return;
      }
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...latest.attrs,
          title: trimmed,
        }),
      );
    };

    toggleBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleDetails();
    });

    header.addEventListener('click', (event) => {
      if (event.target === editBtn || event.target === titleInput || event.target === toggleBtn) {
        return;
      }
      if (String(currentNode.attrs.kind ?? '').toLowerCase() === 'details') {
        event.preventDefault();
        event.stopPropagation();
        toggleDetails();
      }
    });

    editBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      startEditTitle();
    });

    titleSpan.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      startEditTitle();
    });

    titleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitTitle(titleInput.value);
        view.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        isEditingTitle = false;
        titleInput.value = String(currentNode.attrs.title ?? '');
        titleInput.style.display = 'none';
        titleSpan.style.display = '';
        view.focus();
      }
    });

    titleInput.addEventListener('blur', () => {
      if (isEditingTitle) {
        commitTitle(titleInput.value);
      }
    });

    syncDom(initialNode);

    return {
      dom,
      contentDOM: body,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        const prevKind = String(currentNode.attrs.kind ?? '').toLowerCase();
        const nextKind = String(nextNode.attrs.kind ?? '').toLowerCase();
        if (prevKind !== nextKind) {
          isDetailsOpen = nextKind === 'details' ? Boolean(nextNode.attrs.open) : true;
        }
        currentNode = nextNode;
        syncDom(nextNode);
        return true;
      },
      stopEvent(event) {
        const target = event.target;
        return target instanceof Node && header.contains(target);
      },
      ignoreMutation(record) {
        return (
          record.target === header ||
          header.contains(record.target) ||
          (record.type === 'attributes' && (record.target === dom || record.target === body))
        );
      },
    };
  },
);

export const customContainerInputRule = $inputRule((ctx) => {
  return new InputRule(CONTAINER_INPUT_RE, (state, match, start) => {
    const $from = state.doc.resolve(start);
    if ($from.parent.type.name !== 'paragraph' || start !== $from.start()) {
      return null;
    }
    if ($from.parent.textContent.length !== match[0].length - 1) {
      return null;
    }

    const kind = match[1].toLowerCase();
    const paraStart = $from.before($from.depth);
    const paraEnd = $from.after($from.depth);
    const containerNode = customContainerSchema.type(ctx).create(
      { kind, title: '', open: true },
      paragraphSchema.type(ctx).create(),
    );
    const tr = state.tr.replaceWith(paraStart, paraEnd, containerNode);
    tr.setSelection(TextSelection.create(tr.doc, paraStart + 2));
    return tr;
  });
});

// ---------------------------------------------------------------------------
// 3. Definition Lists (Term\n: Def tight & loose)
// ---------------------------------------------------------------------------

const DEF_PREFIX_RE = /^:[ \t]+/;

function stripDefinitionPrefix(lineNodes: MdastNode[]): MdastNode[] | null {
  if (lineNodes.length === 0) {
    return null;
  }
  const first = lineNodes[0];
  if (first.type !== 'text' || typeof first.value !== 'string') {
    return null;
  }
  const match = DEF_PREFIX_RE.exec(first.value);
  if (!match) {
    return null;
  }
  const trimmedFirst = first.value.slice(match[0].length);
  const rest = lineNodes.slice(1);
  if (trimmedFirst.length > 0) {
    return [{ ...first, value: trimmedFirst }, ...rest];
  }
  return rest;
}

function lineStartsWithDefinitionPrefix(lineNodes: MdastNode[]): boolean {
  const first = lineNodes[0];
  return (
    Boolean(first) &&
    first.type === 'text' &&
    typeof first.value === 'string' &&
    DEF_PREFIX_RE.test(first.value)
  );
}

function parseTightDefinitionParagraph(node: MdastNode): MdastNode[] | null {
  if (node.type !== 'paragraph' || !Array.isArray(node.children) || node.children.length === 0) {
    return null;
  }
  const lines = splitInlineNodesByLine(node.children);
  if (lines.length < 2) {
    return null;
  }

  const hasAnyDefLine = lines.slice(1).some((line) => lineStartsWithDefinitionPrefix(line));
  if (!hasAnyDefLine || lineStartsWithDefinitionPrefix(lines[0])) {
    return null;
  }

  const items: MdastNode[] = [];
  let i = 0;

  while (i < lines.length) {
    if (!lineStartsWithDefinitionPrefix(lines[i])) {
      // Check if next line is a definition line; if so, lines[i] is a term.
      if (i + 1 < lines.length && lineStartsWithDefinitionPrefix(lines[i + 1])) {
        items.push({
          type: 'definitionTerm',
          children: lines[i],
        });
        i += 1;
        continue;
      }
      // If we haven't created any definition item yet, it's a normal paragraph.
      if (items.length === 0) {
        return null;
      }
      // Continuation line of previous definitionDescription.
      const prev = items[items.length - 1];
      if (prev && prev.type === 'definitionDescription') {
        prev.children = [...(prev.children ?? []), { type: 'text', value: ' ' }, ...lines[i]];
        i += 1;
        continue;
      }
      return null;
    }

    const stripped = stripDefinitionPrefix(lines[i]);
    if (!stripped) {
      return null;
    }
    items.push({
      type: 'definitionDescription',
      children: stripped,
    });
    i += 1;
  }

  return items.length >= 2 ? items : null;
}

function parseLooseDefinitionParagraph(node: MdastNode): MdastNode[] | null {
  if (node.type !== 'paragraph' || !Array.isArray(node.children) || node.children.length === 0) {
    return null;
  }
  const lines = splitInlineNodesByLine(node.children);
  if (!lineStartsWithDefinitionPrefix(lines[0])) {
    return null;
  }

  const descs: MdastNode[] = [];
  for (const line of lines) {
    const stripped = stripDefinitionPrefix(line);
    if (stripped) {
      descs.push({
        type: 'definitionDescription',
        children: stripped,
      });
    } else if (descs.length > 0) {
      const prev = descs[descs.length - 1];
      prev.children = [...(prev.children ?? []), { type: 'text', value: ' ' }, ...line];
    }
  }
  return descs.length > 0 ? descs : null;
}

function isPlainTermParagraph(node: MdastNode): boolean {
  if (node.type !== 'paragraph' || !Array.isArray(node.children) || node.children.length === 0) {
    return false;
  }
  if (isEmptyParagraph(node)) {
    return false;
  }
  const lines = splitInlineNodesByLine(node.children);
  return lines.length === 1 && !lineStartsWithDefinitionPrefix(lines[0]);
}

function transformDefListsInChildren(children: MdastNode[]): MdastNode[] {
  const out: MdastNode[] = [];
  let i = 0;

  const appendToDefinitionList = (items: MdastNode[]) => {
    const prev = out[out.length - 1];
    if (prev && prev.type === 'definitionList' && Array.isArray(prev.children)) {
      prev.children.push(...items);
    } else {
      out.push({
        type: 'definitionList',
        children: items,
      });
    }
  };

  while (i < children.length) {
    const current = children[i];

    // First recurse into nested container blocks (e.g. callout, customContainer, blockquote, listItem)
    if (Array.isArray(current.children) && current.type !== 'paragraph' && current.type !== 'code') {
      out.push(cloneNodeWithChildren(current, transformDefListsInChildren(current.children)));
      i += 1;
      continue;
    }

    // Tight: Term\n: Def
    const tightItems = parseTightDefinitionParagraph(current);
    if (tightItems) {
      const listItems: MdastNode[] = [...tightItems];
      let j = i + 1;
      while (j < children.length) {
        const extraLoose = parseLooseDefinitionParagraph(children[j]);
        if (extraLoose) {
          listItems.push(...extraLoose);
          j += 1;
        } else {
          break;
        }
      }
      appendToDefinitionList(listItems);
      i = j;
      continue;
    }

    // Loose: Term\n\n: Def1\n\n: Def2
    if (isPlainTermParagraph(current) && i + 1 < children.length) {
      const nextLoose = parseLooseDefinitionParagraph(children[i + 1]);
      if (nextLoose) {
        const listItems: MdastNode[] = [
          { type: 'definitionTerm', children: [...(current.children ?? [])] },
          ...nextLoose,
        ];
        let j = i + 2;
        while (j < children.length) {
          const extraLoose = parseLooseDefinitionParagraph(children[j]);
          if (extraLoose) {
            listItems.push(...extraLoose);
            j += 1;
          } else {
            break;
          }
        }
        appendToDefinitionList(listItems);
        i = j;
        continue;
      }
    }

    out.push(current);
    i += 1;
  }

  return out;
}

function transformDefListsInTree(node: MdastNode): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  node.children = transformDefListsInChildren(node.children);
}

export const remarkDefListPlugin = createRemarkPlugin(
  'remarkDefList',
  transformDefListsInTree,
  {
    definitionList(node, _parent, state, info) {
      const children = node.children ?? [];
      if (children.length === 0) {
        return '';
      }
      const exit = state.enter('definitionList');
      const parts: string[] = [];

      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        const prev = i > 0 ? children[i - 1] : null;
        let line = '';
        if (child.type === 'definitionTerm') {
          const subexit = state.enter('phrasing');
          line = state.containerPhrasing(child, info);
          subexit();
        } else if (child.type === 'definitionDescription') {
          const subexit = state.enter('phrasing');
          const content = state.containerPhrasing(child, info);
          subexit();
          line = content ? `: ${content}` : ': ';
        }

        if (i === 0) {
          parts.push(line);
        } else if (prev?.type === 'definitionDescription' && child.type === 'definitionTerm') {
          parts.push(`\n\n${line}`);
        } else {
          parts.push(`\n${line}`);
        }
      }

      exit();
      return parts.join('');
    },
    definitionTerm(node, _parent, state, info) {
      const subexit = state.enter('phrasing');
      const value = state.containerPhrasing(node, info);
      subexit();
      return value;
    },
    definitionDescription(node, _parent, state, info) {
      const subexit = state.enter('phrasing');
      const value = state.containerPhrasing(node, info);
      subexit();
      return value ? `: ${value}` : ': ';
    },
  },
);

export const defListSchema = $nodeSchema('def_list', () => ({
  content: '(def_term | def_desc)+',
  group: 'block',
  defining: true,
  parseDOM: [
    {
      tag: 'dl:not([data-type="footnote_definition"])',
    },
  ],
  toDOM: () => ['dl', { class: 'elmark-def-list' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'definitionList',
    runner: (state, node, type) => {
      state.openNode(type).next(node.children).closeNode();
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'def_list',
    runner: (state, node) => {
      state.openNode('definitionList');
      state.next(node.content);
      state.closeNode();
    },
  },
}));

export const defTermSchema = $nodeSchema('def_term', () => ({
  content: 'inline*',
  defining: true,
  parseDOM: [{ tag: 'dt' }],
  toDOM: () => ['dt', { class: 'elmark-def-term' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'definitionTerm',
    runner: (state, node, type) => {
      state.openNode(type).next(node.children).closeNode();
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'def_term',
    runner: (state, node) => {
      state.openNode('definitionTerm');
      state.next(node.content);
      state.closeNode();
    },
  },
}));

export const defDescSchema = $nodeSchema('def_desc', () => ({
  content: 'inline*',
  defining: true,
  parseDOM: [{ tag: 'dd' }],
  toDOM: () => ['dd', { class: 'elmark-def-desc' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'definitionDescription',
    runner: (state, node, type) => {
      state.openNode(type).next(node.children).closeNode();
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'def_desc',
    runner: (state, node) => {
      state.openNode('definitionDescription');
      state.next(node.content);
      state.closeNode();
    },
  },
}));

export const defListKeymap = $shortcut((ctx) => ({
  Enter: (state, dispatch) => {
    const { selection } = state;
    if (!selection.empty) {
      return false;
    }
    const { $from } = selection;
    const parent = $from.parent;

    if (parent.type.name === 'def_term') {
      const insertPos = $from.after();
      const desc = defDescSchema.type(ctx).create();
      const tr = state.tr.insert(insertPos, desc);
      tr.setSelection(TextSelection.create(tr.doc, insertPos + 1));
      dispatch?.(tr.scrollIntoView());
      return true;
    }

    if (parent.type.name === 'def_desc' && parent.content.size === 0) {
      const listDepth = $from.depth - 1;
      const listNode = $from.node(listDepth);
      if (listNode.type.name === 'def_list') {
        const listAfter = $from.after(listDepth);
        const itemFrom = $from.before();
        const itemTo = $from.after();
        const tr = state.tr;
        if (listNode.childCount > 1) {
          tr.delete(itemFrom, itemTo);
          const mappedAfter = tr.mapping.map(listAfter);
          const para = paragraphSchema.type(ctx).create();
          tr.insert(mappedAfter, para);
          tr.setSelection(TextSelection.create(tr.doc, mappedAfter + 1));
        } else {
          const para = paragraphSchema.type(ctx).create();
          tr.replaceWith($from.before(listDepth), listAfter, para);
          tr.setSelection(TextSelection.create(tr.doc, $from.before(listDepth) + 1));
        }
        dispatch?.(tr.scrollIntoView());
        return true;
      }
    }

    return false;
  },
}));

// ---------------------------------------------------------------------------
// 4. Live TOC ([TOC] / [[_TOC_]])
// ---------------------------------------------------------------------------

const TOC_STANDALONE_RE = /^(?:\[TOC\]|\[\[_TOC_\]\])$/i;
const TOC_INPUT_RE = /^(?:\[TOC\]|\[\[_TOC_\]\])$/i;
const TOC_SYNC_PLUGIN_KEY = new PluginKey('ELMARK_TOC_SYNC');
const tocViewSubscribers = new WeakMap<EditorView, Set<() => void>>();

interface TocHeadingEntry {
  level: number;
  text: string;
  id: string;
  pos: number;
  index: number;
}

function slugifyHeading(text: string, index: number): string {
  const slug = text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
  return slug || `heading-${index}`;
}

function collectDocHeadings(doc: ProseNode): TocHeadingEntry[] {
  const headings: TocHeadingEntry[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') {
      return;
    }
    const text = node.textContent.trim();
    if (!text) {
      return;
    }
    const index = headings.length;
    const rawId = String(node.attrs.customId || node.attrs.id || '').trim();
    headings.push({
      level: Number(node.attrs.level || 1),
      text,
      id: rawId || slugifyHeading(text, index),
      pos,
      index,
    });
  });
  return headings;
}

function scrollHeadingIntoView(view: EditorView, entry: TocHeadingEntry): void {
  const domNode = view.nodeDOM(entry.pos);
  if (domNode instanceof HTMLElement) {
    domNode.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    return;
  }
  const headingEls = view.dom.querySelectorAll('h1, h2, h3, h4, h5, h6');
  const fallback = headingEls.item(entry.index);
  if (fallback instanceof HTMLElement) {
    fallback.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }
}

function matchTocParagraph(node: MdastNode): string | null {
  if (node.type !== 'paragraph' || !Array.isArray(node.children) || node.children.length === 0) {
    return null;
  }
  if (node.children.every((c) => c.type === 'text')) {
    const rawText = extractPlainText(node.children).trim();
    return TOC_STANDALONE_RE.test(rawText) ? rawText : null;
  }
  // Remark parses `[[_TOC_]]` as `[text("[["), emphasis([text("TOC")]), text("]]")]`.
  if (
    node.children.length === 3 &&
    node.children[0].type === 'text' &&
    node.children[0].value?.trimStart() === '[[' &&
    node.children[1].type === 'emphasis' &&
    node.children[2].type === 'text' &&
    node.children[2].value?.trimEnd() === ']]'
  ) {
    const inner = extractPlainText(node.children[1].children);
    if (/^TOC$/i.test(inner)) {
      return `[[_${inner}_]]`;
    }
  }
  return null;
}

function transformTocInChildren(children: MdastNode[]): MdastNode[] {
  return children.map((child) => {
    const tocRaw = matchTocParagraph(child);
    if (tocRaw) {
      return {
        type: 'toc',
        raw: tocRaw,
      };
    }
    if (Array.isArray(child.children) && child.type !== 'code') {
      return cloneNodeWithChildren(child, transformTocInChildren(child.children));
    }
    return child;
  });
}

function transformTocInTree(node: MdastNode): void {
  if (!Array.isArray(node.children)) {
    return;
  }
  node.children = transformTocInChildren(node.children);
}

export const remarkTocPlugin = createRemarkPlugin(
  'remarkToc',
  transformTocInTree,
  {
    toc(node) {
      return String(node.raw || '[TOC]');
    },
  },
);

export const tocBlockSchema = $nodeSchema('toc_block', () => ({
  group: 'block',
  atom: true,
  selectable: true,
  attrs: {
    raw: {
      default: '[TOC]',
      validate: 'string',
    },
  },
  parseDOM: [
    {
      tag: 'nav[data-type="toc_block"]',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) {
          return false;
        }
        return {
          raw: dom.dataset.raw || '[TOC]',
        };
      },
    },
  ],
  toDOM: (node) => [
    'nav',
    {
      class: 'elmark-toc',
      'data-type': 'toc_block',
      'data-raw': String(node.attrs.raw || '[TOC]'),
    },
  ],
  parseMarkdown: {
    match: (node) => node.type === 'toc',
    runner: (state, node, type) => {
      state.addNode(type, { raw: String(node.raw || '[TOC]') });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'toc_block',
    runner: (state, node) => {
      state.addNode('toc', undefined, undefined, {
        raw: String(node.attrs.raw || '[TOC]'),
      });
    },
  },
}));

export const tocSyncPlugin = $prose(() => {
  return new Plugin({
    key: TOC_SYNC_PLUGIN_KEY,
    view: () => ({
      update(view, prevState) {
        if (view.state.doc === prevState.doc) {
          return;
        }
        const listeners = tocViewSubscribers.get(view);
        if (!listeners || listeners.size === 0) {
          return;
        }
        for (const refresh of listeners) {
          refresh();
        }
      },
    }),
  });
});

export const tocViewPlugin = $view(
  tocBlockSchema.node,
  () => (initialNode, view): NodeView => {
    let currentNode = initialNode;
    let lastSignature: string | null = null;

    const dom = document.createElement('nav');
    dom.className = 'elmark-toc';
    dom.contentEditable = 'false';
    dom.dataset.type = 'toc_block';
    dom.setAttribute('aria-label', '文档目录');

    const header = document.createElement('div');
    header.className = 'elmark-toc-header';
    header.textContent = '目录';

    const list = document.createElement('ul');
    list.className = 'elmark-toc-list';

    const empty = document.createElement('div');
    empty.className = 'elmark-toc-empty';
    empty.textContent = '暂无标题';

    dom.appendChild(header);
    dom.appendChild(list);
    dom.appendChild(empty);

    const syncRawAttr = (node: ProseNode): void => {
      dom.dataset.raw = String(node.attrs.raw || '[TOC]');
    };

    const renderHeadings = (): void => {
      const entries = collectDocHeadings(view.state.doc);
      const signature = entries.map((e) => `${e.level}:${e.id}:${e.text}`).join('\n');
      if (signature === lastSignature) {
        return;
      }
      lastSignature = signature;
      dom.dataset.signature = signature;

      list.innerHTML = '';
      if (entries.length === 0) {
        list.style.display = 'none';
        empty.style.display = '';
        return;
      }

      empty.style.display = 'none';
      list.style.display = '';
      const minLevel = entries.reduce((min, e) => Math.min(min, e.level), 6);

      for (const entry of entries) {
        const li = document.createElement('li');
        li.className = 'elmark-toc-item';
        li.dataset.level = String(entry.level);
        li.style.setProperty('--toc-indent', String(Math.max(0, entry.level - minLevel)));

        const link = document.createElement('a');
        link.className = 'elmark-toc-link';
        link.href = `#${entry.id}`;
        link.textContent = entry.text;
        link.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          scrollHeadingIntoView(view, entry);
        });

        li.appendChild(link);
        list.appendChild(li);
      }
    };

    let listeners = tocViewSubscribers.get(view);
    if (!listeners) {
      listeners = new Set();
      tocViewSubscribers.set(view, listeners);
    }
    listeners.add(renderHeadings);

    syncRawAttr(initialNode);
    renderHeadings();

    return {
      dom,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        currentNode = nextNode;
        syncRawAttr(nextNode);
        renderHeadings();
        return true;
      },
      stopEvent(event) {
        const target = event.target;
        return target instanceof Node && dom.contains(target);
      },
      ignoreMutation() {
        return true;
      },
      destroy() {
        tocViewSubscribers.get(view)?.delete(renderHeadings);
      },
    };
  },
);

export const tocInputRule = $inputRule((ctx) => {
  return new InputRule(TOC_INPUT_RE, (state, match, start) => {
    const $from = state.doc.resolve(start);
    if ($from.parent.type.name !== 'paragraph' || start !== $from.start()) {
      return null;
    }
    if ($from.parent.textContent.length !== match[0].length - 1) {
      return null;
    }

    const paraStart = $from.before($from.depth);
    const paraEnd = $from.after($from.depth);
    const tocNode = tocBlockSchema.type(ctx).create({ raw: match[0] });
    const trailingPara = paragraphSchema.type(ctx).create();
    const tr = state.tr.replaceWith(paraStart, paraEnd, [tocNode, trailingPara]);
    tr.setSelection(TextSelection.create(tr.doc, paraStart + tocNode.nodeSize + 1));
    return tr;
  });
});

// ---------------------------------------------------------------------------
// 5. Wiki Links ([[page]], [[page|alias]], [[page#heading|alias]], ![[embed]])
// ---------------------------------------------------------------------------

const WIKI_LINK_TOKEN_RE = /(!?)\[\[([^[\]\n]+?)\]\]/g;
const WIKI_LINK_INPUT_RE = /(!?)\[\[([^[\]\n]+?)\]\]$/;
const WIKI_SKIP_NODE_TYPES = new Set([
  'code',
  'inlineCode',
  'html',
  'math',
  'inlineMath',
  'toc',
  'wikiLink',
  'link',
  'definition',
]);
const IMAGE_EXTENSION_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)(?:[?#].*)?$/i;

export interface ParsedWikiLink {
  target: string;
  heading: string;
  alias: string;
  embed: boolean;
}

export function parseWikiLinkContent(rawInner: string, embed: boolean): ParsedWikiLink | null {
  const trimmed = rawInner.trim();
  if (!trimmed) {
    return null;
  }
  if (!embed && trimmed.toUpperCase() === '_TOC_') {
    return null;
  }

  let refPart = trimmed;
  let alias = '';
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx !== -1) {
    refPart = trimmed.slice(0, pipeIdx).trim();
    alias = trimmed.slice(pipeIdx + 1).trim();
  }

  let target = refPart;
  let heading = '';
  const hashIdx = refPart.indexOf('#');
  if (hashIdx !== -1) {
    target = refPart.slice(0, hashIdx).trim();
    heading = refPart.slice(hashIdx + 1).trim();
  }

  if (!target && !heading) {
    return null;
  }

  return { target, heading, alias, embed };
}

export function formatWikiLinkMarkdown(attrs: ParsedWikiLink): string {
  const prefix = attrs.embed ? '!' : '';
  const ref = attrs.heading ? `${attrs.target}#${attrs.heading}` : attrs.target;
  const inner = attrs.alias ? `${ref}|${attrs.alias}` : ref;
  return `${prefix}[[${inner}]]`;
}

function formatWikiLinkInputValue(attrs: ParsedWikiLink): string {
  const ref = attrs.heading ? `${attrs.target}#${attrs.heading}` : attrs.target;
  return attrs.alias ? `${ref}|${attrs.alias}` : ref;
}

function formatWikiLinkDisplay(attrs: ParsedWikiLink): string {
  if (attrs.alias) {
    return attrs.alias;
  }
  if (attrs.heading) {
    return attrs.target ? `${attrs.target}#${attrs.heading}` : `#${attrs.heading}`;
  }
  return attrs.target;
}

function isImageWikiTarget(target: string): boolean {
  return IMAGE_EXTENSION_RE.test(target.trim());
}

function splitTextForWikiLinks(text: string): MdastNode[] | null {
  WIKI_LINK_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let lastIndex = 0;
  let found = false;
  const out: MdastNode[] = [];

  while ((match = WIKI_LINK_TOKEN_RE.exec(text)) !== null) {
    const embed = match[1] === '!';
    const parsed = parseWikiLinkContent(match[2], embed);
    if (!parsed) {
      continue;
    }
    found = true;
    if (match.index > lastIndex) {
      out.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    out.push({
      type: 'wikiLink',
      target: parsed.target,
      heading: parsed.heading,
      alias: parsed.alias,
      embed: parsed.embed,
    });
    lastIndex = match.index + match[0].length;
  }

  if (!found) {
    return null;
  }
  if (lastIndex < text.length) {
    out.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return out;
}

function transformWikiLinksInNode(node: MdastNode): void {
  if (WIKI_SKIP_NODE_TYPES.has(node.type) || !Array.isArray(node.children)) {
    return;
  }

  const nextChildren: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const split = splitTextForWikiLinks(child.value);
      if (split) {
        nextChildren.push(...split);
      } else {
        nextChildren.push(child);
      }
      continue;
    }
    transformWikiLinksInNode(child);
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

export const remarkWikiLinkPlugin = createRemarkPlugin(
  'remarkWikiLink',
  transformWikiLinksInNode,
  {
    wikiLink(node) {
      return formatWikiLinkMarkdown({
        target: String(node.target ?? ''),
        heading: String(node.heading ?? ''),
        alias: String(node.alias ?? ''),
        embed: Boolean(node.embed),
      });
    },
  },
);

export const wikiLinkSchema = $nodeSchema('wiki_link', () => ({
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  attrs: {
    target: {
      default: '',
      validate: 'string',
    },
    heading: {
      default: '',
      validate: 'string',
    },
    alias: {
      default: '',
      validate: 'string',
    },
    embed: {
      default: false,
      validate: 'boolean',
    },
  },
  parseDOM: [
    {
      tag: 'span[data-type="wiki_link"]',
      getAttrs: (dom) => {
        if (!(dom instanceof HTMLElement)) {
          return false;
        }
        return {
          target: dom.dataset.target ?? '',
          heading: dom.dataset.heading ?? '',
          alias: dom.dataset.alias ?? '',
          embed: dom.dataset.embed === 'true',
        };
      },
    },
  ],
  toDOM: (node) => {
    const attrs: ParsedWikiLink = {
      target: String(node.attrs.target ?? ''),
      heading: String(node.attrs.heading ?? ''),
      alias: String(node.attrs.alias ?? ''),
      embed: Boolean(node.attrs.embed),
    };
    return [
      'span',
      {
        class: attrs.embed ? 'elmark-wiki-embed' : 'elmark-wikilink',
        'data-type': 'wiki_link',
        'data-target': attrs.target,
        'data-heading': attrs.heading,
        'data-alias': attrs.alias,
        'data-embed': String(attrs.embed),
      },
      formatWikiLinkDisplay(attrs),
    ];
  },
  parseMarkdown: {
    match: (node) => node.type === 'wikiLink',
    runner: (state, node, type) => {
      state.addNode(type, {
        target: String(node.target ?? ''),
        heading: String(node.heading ?? ''),
        alias: String(node.alias ?? ''),
        embed: Boolean(node.embed),
      });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'wiki_link',
    runner: (state, node) => {
      state.addNode('wikiLink', undefined, undefined, {
        target: String(node.attrs.target ?? ''),
        heading: String(node.attrs.heading ?? ''),
        alias: String(node.attrs.alias ?? ''),
        embed: Boolean(node.attrs.embed),
      });
    },
  },
}));

function getWikiLinkAttrs(node: ProseNode): ParsedWikiLink {
  return {
    target: String(node.attrs.target ?? ''),
    heading: String(node.attrs.heading ?? ''),
    alias: String(node.attrs.alias ?? ''),
    embed: Boolean(node.attrs.embed),
  };
}

export const wikiLinkViewPlugin = $view(
  wikiLinkSchema.node,
  (ctx: Ctx) => (initialNode, view, getPos): NodeView => {
    let currentNode = initialNode;
    let isEditing = false;

    const dom = document.createElement('span');
    dom.contentEditable = 'false';
    dom.dataset.type = 'wiki_link';

    const contentWrap = document.createElement('span');
    contentWrap.className = 'elmark-wikilink-content';

    const editInput = document.createElement('input');
    editInput.type = 'text';
    editInput.className = 'elmark-wikilink-input';
    editInput.setAttribute('aria-label', '编辑 Wiki 链接');
    editInput.style.display = 'none';

    dom.appendChild(contentWrap);
    dom.appendChild(editInput);

    const getOptions = (): WikiLinkOptions => ctx.get(wikiLinkOptionsCtx.key);

    const renderContent = (node: ProseNode): void => {
      const attrs = getWikiLinkAttrs(node);
      dom.dataset.target = attrs.target;
      dom.dataset.heading = attrs.heading;
      dom.dataset.alias = attrs.alias;
      dom.dataset.embed = String(attrs.embed);

      contentWrap.innerHTML = '';

      if (attrs.embed && isImageWikiTarget(attrs.target)) {
        dom.className = 'elmark-wiki-embed elmark-wiki-embed-image';
        const img = document.createElement('img');
        img.className = 'elmark-wiki-embed-img';
        const resolved = resolveImageSrc(attrs.target, getOptions().getDocumentDir());
        if (resolved) {
          img.setAttribute('src', resolved);
        } else {
          img.removeAttribute('src');
        }
        img.alt = attrs.alias || attrs.target;
        img.title = formatWikiLinkMarkdown(attrs);
        contentWrap.appendChild(img);
      } else if (attrs.embed) {
        dom.className = 'elmark-wiki-embed elmark-wiki-embed-note';
        const badge = document.createElement('span');
        badge.className = 'elmark-wiki-embed-badge';
        badge.textContent = '嵌入';

        const title = document.createElement('span');
        title.className = 'elmark-wiki-embed-title';
        title.textContent = formatWikiLinkDisplay(attrs);

        const meta = document.createElement('span');
        meta.className = 'elmark-wiki-embed-meta';
        meta.textContent = attrs.heading ? `${attrs.target}#${attrs.heading}` : attrs.target;

        contentWrap.appendChild(badge);
        contentWrap.appendChild(title);
        if (attrs.alias) {
          contentWrap.appendChild(meta);
        }
      } else {
        dom.className = 'elmark-wikilink';
        const label = document.createElement('span');
        label.className = 'elmark-wikilink-label';
        label.textContent = formatWikiLinkDisplay(attrs);
        dom.title = `点击编辑 · Ctrl/Cmd+点击打开 ${formatWikiLinkDisplay(attrs)}`;
        contentWrap.appendChild(label);
      }

      if (!isEditing) {
        editInput.value = formatWikiLinkInputValue(attrs);
      }
    };

    const startEditing = (): void => {
      isEditing = true;
      editInput.value = formatWikiLinkInputValue(getWikiLinkAttrs(currentNode));
      contentWrap.style.display = 'none';
      editInput.style.display = '';
      editInput.focus();
      editInput.select();
    };

    const stopEditing = (): void => {
      isEditing = false;
      editInput.style.display = 'none';
      contentWrap.style.display = '';
    };

    const commitEdit = (): void => {
      const attrs = getWikiLinkAttrs(currentNode);
      const parsed = parseWikiLinkContent(editInput.value, attrs.embed);
      stopEditing();
      if (!parsed) {
        return;
      }
      const pos = getPos();
      if (typeof pos !== 'number') {
        return;
      }
      const latest = view.state.doc.nodeAt(pos);
      if (!latest || latest.type.name !== 'wiki_link') {
        return;
      }
      if (
        latest.attrs.target === parsed.target &&
        latest.attrs.heading === parsed.heading &&
        latest.attrs.alias === parsed.alias
      ) {
        return;
      }
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...latest.attrs,
          target: parsed.target,
          heading: parsed.heading,
          alias: parsed.alias,
        }),
      );
    };

    contentWrap.addEventListener('click', (event) => {
      const attrs = getWikiLinkAttrs(currentNode);
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        getOptions().onOpenWikiLink?.(attrs.target, attrs.heading || undefined);
        return;
      }
      if (attrs.embed && isImageWikiTarget(attrs.target)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      startEditing();
    });

    contentWrap.addEventListener('dblclick', (event) => {
      const attrs = getWikiLinkAttrs(currentNode);
      if (attrs.embed && isImageWikiTarget(attrs.target)) {
        event.preventDefault();
        event.stopPropagation();
        startEditing();
      }
    });

    editInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitEdit();
        view.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        stopEditing();
        view.focus();
      }
    });

    editInput.addEventListener('blur', () => {
      if (isEditing) {
        commitEdit();
      }
    });

    renderContent(initialNode);
    const unregisterRefresh = getOptions().registerRefresh?.(() => {
      renderContent(currentNode);
    });

    return {
      dom,
      update(nextNode) {
        if (nextNode.type !== currentNode.type) {
          return false;
        }
        currentNode = nextNode;
        renderContent(nextNode);
        return true;
      },
      stopEvent(event) {
        const target = event.target;
        return target === editInput || (target instanceof Node && dom.contains(target));
      },
      ignoreMutation() {
        return true;
      },
      destroy() {
        unregisterRefresh?.();
      },
    };
  },
);

export const wikiLinkInputRule = $inputRule((ctx) => {
  return new InputRule(WIKI_LINK_INPUT_RE, (state, match, start, end) => {
    const embed = match[1] === '!';
    const parsed = parseWikiLinkContent(match[2], embed);
    if (!parsed) {
      return null;
    }
    const wikiNode = wikiLinkSchema.type(ctx).create(parsed);
    return state.tr.replaceWith(start, end, wikiNode);
  });
});

// ---------------------------------------------------------------------------
// Combined Export
// ---------------------------------------------------------------------------

/**
 * All block & wiki syntax plugins for ELmark's Milkdown WYSIWYG editor:
 * Callouts, Custom Containers, Definition Lists, Live TOC, and Wiki Links.
 */
export const blockSyntaxPlugins: MilkdownPlugin[] = [
  wikiLinkOptionsCtx,
  // Remark parsers + toMarkdownExtensions handlers (ordered from outer blocks to inline tokens)
  remarkCalloutPlugin,
  remarkContainerPlugin,
  remarkDefListPlugin,
  remarkTocPlugin,
  remarkWikiLinkPlugin,
  // ProseMirror schemas
  calloutSchema,
  customContainerSchema,
  defListSchema,
  defTermSchema,
  defDescSchema,
  tocBlockSchema,
  wikiLinkSchema,
  // NodeViews & sync helpers
  calloutViewPlugin,
  customContainerViewPlugin,
  tocSyncPlugin,
  tocViewPlugin,
  wikiLinkViewPlugin,
  // Input rules & keymaps (TOC rule before wiki link rule so [[_TOC_]] never collides)
  calloutInputRule,
  customContainerInputRule,
  tocInputRule,
  wikiLinkInputRule,
  defListKeymap,
].flat();
