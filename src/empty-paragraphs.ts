import { alertTypeOf, type AlertTreeNode } from './alert-types';
import { preservedBlocksOf } from './preserved-blocks';

interface Point { line: number; column: number; offset: number }
interface FlowNode {
  type: string;
  value?: string;
  children?: FlowNode[];
  position?: { start: Point; end: Point };
}

/** Stands for one empty paragraph while Markdown is being written, so it keeps a place of its own
 * until src/empty-paragraph-writer.ts turns it into a blank line. Made up anew in every run:
 * no file can contain it. */
export const EMPTY_PARAGRAPH_MARK = `<!--croquill-empty-${Math.random().toString(36).slice(2)}-->`;

const MARKED_LINE_END = new RegExp('[ \\t]*' + EMPTY_PARAGRAPH_MARK, 'g');
/** Source that is shown as it is, with blank lines in the place of the marks. */
export const withoutEmptyParagraphMarks = (source: string) => source.replace(MARKED_LINE_END, '');

const containers = new Set(['root', 'blockquote', 'list', 'listItem', 'footnoteDefinition']);

/** A paragraph without content: a blank line beyond the one that only separates two blocks. */
export function isEmptyParagraph(node: { type: string; children?: readonly unknown[] }): boolean {
  return node.type === 'paragraph' && !node.children?.length;
}

/** The offset where the blank space after a block ends: at the next text, or at the next empty
 * paragraph, which is a block of its own. */
export function separatorEnd(source: string, end: number, tree: { children?: readonly unknown[] }): number {
  let to = end + /^[ \t\r\n]*/.exec(source.slice(end))![0].length;
  if (to - end < 4 && to < source.length) return to; // Too short to hold one.
  (function visit(node: FlowNode): void {
    if (isEmptyParagraph(node)) {
      const at = node.position?.start.offset;
      if (at !== undefined && at >= end && at < to) to = at;
    } else if (containers.has(node.type)) node.children?.forEach(visit);
  })(tree as FlowNode);
  return to;
}

const emptyParagraph = (start: Point, end = start): FlowNode => ({ type: 'paragraph', children: [], position: { start, end } });

/** The part of a blank line behind its quote markers (`>` with one space). */
function blankLine(text: string, line: number, column: number, offset: number): FlowNode {
  let from = text.lastIndexOf('>') + 1;
  if (from && /[ \t]/.test(text[from] ?? '')) from++;
  const at = (index: number): Point => ({ line, column: column + index, offset: offset + index });
  return emptyParagraph(at(from), at(text.length));
}

/** The lines after `from` up to `to`, as they would be written as empty paragraphs. Null when
 * something other than blank lines is there. */
function linesBetween(source: string, from: Point, to: number, quoted: boolean): FlowNode[] | null {
  const gap = source.slice(from.offset, to);
  if ((quoted ? /[^ \t\r\n>]/ : /[^ \t\r\n]/).test(gap)) return null;
  const lines = gap.split(/\r\n|\r|\n/);
  let offset = from.offset + lines[0].length;
  return lines.slice(1).map((text, i) => {
    offset += source.startsWith('\r\n', offset) ? 2 : 1;
    const line = blankLine(text, from.line + i + 1, 1, offset);
    offset += text.length;
    return line;
  });
}

/** Every second line, starting at `first`. */
const everySecond = (lines: FlowNode[], first: number, count: number) =>
  Array.from({ length: Math.max(0, count) }, (_, k) => lines[first + 2 * k]);

/** The blank lines of one container as official Typora 1.14.15 shows them (docs/typora-acceptance.md,
 * 2026-12-22). With m line endings there are m/2 - 1 empty paragraphs between two blocks and m/2
 * before the first or after the last block, both rounded down. An odd line ending stays in front of
 * the next block. */
function withEmptyParagraphs(node: FlowNode, source: string): { children: FlowNode[]; added: FlowNode[] } {
  // The value of an HTML block includes the spaces in front of it, e.g. in a quote with indented lines.
  const children = node.children!.map(child => child.type === 'html' && child.value?.trim() === EMPTY_PARAGRAPH_MARK
    ? emptyParagraph(child.position!.start, child.position!.end) : child);
  const quoted = node.type === 'blockquote', { start, end } = node.position!;
  const from = quoted ? start : { line: 1, column: 1, offset: 0 }, to = quoted ? end.offset : source.length;
  const firstLine = (limit: number) =>
    blankLine(/^[^\r\n]*/.exec(source.slice(from.offset, limit))![0], from.line, from.column, from.offset);
  // A quote without content still holds the caret in one empty paragraph.
  if (!children.length) return { children: quoted ? [firstLine(to)] : [], added: [] };
  const alert = quoted && !!alertTypeOf(node as AlertTreeNode, source);
  // `> [!NOTE]` on a line of its own is the title. The content starts on the next line.
  const title = alert && /^\[![A-Z]+\][ \t]*$/.test(source.slice(children[0].position!.start.offset, children[0].position!.end.offset));
  const result: FlowNode[] = [], added: FlowNode[] = [];
  const add = (lines: FlowNode[]) => { result.push(...lines); added.push(...lines); };
  if (!alert) {
    const limit = children[0].position!.start.offset;
    const lines = limit - from.offset > 1 && linesBetween(source, from, limit, quoted);
    if (lines && lines.length > 1) add([firstLine(limit), ...everySecond(lines, 1, Math.floor(lines.length / 2) - 1)]);
  }
  children.forEach((child, i) => {
    result.push(child);
    const next = children[i + 1]?.position!.start.offset ?? to, isTitle = title && i === 0;
    // Most neighbours are one blank line apart.
    if (!isTitle && next - child.position!.end.offset < (i + 1 < children.length ? 4 : 2)) return;
    const lines = linesBetween(source, child.position!.end, next, quoted);
    if (!lines) return;
    if (isTitle && children.length === 1) add([lines[0] ?? emptyParagraph(end)]);
    else if (isTitle) add(everySecond(lines, 0, Math.floor((lines.length - 1) / 2)));
    else add(everySecond(lines, 1, Math.floor(lines.length / 2) - (i + 1 < children.length ? 1 : 0)));
  });
  return { children: result, added };
}

/** Give the blank lines of the document and of its quotes paragraphs of their own, in place, before
 * the tree is shared. Blank lines after a protected block belong to that block. List items and
 * footnote definitions have none: their blank lines do not survive as paragraphs. */
export function addEmptyParagraphs(tree: { children: readonly unknown[] }, source: string): void {
  function visit(node: FlowNode): void {
    if (!containers.has(node.type)) return;
    node.children?.forEach(visit);
    // Inside a quote, a list reaches over the blank lines after it. They come after the list here,
    // as they do outside a quote.
    const last = node.type === 'list' || node.type === 'listItem' ? node.children?.at(-1)?.position!.end : undefined;
    if (last && /^[ \t]*[\r\n][ \t\r\n>]*$/.test(source.slice(last.offset, node.position!.end.offset))) node.position!.end = last;
    if (node.type === 'blockquote') node.children = withEmptyParagraphs(node, source).children;
  }
  const root = tree as FlowNode;
  visit(root);
  const { children, added } = withEmptyParagraphs(root, source);
  if (!added.length) { root.children = children; return; }
  const extra = new Set(added);
  root.children = children.filter(child => !extra.has(child));
  const blocks = preservedBlocksOf(tree, source);
  let block = 0;
  root.children = children.filter(child => {
    if (!extra.has(child)) return true;
    const at = child.position!.start.offset;
    while (block < blocks.length && blocks[block].to < at) block++;
    return block === blocks.length || at < blocks[block].from;
  });
}
