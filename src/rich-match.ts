import { Mark, type Node as RichNode } from '@milkdown/kit/prose/model';
import { isEmptyRichParagraph, lastContentIndex, takesCaretParagraph } from './empty-paragraph-writer';
import { isBareHtmlBreak } from './fidelity';
import { escapeCellPipes, guardHeadingEnd, guardLineStart, joinsMarker } from './inline-source';

/** Whether an editor block is of the kind that a node of the syntax tree becomes in the editor. */
export function matchesType(node: { type: string; ordered?: boolean | null; depth?: number; value?: string }, rich: RichNode): boolean {
  const type = rich.type.name;
  switch (node.type) {
    case 'list': return type === (node.ordered ? 'ordered_list' : 'bullet_list');
    case 'heading': return type === 'heading' && rich.attrs.level === node.depth;
    case 'paragraph': return ['paragraph', 'image-block', 'croquill_toc'].includes(type);
    case 'blockquote': return type === 'blockquote' || type === 'croquill_alert';
    case 'thematicBreak': return type === 'hr';
    // A `<br />` line: a break of its own, or an empty paragraph that a blank line cannot keep.
    case 'html': return type === 'croquill_html_comment' || type === 'paragraph' && isBareHtmlBreak(node.value!);
    case 'code': return type === 'code_block';
    case 'math': return type === 'math_block' || type === 'code_block' && rich.attrs.language === 'LaTeX';
    case 'footnoteDefinition': return type === 'footnote_definition';
    default: return type === node.type;
  }
}

/** Whether a table is a header alone in the file (src/table-repair.ts). The editor shows an empty row below it, which
 * is not written before there is something in it. */
export const hasBareRow = (table: RichNode): boolean => !!table.attrs.headerOnly && table.childCount === 2 &&
  table.child(1).content.content.every(cell => cell.childCount === 1 && isEmptyRichParagraph(cell.firstChild));

/** What a list item shows in front of its text is only its place in the list around it, and the ID of
 * a heading comes from its text. Undone or moved nodes can still have other values. */
const derived = (a: RichNode) => a.type.name === 'list_item' ? { label: a.attrs.label, listType: a.attrs.listType } :
  a.type.name === 'heading' ? { id: a.attrs.id } : {};

/** Splitting a list item inherits spread:true on a newly 1-paragraph item while remark parses spread:false. */
const LISTS = new Set(['list_item', 'bullet_list', 'ordered_list']);
/** A pasted text can have other line endings than the file. The writer gives it those of the file. */
const sameLines = (a: unknown, b: unknown) => a === b ||
  typeof a === 'string' && typeof b === 'string' && a.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n');
function sameNodeMarkup(a: RichNode, b: RichNode): boolean {
  if (a.type !== b.type) return false;
  const { name } = a.type;
  if (name === 'heading') return a.attrs.level === b.attrs.level;
  if (name === 'footnote_definition') return a.attrs.label === b.attrs.label;
  if (name === 'table') return hasBareRow(a) === hasBareRow(b);
  if (LISTS.has(name)) return a.hasMarkup(b.type, { ...b.attrs, spread: a.attrs.spread, ...derived(a) }, b.marks);
  return a.sameMarkup(b) || Mark.sameSet(a.marks, b.marks) && Object.keys(a.attrs).every(key => sameLines(a.attrs[key], b.attrs[key]));
}

/** The same document, apart from the numbers shown in front of list items and the IDs of headings. */
export function sameDocument(a: RichNode, b: RichNode): boolean {
  if (a === b) return true;
  if (a.nodeSize !== b.nodeSize) return false;
  if (a.isText || a.childCount !== b.childCount || !a.hasMarkup(b.type, { ...b.attrs, ...derived(a) }, b.marks)) return a.eq(b);
  for (let i = 0; i < a.childCount; i++) if (!sameDocument(a.child(i), b.child(i))) return false;
  return true;
}

/** Whether an edit left a block alone. A heading gets a new ID when another one with the same text changes. */
export const isUntouched = (before: RichNode, after: RichNode): boolean => before === after ||
  before.type.name === 'heading' && before.type === after.type && before.attrs.level === after.attrs.level && before.content.eq(after.content);

const isBreak = (node: RichNode | undefined) => node?.type.name === 'hardbreak';
const isNewline = (node: RichNode | undefined) => isBreak(node) && !node!.attrs.croquillHtmlBreak;

/** The paragraph writer (src/html-break.ts) stores some editor line breaks as `<br />` or as a
 * Markdown hard break. Reopened, they keep the line break but carry that spelling. */
function writtenBreak(parsed: RichNode, edited: RichNode): boolean {
  return isBreak(parsed) && isNewline(edited) &&
    (parsed.attrs.croquillHtmlBreak === '<br />' || !parsed.attrs.isInline && !parsed.attrs.croquillHtmlBreak);
}

// Only spaces and tabs (or what the writer puts in their place). Other blank characters are text.
const MARK = /[\uFDD0-\uFDD4]/, EDGE = '(?:[ \\t\\uFDD0-\\uFDD4]|&#x20;|&#x9;)+', LINE_START = new RegExp('^' + EDGE), LINE_END = new RegExp(EDGE + '$');
/** Whether a line starts with a marker that a parser sees, whatever marks for spaces come later in the line. */
export const showsMarker = (line: string) => /^(?:>|(?:[-+*]|#{1,6}|\d{1,9}[.)])[ \t]+[^ \t\uFDD0-\uFDD4])/.test(line);

/** The content of a text block without the spaces at the edges of its lines, which Markdown drops.
 * `full` is the text of the same nodes with them, and `x` for anything that is not plain text. */
function edgeless(block: RichNode): { nodes: RichNode[]; full: string[] } {
  const all = block.content.content, nodes: RichNode[] = [], full: string[] = [];
  all.forEach((node, i) => {
    if (!node.isText || node.marks.length) { nodes.push(node); full.push('x'); return; }
    let text = node.text!;
    if (!i || isBreak(all[i - 1])) text = text.replace(LINE_START, '');
    if (i === all.length - 1 || isBreak(all[i + 1])) text = text.replace(LINE_END, '');
    if (!text) return;
    nodes.push(text === node.text ? node : node.type.schema.text(text));
    full.push(node.text!);
  });
  return { nodes, full };
}

/** Text `at` of an edited block as the writer has to spell it: with a backslash in front of what would
 * start another block, end the table cell or close the heading. `parsed` tells where the lines are. */
function writtenText(parsed: readonly RichNode[], { nodes, full }: ReturnType<typeof edgeless>, at: number, block: RichNode, inCell: boolean): string {
  const text = nodes[at].text!;
  if (inCell) return escapeCellPipes(text);
  // A heading of one line has a `#` in front of it. One with more lines has an underline instead.
  if (block.type.name === 'heading' && !parsed.some(isNewline)) return at === nodes.length - 1 ? guardHeadingEnd(text) : text;
  if (at && !isNewline(parsed[at - 1])) return text;
  let line = full[at];
  for (let i = at + 1; i < nodes.length && !isNewline(parsed[i]); i++) line += full[i];
  const [indent] = LINE_START.exec(line) ?? [''], written = guardLineStart(indent + text, line, !parsed.slice(0, at).some(isNewline));
  // Behind a character reference in place of the first space nothing can start a block.
  return written.startsWith(indent) ? written.slice(indent.length) : text;
}

/** Where a text block is, if that matters for how its text is spelled: in a table cell, or right behind
 * the marker of a list item. */
type Place = 'cell' | 'item' | undefined;

function sameText(parsed: RichNode, edited: RichNode, place: Place): boolean {
  const left = edgeless(parsed).nodes, right = edgeless(edited);
  return left.length === right.nodes.length && left.every((node, i) => {
    const other = right.nodes[i];
    // In the draft the spaces at the edges of a line are marks. They hide from the parser what the line
    // would start in the file, such as `-` with a space behind it, so there it has to be spelled as the
    // writer does it.
    const line = right.full[i];
    const hidden = other.isText && (LINE_START.test(line) && !LINE_START.test(other.text!) || MARK.test(line) && !showsMarker(line));
    if (!hidden && node.eq(other) || writtenBreak(node, other)) return true;
    if (!node.isText || !other.isText || !node.sameMarkup(other)) return false;
    const joins = !i && place !== 'cell' && joinsMarker(other.text!);
    return joins && node.text === '\\' + other.text ||
      !(joins && hidden && place === 'item') && node.text === writtenText(left, right, i, edited, place === 'cell');
  });
}

const hidingBlocks = new WeakMap<RichNode, boolean>();
/** Whether a line in this block has spaces in front, or marks for spaces at one of its edges. */
function hidesStart(node: RichNode): boolean {
  let result = hidingBlocks.get(node);
  if (result === undefined) {
    const nodes = node.content.content;
    result = !node.isTextblock ? nodes.some(hidesStart) : !node.type.spec.code && nodes.some((child, i) => child.isText && !child.marks.length &&
      ((!i || isBreak(nodes[i - 1])) && LINE_START.test(child.text!) || MARK.test(child.text!)));
    hidingBlocks.set(node, result);
  }
  return result;
}

function sameBlock(a: RichNode, b: RichNode, place?: Place): boolean {
  if (a.eq(b) && !hidesStart(b)) return true;
  // An empty paragraph that a blank line cannot keep is written as `<br />`, which
  // `parseHtmlBreaks` reparses as a bare-break paragraph.
  if (a.type.name === 'paragraph' && isEmptyRichParagraph(b) && (isEmptyRichParagraph(a) ||
      a.childCount === 1 && isBreak(a.firstChild!) && a.firstChild!.attrs.croquillHtmlBreak === '<br />')) return true;
  // A protected block holds the blank space after it, which can follow a neighbour's edit.
  if (a.type.name === 'croquill_raw_block' && a.type === b.type && a.attrs.kind === b.attrs.kind) {
    const body = (node: RichNode) => String(node.attrs.value).replace(/[ \t\r\n]+$/, '');
    return sameLines(body(a), body(b));
  }
  // The source of a comment has the markers of the quote or list it is in now.
  if (a.type.name === 'croquill_html_comment' && a.type === b.type) {
    const comment = (node: RichNode) => node.attrs.logicalValue || node.attrs.value;
    return sameLines(comment(a), comment(b));
  }
  if (!sameNodeMarkup(a, b)) return false;
  if (a.isTextblock) return a.type.spec.code ? sameLines(a.textContent, b.textContent) : sameText(a, b, place);
  // A heading can start a list item. The empty paragraph in front of one is not in the file.
  const skipped = a.type.name === 'list_item' && b.childCount === a.childCount + 1 && isEmptyRichParagraph(b.firstChild) &&
    a.firstChild?.type.name === 'heading' ? 1 : 0;
  if (a.childCount + skipped !== b.childCount) return false;
  const { name } = a.type, within = (i: number): Place => place === 'cell' || name === 'table' ? 'cell' : name === 'list_item' && !i ? 'item' : undefined;
  for (let i = 0; i < a.childCount; i++) if (!sameBlock(a.child(i), b.child(i + skipped), within(i))) return false;
  return true;
}

/** Whether Markdown reads back as the editor shows it. It carries neither the generated heading ID
 * nor Crepe's final caret paragraph, and it drops the spaces and tabs at the edges of a line. */
export function matchesRichDocument(parsed: RichNode, edited: RichNode): boolean {
  // A document of empty paragraphs alone is an empty file.
  if (lastContentIndex(edited) < 0) return lastContentIndex(parsed) < 0;
  if (parsed.childCount !== edited.childCount && !(edited.childCount === parsed.childCount + 1 && takesCaretParagraph(edited))) return false;
  for (let i = 0; i < parsed.childCount; i++) if (!sameBlock(parsed.child(i), edited.child(i))) return false;
  return true;
}
