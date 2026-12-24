import { Fragment, type Node as RichNode } from '@milkdown/kit/prose/model';
import type { RootContent } from 'mdast';
import { unmarkSpaces } from './draft-marks';
import type { StandIns } from './draft-source';
import { parseMarkdownAst, preservedMarkdownBlocks, splitFrontmatter, markdownNodeSignature } from './fidelity';
import { caretParagraph, isEmptyRichParagraph, takesCaretParagraph } from './empty-paragraph-writer';
import { hasPlainExtension } from './rendered-source';
import { isUntouched, matchesType, sameDocument } from './rich-match';
import { haveSameLetters } from './same-source';
import { matchesRichDocument, needsLastEnding, tailAfter, type PreserveOptions } from './untouched-source';

interface BlockRange { from: number; to: number; blocked: boolean; origin: string | null }
/** `caret`: the last range is the editor's own paragraph at the end, which is not in the source. */
export interface BlockIndex { ranges: BlockRange[]; metadata: boolean; definitions: boolean; plainExtension: boolean; caret: boolean }

export interface BlockPlaces { ranges: { from: number; to: number }[]; caret: boolean }

/** localMarkdown moves ranges in place, so a kept index needs its own ranges. */
export const copyIndex = (index: BlockIndex): BlockIndex => ({ ...index, ranges: index.ranges.map(range => ({ ...range })) });

interface ChangedBlocks { before: RichNode; after: RichNode; first: number; oldEnd: number; newEnd: number }
let lastChange: ChangedBlocks | undefined;

/** The top-level blocks that differ: `first` up to `oldEnd` before the edit, up to `newEnd` after it.
 * One publish asks for them twice, so the last answer is kept. */
export function changedBlocks(before: RichNode, after: RichNode): ChangedBlocks {
  if (lastChange?.before === before && lastChange.after === after) return lastChange;
  let first = 0, oldEnd = before.childCount, newEnd = after.childCount;
  while (first < oldEnd && first < newEnd && isUntouched(before.child(first), after.child(first))) first++;
  while (first < oldEnd && first < newEnd && isUntouched(before.child(oldEnd - 1), after.child(newEnd - 1))) { oldEnd--; newEnd--; }
  return lastChange = { before, after, first, oldEnd, newEnd };
}

/** How far two documents are apart: the number of blocks that differ, and a bit more when one has more blocks than
 * the other. With as many of them, `changed` has the places. A block can be a new node and still be equal to an
 * earlier one, as after undo, or as a heading with another ID: `reuse` is `after` with the earlier ones in their
 * place. All empty paragraphs are equal, so one of them is only known by its place, when no block was added or
 * removed. */
export function compareBlocks(before: RichNode, after: RichNode): { distance: number; changed: number[] | null; reuse(): RichNode } {
  const { first, oldEnd, newEnd } = changedBlocks(before, after), shift = oldEnd - newEnd, found = new Map<number, number>();
  for (let at = first; at < oldEnd; at++) {
    // The same place, counted from the start of the change or from its end.
    const i = [at, at - shift].find(i => i >= first && i < newEnd && !found.has(i) && sameDocument(before.child(at), after.child(i)));
    if (i !== undefined) found.set(i, at);
  }
  const changed = shift ? null : Array.from({ length: newEnd - first }, (_, k) => first + k).filter(i => !found.has(i));
  return { distance: Math.max(oldEnd, newEnd) - first - found.size + (shift ? 0.5 : 0), changed, reuse: () => {
    const blocks = after.content.content.map((block, i) => {
      const at = i < first ? i : i >= newEnd ? i + shift : shift && isEmptyRichParagraph(block) ? undefined : found.get(i);
      return at === undefined ? block : before.child(at);
    });
    return blocks.some((block, i) => block !== after.child(i)) ? after.copy(Fragment.fromArray(blocks)) : after;
  } };
}

/** The old block that a changed block `i` was, or was a part of: one that shares some content with it, or
 * else the one with the same place among those of its kind. */
export function oldBlock(before: RichNode, after: RichNode, i: number): number | undefined {
  const { first, oldEnd } = changedBlocks(before, after), block = after.child(i), same: number[] = [];
  const parts = (node: RichNode) => node.content.content.flatMap(child => [child, ...child.content.content]);
  for (let at = first; at < oldEnd; at++) if (before.child(at).type === block.type) same.push(at);
  const own = new Set(parts(block));
  let rank = 0;
  for (let k = first; k < i; k++) if (after.child(k).type === block.type) rank++;
  return same.find(at => parts(before.child(at)).some(part => own.has(part))) ?? same[Math.min(rank, same.length - 1)];
}

/** Whether an edit did more than change the text of blocks: it added, removed or converted one, or
 * filled or emptied a paragraph. */
export function blocksChanged(before: RichNode, after: RichNode): boolean {
  const { first, oldEnd, newEnd } = changedBlocks(before, after);
  const shape = (node: RichNode): string => node.type.name +
    (node.isTextblock ? isEmptyRichParagraph(node) ? '()' : '' : '(' + node.content.content.map(shape).join() + ')');
  const shapes = (doc: RichNode, to: number) => doc.content.content.slice(first, to).map(shape).join();
  return shapes(before, oldEnd) !== shapes(after, newEnd);
}

function hasDefinitions(node: { type: string; children?: readonly RootContent[] }): boolean {
  return node.type === 'definition' || node.type === 'footnoteDefinition' || !!node.children?.some(hasDefinitions);
}

/** Offsets are UTF-16 source offsets, so slicing never transcodes BOM, CRLF or Unicode. `raw` is the
 * writer's draft and `doc` the document that belongs to it (src/draft-source.ts). `withBroken`: there is no
 * draft, and a block of text can be one that a parser protects, e.g. for half a tag in it. */
export function indexMarkdown(raw: string, doc: RichNode, withBroken = false): BlockIndex | null {
  const { prefix, body } = splitFrontmatter(raw), nodes = parseMarkdownAst(body).children;
  const protectedBlocks = preservedMarkdownBlocks(body);
  const ranges: BlockRange[] = [];
  let p = 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i], start = node.position?.start.offset;
    let end = node.position?.end.offset;
    const rich = doc.maybeChild(ranges.length);
    if (start == null || end == null || !rich) return null;
    const protectedBlock = protectedBlocks[p];
    const opaque = protectedBlock?.from === start;
    if (opaque) {
      while (i + 1 < nodes.length && nodes[i + 1].position!.start.offset! < protectedBlock.to) i++;
      end = nodes[i].position!.end.offset!;
      p++;
      if (rich.type.name !== 'croquill_raw_block' && !(withBroken && haveSameLetters(rich.textContent, body.slice(start, end)))) return null;
    } else if (!matchesType(node, rich)) return null;
    const blocked = opaque || node.type === 'html' || hasDefinitions(node) || rich.type.name === 'croquill_toc';
    ranges.push({ from: prefix.length + start, to: prefix.length + end, origin: body.slice(start, end), blocked });
  }
  const caret = doc.childCount === ranges.length + 1 && isEmptyRichParagraph(doc.lastChild);
  if (caret) {
    caretParagraph(doc.lastChild!);
    ranges.push({ from: raw.length, to: raw.length, origin: '', blocked: true });
  }
  if (ranges.length !== doc.childCount) return null;
  return { ranges, metadata: !!prefix.replace('\uFEFF', ''), definitions: nodes.some(hasDefinitions), plainExtension: hasPlainExtension(raw), caret };
}

/** The index of a draft that a parser does not divide into the blocks of the editor. It is known from
 * writing them where they are: `places`, of which the last one can be the editor's own paragraph. */
export function indexBlocks(raw: string, doc: RichNode, { ranges, caret }: BlockPlaces): BlockIndex {
  const { prefix, body } = splitFrontmatter(raw);
  return {
    ranges: ranges.map((range, i) => ({ ...range, origin: null, blocked: !supported.has(doc.child(i).type.name) })), caret,
    metadata: !!prefix.replace('\uFEFF', ''), definitions: parseMarkdownAst(body).children.some(hasDefinitions), plainExtension: hasPlainExtension(raw),
  };
}

export interface BlockWriter {
  /** Markdown of the changed blocks that keeps the spelling of `old`, their present source. */
  serialize(before: RichNode, after: RichNode, old: string, origin: string, plainExtension: boolean): string;
  parse(source: string): RichNode;
  /** Whether a block comes back from its own fresh Markdown. */
  readsBack(block: RichNode): boolean;
  /** `text` for a block that cannot be read back, or a fresh one if `text` has not all of its letters. */
  whole(text: string, block: RichNode): string;
  standIns: StandIns;
}
const supported = new Set(['paragraph', 'heading', 'table', 'bullet_list', 'ordered_list', 'blockquote', 'croquill_alert', 'code_block', 'math_block']);

export function fragment(doc: RichNode, from: number, to: number): RichNode {
  return doc.copy(Fragment.fromArray(Array.from({ length: to - from }, (_, i) => doc.child(from + i))));
}

const trailingSpace = (text: string) => /[ \t\r\n]*$/.exec(text)![0];

/** A protected block holds its own source, so an edit of it needs no writing. Its source can be
 * unfinished while someone edits it, e.g. `<pre>` without its end tag. All blocks after it are then
 * part of the same HTML to a parser, so a stand-in takes its place in the draft. */
function editedProtectedBlock(index: BlockIndex, draft: string, after: RichNode, block: { old: RichNode; at: number }, writer: BlockWriter): string | null {
  const { ranges } = index, { at } = block, range = ranges[at], next = ranges[at + 1], edited = after.child(at), { standIns } = writer;
  const bodyOf = (value: string) => value.slice(0, value.length - trailingSpace(value).length);
  const until = next ? next.from : draft.length, present = standIns.expand(draft.slice(range.from, range.to)) + draft.slice(range.to, until);
  // A pasted block can have other line endings than the file, where it got those of the file.
  const isConverted = !present.startsWith(bodyOf(String(block.old.attrs.value))), eol = /\r\n|\r|\n/.exec(draft)?.[0];
  const value = isConverted && eol ? String(edited.attrs.value).replace(/\r\n|\r|\n/g, eol) : String(edited.attrs.value), body = bodyOf(value);
  if (!body) return null;
  // The lines after the block belong to its value. They stay as they are now unless the edit changed them.
  const tail = trailingSpace(trailingSpace(value) === trailingSpace(String(block.old.attrs.value)) ? present : value);
  const left = Math.max(0, at - 1), right = Math.min(after.childCount, at + 2);
  const reads = (text: string) => {
    try {
      return matchesRichDocument(writer.parse(draft.slice(ranges[left].from, range.from) + text + draft.slice(until, ranges[right - 1].to)),
        fragment(standIns.apply(after), left, right));
    } catch { return false; }
  };
  let text = body, gap = tail, blocked = true;
  if (!reads(body + tail)) {
    // Further blank lines would be empty paragraphs after a stand-in.
    gap = new RegExp(`(?:(?:\\r\\n|\\r|\\n)[ \\t]*){0,${next && next.from < next.to ? 2 : 1}}$`).exec(tail)![0];
    text = standIns.add(edited, body + tail.slice(0, tail.length - gap.length));
    blocked = false;
    if (!reads(text + gap)) return null;
  }
  const delta = text.length + gap.length - (until - range.from);
  for (let i = at + 1; i < ranges.length; i++) { ranges[i].from += delta; ranges[i].to += delta; }
  ranges[at] = { from: range.from, to: range.from + text.length, blocked, origin: range.origin };
  return draft.slice(0, range.from) + text + gap + draft.slice(until);
}

/** Only publish after the fragment and both separators survive Markdown parsing in context.
 * `raw` is the draft; the index moves along with the result. */
export function localMarkdown(index: BlockIndex, raw: string, before: RichNode, after: RichNode,
  writer: BlockWriter, options: PreserveOptions = {}): string | null {
  const { ranges } = index, { standIns } = writer;
  let { first, oldEnd, newEnd } = changedBlocks(before, after);
  if (oldEnd === first + 1 && newEnd === oldEnd && [before, after].every(doc => doc.child(first).type.name === 'croquill_raw_block')) {
    return editedProtectedBlock(index, raw, after, { old: before.child(first), at: first }, writer);
  }
  const onlyEmpty = (doc: RichNode, to: number) => {
    for (let i = first; i < to; i++) if (!isEmptyRichParagraph(doc.child(i))) return false;
    return true;
  };
  // Blank lines alone say nothing about the paragraphs they stand for. Take in the block before
  // them, or the one after them at the start of the document.
  if (first < newEnd || first < oldEnd && onlyEmpty(before, oldEnd)) {
    while (first > 0 && onlyEmpty(after, newEnd)) first--;
    while (oldEnd < before.childCount && newEnd < after.childCount && onlyEmpty(after, newEnd)) { oldEnd++; newEnd++; }
  }
  if (first === oldEnd || first === newEnd || (index.metadata && first === 0)) return null;
  // The editor's own paragraph for the caret at the end is not part of the file.
  if (oldEnd === before.childCount && (takesCaretParagraph(before) || takesCaretParagraph(after))) return null;
  let left = Math.max(0, first - 1), right = Math.min(ranges.length, oldEnd + 1);
  if (ranges.slice(left, right).some(range => range.blocked)) return null;
  // Blank lines alone do not keep two lists apart. The window goes on to the next block with content.
  while (left > 0 && isEmptyRichParagraph(before.child(left)) && !ranges[left - 1].blocked) left--;
  while (right > oldEnd && right < ranges.length && isEmptyRichParagraph(before.child(right - 1)) && !ranges[right].blocked) right++;
  const oldDoc = fragment(before, first, oldEnd), newDoc = fragment(after, first, newEnd);
  for (const doc of [oldDoc, newDoc]) for (let i = 0; i < doc.childCount; i++) {
    const block = doc.child(i);
    if (!supported.has(block.type.name) || !block.content.size && !isEmptyRichParagraph(block)) return null;
  }
  const start = ranges[first].from, end = ranges[oldEnd - 1].to;
  const old = standIns.expand(raw.slice(start, end));
  // The full writer can restore original table/list spellings on subsequent edits.
  // A multi-block edit without a contiguous original slice uses that writer. Paragraphs have no
  // such spelling: their current source is all there is to keep.
  if (oldEnd - first > 1 && ranges.slice(first, oldEnd).some((r, i) =>
    before.child(first + i).type.name !== 'paragraph' && r.origin !== raw.slice(r.from, r.to))) return null;
  let origin = oldEnd === first + 1 ? ranges[first].origin : old;
  // Newly split or replaced blocks can lack an opening counterpart. The text of a paragraph or a
  // heading is its own source, so none of the opening-source restorers apply to it.
  if (origin === null && newDoc.content.content.every(block => ['paragraph', 'heading'].includes(block.type.name))) origin = '';
  // After the whole document was written, the opening source of an edited block is not known any more.
  origin ??= old;
  if (splitFrontmatter(old).prefix || splitFrontmatter(origin).prefix) return null;
  // Spaces on a blank line go away with the paragraph they stand for.
  let written = writer.serialize(oldDoc, newDoc, /[^ \t\r\n]/.test(old) ? old : '', origin, index.plainExtension);
  const reads = () => {
    if (parseMarkdownAst(written).children.length !== newDoc.childCount || preservedMarkdownBlocks(written).length) return false;
    try { return matchesRichDocument(writer.parse(written), standIns.apply(newDoc)); } catch { return false; }
  };
  if (!reads()) {
    // A block that its own fresh Markdown does not bring back either gets a stand-in. All others
    // are still checked.
    const parsed = parseMarkdownAst(written).children, whole = newDoc.childCount === 1;
    if (!whole && parsed.length !== newDoc.childCount) return null;
    let result = '', done = 0;
    for (let i = 0; i < newDoc.childCount; i++) {
      const block = newDoc.child(i);
      if (!standIns.has(block) && writer.readsBack(block)) continue;
      const from = whole ? 0 : parsed[i].position!.start.offset!;
      const to = whole ? written.length - trailingSpace(written).length : parsed[i].position!.end.offset!;
      result += written.slice(done, from) + standIns.add(block, writer.whole(written.slice(from, to), block));
      done = to;
    }
    written = result + written.slice(done);
    if (!done || !reads()) return null;
  }
  const nodes = parseMarkdownAst(written).children;
  if (nodes.some(hasDefinitions)) return null;
  // A block that only came along with its neighbour keeps every byte.
  for (let i = 0; i < newDoc.childCount; i++) {
    const at = oldDoc.content.content.indexOf(newDoc.child(i)), range = ranges[first + at];
    if (at >= 0 && written.slice(nodes[i].position!.start.offset!, nodes[i].position!.end.offset!) !== raw.slice(range.from, range.to)) return null;
  }
  // The writer appends a newline. Only replace the blocks themselves, never their surrounding whitespace.
  const writtenEnd = nodes.at(-1)?.position?.end.offset;
  if (writtenEnd == null || nodes[0].position?.start.offset !== 0 || /[^ \t\r\n]/.test(written.slice(writtenEnd))) return null;
  const text = written.slice(0, writtenEnd);
  if ((first === 0 && /^(?:---|\+\+\+)(?:\s|$)/.test(text)) || (index.definitions && /\[/.test(old + text))) return null;
  const previousType = first > 0 && before.child(first - 1).type.name;
  const firstText = unmarkSpaces(newDoc.firstChild?.textContent || '');
  if ((previousType === 'table' && /^\s*\|/.test(firstText)) ||
      ((previousType === 'bullet_list' || previousType === 'ordered_list') && /^\s*[-+*]\s/.test(firstText))) return null;

  // Include indentation before the first node and trailing spaces after the last.
  // Either can affect Markdown parsing at the edge of a verification window.
  // At the start and end of the document the blank lines there count too.
  const leftStart = ranges[left].from, rightEnd = ranges[right - 1].to;
  let windowStart = leftStart;
  while (windowStart > 0 && (raw[windowStart - 1] === ' ' || raw[windowStart - 1] === '\t')) windowStart--;
  if (left === 0) windowStart = splitFrontmatter(raw).prefix.length;
  const windowEnd = right === ranges.length ? raw.length : rightEnd + (/^[ \t]*/.exec(raw.slice(rightEnd))![0].length);
  const eol = /\r\n|\r|\n/.exec(raw)?.[0], emptied = isEmptyRichParagraph(after.lastChild);
  let rest = oldEnd < before.childCount ? raw.slice(end) : tailAfter(raw.slice(end), isEmptyRichParagraph(before.lastChild), emptied, options, eol);
  if (!rest && !emptied && needsLastEnding(text, options)) rest = eol!;
  const oldWindow = raw.slice(windowStart, windowEnd);
  const window = raw.slice(windowStart, start) + text + (right === ranges.length ? rest : rest.slice(0, windowEnd - end));
  const previous = parseMarkdownAst(oldWindow).children, current = parseMarkdownAst(window).children;
  if (previous.length !== right - left || current.length !== previous.length + newEnd - oldEnd) return null;
  if (index.definitions && /\[/.test(oldWindow + window)) return null;
  if (previous.some((node, i) => node.position!.start.offset !== ranges[left + i].from - windowStart ||
      node.position!.end.offset !== ranges[left + i].to - windowStart)) return null;
  const delta = text.length - (end - start);
  for (const [i, node] of current.entries()) {
    const changed = i >= first - left && i < newEnd - left;
    const other = changed ? nodes[i + left - first] : previous[i < first - left ? i : i + oldEnd - newEnd];
    const shift = changed ? start - windowStart : i < first - left ? 0 : delta;
    if (node.position!.start.offset !== other.position!.start.offset! + shift ||
        node.position!.end.offset !== other.position!.end.offset! + shift ||
        markdownNodeSignature(node, window) !== markdownNodeSignature(other, changed ? written : oldWindow)) return null;
  }
  // Enter at the end or start of a block leaves that block as it was.
  const keptOrigin = (i: number): string | null => {
    const block = newDoc.child(i), last = i - newDoc.childCount + oldDoc.childCount;
    if (isEmptyRichParagraph(block)) return '';
    return i < oldDoc.childCount && block.eq(oldDoc.child(i)) ? ranges[first + i].origin :
      last >= 0 && block.eq(oldDoc.child(last)) ? ranges[first + last].origin : null;
  };
  const replacement = nodes.map((node, i) => {
    const from = node.position!.start.offset!, to = node.position!.end.offset!;
    return { from: start + from, to: start + to, blocked: false,
      origin: nodes.length === oldEnd - first ? ranges[first + i].origin : keptOrigin(i) };
  });
  for (let i = oldEnd; i < ranges.length; i++) { ranges[i].from += delta; ranges[i].to += delta; }
  ranges.splice(first, oldEnd - first, ...replacement);
  const result = raw.slice(0, start) + text + rest;
  index.plainExtension = hasPlainExtension(result);
  return result;
}
