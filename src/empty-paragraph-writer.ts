import { Fragment, type Node as RichNode } from '@milkdown/kit/prose/model';
import { ITEM_START } from './draft-marks';
import { EMPTY_PARAGRAPH_MARK as MARK, isEmptyParagraph } from './empty-paragraphs';
import { hasEquivalentMarkdownBody, hasEquivalentMarkdownStructure, parseMarkdownAst, splitFrontmatter } from './fidelity';

let marking = false;

/** While this runs, the paragraph writer (src/html-break.ts) puts a mark where an empty paragraph
 * goes. A plain write, as for copied plain text, leaves blank lines at once. The mark after the marker
 * of a list item (src/empty-list.ts) only keeps the space there while the item is written. */
export function withEmptyParagraphMarks(write: () => string): string {
  const previous = marking;
  marking = true;
  try {
    const written = write().replaceAll(ITEM_START, '');
    // A last empty paragraph is the line after the final line ending.
    const last = written.length - MARK.length - 1;
    return written.endsWith(MARK + '\n') && (last === 0 || written[last - 1] === '\n') ? written.slice(0, -1) : written;
  } finally { marking = previous; }
}
export const marksEmptyParagraphs = () => marking;

/** Spaces and tabs alone are not text to Markdown. Any other blank character is, e.g. a full-width space. */
export const isEmptyRichParagraph = (node: RichNode | null | undefined) => node?.type.name === 'paragraph' &&
  node.content.content.every(child => child.isText && !child.marks.length && /^[ \t]*$/.test(child.text!));

/** The last child that is not an empty paragraph, or -1. */
export function lastContentIndex(doc: RichNode): number {
  let index = doc.childCount - 1;
  while (index >= 0 && isEmptyRichParagraph(doc.child(index))) index--;
  return index;
}

/** The paragraphs the editor itself added for the caret after a last list, table, code block or
 * quote. Such a node stays the same object until someone types or presses Enter in it, also when
 * new text comes in front of it. */
const caretParagraphs = new WeakSet<RichNode>();
export function caretParagraph(node: RichNode): RichNode {
  caretParagraphs.add(node);
  return node;
}

/** Whether the document ends with a paragraph that is only there for the caret. */
export function takesCaretParagraph(doc: RichNode): boolean {
  const last = lastContentIndex(doc);
  return last >= 0 && last < doc.childCount - 1 &&
    (!['paragraph', 'heading'].includes(doc.child(last).type.name) || caretParagraphs.has(doc.lastChild!));
}

/** The document without that caret paragraph, which is not part of the file. `before` is the document
 * last published as `source`: a file that already ends with blank lines there needs no extra one. */
export function withoutCaretParagraph(doc: RichNode, before: RichNode, source: string): RichNode {
  if (!isEmptyRichParagraph(doc.lastChild)) return doc;
  let known = false;
  if (isEmptyRichParagraph(before.lastChild) && lastContentIndex(before) >= 0) {
    const nodes = parseMarkdownAst(splitFrontmatter(source).body).children;
    let written = 0;
    while (written < nodes.length && isEmptyParagraph(nodes[nodes.length - 1 - written])) written++;
    known = written === before.childCount - 1 - lastContentIndex(before);
    if (!known) caretParagraph(before.lastChild!);
  }
  if (!takesCaretParagraph(doc)) return doc;
  // One that is in the file stays there as long as nobody touches it, also when the text above it is a list
  // now. A protected block would take in its blank line.
  const isSame = doc.lastChild === before.lastChild && doc.child(lastContentIndex(doc)).type.name !== 'croquill_raw_block';
  if (known && (isSame || takesCaretParagraph(before) && !caretParagraphs.has(doc.lastChild!))) return doc;
  caretParagraph(doc.lastChild!);
  return doc.copy(Fragment.fromArray(doc.content.content.slice(0, -1)));
}

type Spelling = 'blank' | 'break' | 'mark';

function spell(text: string, choose: (index: number) => Spelling, eol: string): string {
  const parts = text.split(MARK);
  return parts.slice(1).reduce((written, part, index) => {
    const spelling = choose(index);
    if (spelling === 'mark') return written + MARK + part;
    // A tag at the very end is a line of its own.
    if (spelling === 'break') return written + '<br />' + (part || (index < parts.length - 2 ? '' : eol));
    // A blank line keeps the quote markers in front of it, without spaces at its end.
    let end = written.length;
    while (written[end - 1] === ' ' || written[end - 1] === '\t') end--;
    return written.slice(0, end) + part;
  }, parts[0]);
}

/** Marks whose blank line would read back differently (e.g. between two lists, which become one).
 * Each is tried in its own top-level block together with the nearest blocks on both sides. */
function marksNeedingTag(text: string, eol: string): Set<number> {
  const { prefix, body } = splitFrontmatter(text), tags = new Set<number>();
  const nodes = parseMarkdownAst(body).children;
  const start = (i: number) => nodes[i].position!.start.offset!, end = (i: number) => nodes[i].position!.end.offset!;
  let node = 0, count = 0, window: { from: number; to: number; first: number; chosen: Map<number, Spelling> } | undefined;
  for (let at = body.indexOf(MARK); at >= 0; at = body.indexOf(MARK, at + 1), count++) {
    while (node < nodes.length - 1 && end(node) <= at) node++;
    let left = node - 1, right = node + 1;
    while (left >= 0 && isEmptyParagraph(nodes[left])) left--;
    while (right < nodes.length && isEmptyParagraph(nodes[right])) right++;
    const from = left < 0 ? 0 : Math.max(body.lastIndexOf('\n', start(left) - 1), body.lastIndexOf('\r', start(left) - 1)) + 1;
    const to = right < nodes.length ? end(right) : body.length;
    if (window?.from !== from || window.to !== to) {
      window = { from, to, first: count - (body.slice(from, at).split(MARK).length - 1), chosen: new Map() };
    }
    const { first, chosen } = window, source = body.slice(from, to);
    const attempt = (own: Spelling) => spell(source, i => first + i === count ? own : chosen.get(first + i) ?? 'mark', eol);
    // Metadata takes in the blank lines after it, so the first block is tried together with it.
    const same = left < 0 ? hasEquivalentMarkdownStructure(prefix + attempt('mark'), prefix + attempt('blank'))
      : hasEquivalentMarkdownBody(attempt('mark'), attempt('blank'));
    chosen.set(count, same ? 'blank' : 'break');
    if (!same) tags.add(count);
  }
  return tags;
}

/** Turn the marks of a written document into blank lines, as official Typora writes empty paragraphs.
 * The result must read back with the structure of `reference`; `accept` compares it with the editor.
 * Only a mark that does not come back as an empty paragraph keeps the visible `<br />`. */
export function settleEmptyParagraphs(text: string, reference: string, eol: string, accept: (markdown: string) => boolean): string | null {
  // An empty paragraph saved as `<br />` earlier keeps that line, where `reference` has a mark.
  const same = (candidate: string, structure: string) => hasEquivalentMarkdownStructure(candidate, structure, true);
  const passes = (candidate: string, structure: string) => same(candidate, structure) && accept(candidate);
  const blank = spell(text, () => 'blank', eol);
  if (passes(blank, reference)) return blank;
  if (blank === text || !same(text, reference)) return null;
  const tags = marksNeedingTag(text, eol);
  const mixed = spell(text, i => tags.has(i) ? 'break' : 'blank', eol);
  if (tags.size && passes(mixed, spell(text, i => tags.has(i) ? 'break' : 'mark', eol))) return mixed;
  // The spelling that always reads back: a `<br />` line for each empty paragraph.
  const tagged = spell(text, () => 'break', eol);
  return accept(tagged) ? tagged : null;
}

/** A freshly written document. When it differs from the editor in some other place, blank lines are
 * still judged by structure alone. */
export function settleWritten(text: string, eol: string, accept: (markdown: string) => boolean): string {
  return settleEmptyParagraphs(text, text, eol, accept) ?? settleEmptyParagraphs(text, text, eol, () => true)!;
}
