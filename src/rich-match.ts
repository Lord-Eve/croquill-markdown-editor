import type { Node as RichNode } from '@milkdown/kit/prose/model';
import { isEmptyRichParagraph, lastContentIndex, takesCaretParagraph } from './empty-paragraph-writer';
import { guardLineStart } from './inline-source';

const SPREAD_LIST_TYPES = new Set(['list_item', 'bullet_list', 'ordered_list']);

/** Attributes the source does not decide: splitting a list item inherits spread:true on a newly
 * 1-paragraph item while remark parses spread:false, and an item's label is only its place in the list. */
function sameNodeMarkup(a: RichNode, b: RichNode): boolean {
  if (a.type !== b.type) return false;
  const { name } = a.type;
  if (name === 'heading') return a.attrs.level === b.attrs.level;
  if (!SPREAD_LIST_TYPES.has(name)) return a.sameMarkup(b);
  return a.hasMarkup(b.type, { ...b.attrs, spread: a.attrs.spread, ...(name === 'list_item' ? { label: a.attrs.label } : {}) }, b.marks);
}

/** The same document, apart from the numbers shown in front of list items. */
export function sameDocument(a: RichNode, b: RichNode): boolean {
  if (a === b) return true;
  if (a.isText || a.childCount !== b.childCount ||
      !a.hasMarkup(b.type, a.type.name === 'list_item' ? { ...b.attrs, label: a.attrs.label } : b.attrs, b.marks)) return a.eq(b);
  for (let i = 0; i < a.childCount; i++) if (!sameDocument(a.child(i), b.child(i))) return false;
  return true;
}

const isBreak = (node: RichNode | undefined) => node?.type.name === 'hardbreak';
const isNewline = (node: RichNode | undefined) => isBreak(node) && !node!.attrs.croquillHtmlBreak;

/** The paragraph writer (src/html-break.ts) stores some editor line breaks as `<br />` or as a
 * Markdown hard break. Reopened, they keep the line break but carry that spelling. */
function writtenBreak(parsed: RichNode, edited: RichNode): boolean {
  return isBreak(parsed) && isNewline(edited) &&
    (parsed.attrs.croquillHtmlBreak === '<br />' || !parsed.attrs.isInline && !parsed.attrs.croquillHtmlBreak);
}

// Only spaces and tabs (or what the writer puts in their place). Other blank characters are text.
const EDGE = '(?:[ \\t\\uFDD0-\\uFDD4]|&#x20;|&#x9;)+', LINE_START = new RegExp('^' + EDGE), LINE_END = new RegExp(EDGE + '$');

/** The content of a text block without the spaces at the edges of its lines, which Markdown drops. */
function edgeless(block: RichNode): RichNode[] {
  const nodes = block.content.content, result: RichNode[] = [];
  nodes.forEach((node, i) => {
    if (!node.isText || node.marks.length) { result.push(node); return; }
    let text = node.text!;
    if (!i || isBreak(nodes[i - 1])) text = text.replace(LINE_START, '');
    if (i === nodes.length - 1 || isBreak(nodes[i + 1])) text = text.replace(LINE_END, '');
    if (text) result.push(text === node.text ? node : node.type.schema.text(text));
  });
  return result;
}

/** The writer may have put a backslash in front of a line, so that it does not start another block. */
function guardedText(line: readonly RichNode[], at: number): string | null {
  if (at && !isNewline(line[at - 1])) return null;
  let rest = '';
  for (let i = at; i < line.length && !isNewline(line[i]); i++) rest += line[i].isText ? line[i].text : 'x';
  return guardLineStart(line[at].text!, rest, !line.slice(0, at).some(isNewline));
}

function sameText(parsed: RichNode, edited: RichNode, inCell: boolean): boolean {
  const left = edgeless(parsed), right = edgeless(edited), guards = !inCell && edited.type.name === 'paragraph';
  return left.length === right.length && left.every((node, i) => {
    const other = right[i];
    if (node.eq(other) || writtenBreak(node, other)) return true;
    return guards && node.isText && other.isText && node.sameMarkup(other) && node.text === guardedText(right, i);
  });
}

function sameBlock(a: RichNode, b: RichNode, inCell = false): boolean {
  if (a.eq(b)) return true;
  // An empty paragraph that a blank line cannot keep is written as `<br />`, which
  // `parseHtmlBreaks` reparses as a bare-break paragraph.
  if (a.type.name === 'paragraph' && isEmptyRichParagraph(b) && (isEmptyRichParagraph(a) ||
      a.childCount === 1 && isBreak(a.firstChild!) && a.firstChild!.attrs.croquillHtmlBreak === '<br />')) return true;
  // A protected block holds the blank space after it, which can follow a neighbour's edit.
  if (a.type.name === 'croquill_raw_block' && a.type === b.type && a.attrs.kind === b.attrs.kind) {
    const body = (node: RichNode) => String(node.attrs.value).replace(/[ \t\r\n]+$/, '');
    return body(a) === body(b);
  }
  if (!sameNodeMarkup(a, b)) return false;
  if (a.isTextblock) return !a.type.spec.code && sameText(a, b, inCell);
  // A heading can start a list item. The empty paragraph in front of one is not in the file.
  const skipped = a.type.name === 'list_item' && b.childCount === a.childCount + 1 && isEmptyRichParagraph(b.firstChild) &&
    a.firstChild?.type.name === 'heading' ? 1 : 0;
  if (a.childCount + skipped !== b.childCount) return false;
  inCell ||= a.type.name === 'table';
  for (let i = 0; i < a.childCount; i++) if (!sameBlock(a.child(i), b.child(i + skipped), inCell)) return false;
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
