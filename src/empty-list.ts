import { unified } from 'unified';
import remarkGfm from 'remark-gfm';
import { separatorEnd } from './empty-paragraphs';
import { parseMarkdownAst } from './markdown-ast';
import type { Ctx } from '@milkdown/kit/ctx';
import type { Handle } from 'mdast-util-to-markdown';
import { remarkStringifyOptionsCtx } from '@milkdown/kit/core';
import { extendListItemSchemaForTask } from '@milkdown/kit/preset/gfm';
import { Fragment } from '@milkdown/kit/prose/model';
import { ITEM_START } from './draft-marks';
import { isEmptyRichParagraph, marksEmptyParagraphs } from './empty-paragraph-writer';
import { hasEquivalentMarkdownStructure } from './fidelity';
import { sameSource } from './same-source';

interface ListNode {
  type: string;
  ordered?: boolean;
  start?: number | null;
  checked?: boolean | null;
  children?: ListNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

const startsEmpty = (item: ListNode | undefined) => !item?.children?.length || item.children[0].type === 'croquillItemStart';

/** Blank lines between two blocks of a tight list item that the stock writer gets wrong. There is none
 * after the marker's own line, and one above a list that starts with such a line or with another number
 * than 1, also inside a quote: it cannot interrupt a paragraph. Neither can text or a table, which right
 * below a list or a quote would be one more line of its last paragraph. A `<br />` on a line of its own goes
 * on as HTML until a blank line, and whatever is right below a table is one more row. */
function joinItemBlocks(left: ListNode, right: ListNode, parent: ListNode): number | undefined {
  if (left.type === 'croquillItemStart') return 0;
  const goesOn = parent.type === 'listItem' && ['paragraph', 'table'].includes(right.type);
  if (left.type === 'table' && (goesOn || right.type === 'paragraph')) return 1;
  if (parent.type === 'listItem' && left.type === 'paragraph' && left.children?.[0]?.type === 'html' && left.children.length === 1 &&
      !(typeof parent.checked === 'boolean' && parent.children![0] === left)) return 1;
  let first = right;
  while (first.type === 'blockquote' && first.children?.length) first = first.children[0];
  const isList = first.type === 'list' && (startsEmpty(first.children?.[0]) || !!first.ordered && (first.start ?? 1) !== 1);
  if (!isList && !(goesOn && left.type !== 'paragraph')) return undefined;
  let last = left;
  while (['blockquote', 'list', 'listItem', 'footnoteDefinition'].includes(last.type) && last.children?.length) last = last.children.at(-1)!;
  return last.type === 'paragraph' ? 1 : undefined;
}

type ItemHandle = (node: ListNode, parent: unknown, state: unknown, info: unknown) => string;
interface WriterExtension { handlers?: { listItem?: ItemHandle }; extensions?: WriterExtension[] }
const itemHandle = (extensions: WriterExtension[] = []): ItemHandle | undefined => {
  for (const { handlers, extensions: nested } of extensions) {
    const found = handlers?.listItem ?? itemHandle(nested);
    if (found) return found;
  }
  return undefined;
};
const writeTaskItem = itemHandle((unified().use(remarkGfm).freeze().data() as { toMarkdownExtensions?: WriterExtension[] }).toMarkdownExtensions)!;

/** The stock writer has a checkbox behind `-` and `1.` only. The second of two ordered lists next to
 * each other gets `1)`, and its checkboxes were gone. */
const writeItem: ItemHandle = (node, parent, state, info) => {
  const text = writeTaskItem(node, parent, state, info);
  return typeof node.checked !== 'boolean' || node.children?.[0]?.type !== 'paragraph' ? text :
    text.replace(/^\d+\)(?:[\r\n]| {1,3})/, marker => `${marker}[${node.checked ? 'x' : ' '}] `);
};

/** Empty list items contain an editable paragraph, not an HTML placeholder. In front of a list, a
 * quote or any other block that is not text, that paragraph is the line of the marker alone. Text
 * after it, and a checkbox, need the `<br />` of the stock writer to come back. */
export function configureEmptyListItems(ctx: Ctx): void {
  ctx.update(remarkStringifyOptionsCtx, options => ({
    ...options,
    handlers: { ...options.handlers, listItem: writeItem as Handle, croquillItemStart: () => marksEmptyParagraphs() ? ITEM_START : '' },
    join: [...(options.join || []), (left, right, parent) => joinItemBlocks(left as ListNode, right as ListNode, parent as ListNode)],
  }));
  ctx.update(extendListItemSchemaForTask.key, previous => innerCtx => {
    const schema = previous(innerCtx);
    return {
      ...schema,
      content: '(paragraph | heading) block*',
      toMarkdown: {
        ...schema.toMarkdown,
        runner: (state, node) => {
          const { spread, checked } = node.attrs;
          if (!isEmptyRichParagraph(node.firstChild) || checked != null || node.maybeChild(1)?.type.name === 'paragraph') {
            schema.toMarkdown.runner(state, node);
          } else if (node.childCount === 1) state.addNode('listItem', [], undefined, { spread });
          else {
            state.openNode('listItem', undefined, { spread }).addNode('croquillItemStart')
              .next(Fragment.fromArray(node.content.content.slice(1))).closeNode();
          }
        },
      },
    };
  });
}

function listsOf(root: ListNode): { node: ListNode; context: string }[] {
  const result: { node: ListNode; context: string }[] = [];
  function visit(node: ListNode, ancestors: unknown[]): void {
    if (node.type === 'list') result.push({ node, context: JSON.stringify(ancestors) });
    const context = node.type === 'root' ? ancestors : [...ancestors, { type: node.type, ordered: node.ordered, start: node.start }];
    node.children?.forEach(child => visit(child, context));
  }
  visit(root, []);
  return result;
}

function semantic(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(semantic);
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => !['position', 'data', 'spread'].includes(key)).map(([key, value]) => [key, semantic(value)]));
}
function hasEmptyItem(node: ListNode): boolean {
  return node.type === 'listItem' && !node.children?.length || !!node.children?.some(hasEmptyItem);
}

/** Restore unchanged empty item markers by AST offsets, including their spaces. */
export function preserveEmptyListSource(original: string, serialized: string): string {
  if (original === serialized) return serialized;
  // Match editable lists in the same grammar as the editor. List-looking
  // lines inside a math block belong to the formula.
  const originalTree = parseMarkdownAst(original), serializedTree = parseMarkdownAst(serialized);
  const before = listsOf(originalTree as ListNode), after = listsOf(serializedTree as ListNode);
  if (before.length !== after.length) return serialized;
  const changes: { from: number; to: number; text: string }[] = [];
  for (let index = 0; index < before.length; index++) {
    const left = before[index], right = after[index];
    if (left.context !== right.context || left.node.ordered !== right.node.ordered || left.node.start !== right.node.start || left.node.children?.length !== right.node.children?.length) continue;
    const a = left.node.position, b = right.node.position;
    if (b?.start.offset != null && changes.some(change => b.start.offset! >= change.from && b.end.offset! <= change.to)) continue;
    if (hasEmptyItem(left.node) && JSON.stringify(semantic(left.node)) === JSON.stringify(semantic(right.node)) && sameSource(left.node, right.node, original, serialized) &&
        a?.start.offset != null && a.end.offset != null && b?.start.offset != null && b.end.offset != null) {
      changes.push({ from: b.start.offset, to: separatorEnd(serialized, b.end.offset, serializedTree),
        text: original.slice(a.start.offset, separatorEnd(original, a.end.offset, originalTree)) });
      continue;
    }
    const headingList = [left, right].some(list => list.node.children?.some(item => item.children?.[0]?.type === 'heading'));
    left.node.children?.forEach((item, itemIndex) => {
      const next = right.node.children![itemIndex];
      const a = item.position, b = next.position;
      if (a?.start.offset == null || a.end.offset == null || b?.start.offset == null || b.end.offset == null) return;
      if (!item.children?.length && !next.children?.length) {
        changes.push({ from: b.start.offset, to: b.end.offset, text: original.slice(a.start.offset, a.end.offset) });
      } else if (headingList) {
        // Keep the original bullet or ordinal on structural edits such as Ctrl+2 and Enter.
        const marker = /^(?:[-*+]|\d+[.)])(?=[ \t])/;
        const oldMark = marker.exec(original.slice(a.start.offset))?.[0];
        const newMark = marker.exec(serialized.slice(b.start.offset))?.[0];
        if (oldMark && newMark && oldMark !== newMark) changes.push({ from: b.start.offset, to: b.start.offset + newMark.length, text: oldMark });
      }
    });
  }
  if (!changes.length) return serialized;
  let result = serialized;
  for (const change of changes.sort((a, b) => b.from - a.from)) result = result.slice(0, change.from) + change.text + result.slice(change.to);
  return hasEquivalentMarkdownStructure(serialized, result) ? result : serialized;
}
