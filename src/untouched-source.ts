import type { Node as RichNode } from '@milkdown/kit/prose/model';
import { alertTypeOf } from './alert-types';
import { STAND_IN } from './draft-marks';
import { isEmptyRichParagraph, settleEmptyParagraphs } from './empty-paragraph-writer';
import { EMPTY_PARAGRAPH_MARK, isEmptyParagraph } from './empty-paragraphs';
import { hasEquivalentMarkdownStructure, markdownNodeSignature, parseMarkdownAst, splitFrontmatter } from './fidelity';
import { guardLineStart, headingContentRange } from './inline-source';
import { insertedItemNumbers, numberLike, orderedMarker } from './list-enter';
import { preservedBlocksOf } from './preserved-blocks';
import { isUntouched, matchesType, showsMarker } from './rich-match';
import { isInlineNode, sameSource, withLineEnding } from './same-source';
export { matchesRichDocument } from './rich-match';

interface SourceNode {
  type: string;
  value?: string;
  ordered?: boolean | null;
  checked?: boolean | null;
  start?: number | null;
  depth?: number;
  children?: SourceNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

export interface PreserveOptions {
  /** Number items newly inserted into ordered lists by the list's own style (Enter in a list). */
  numberInsertedListItems?: boolean;
  /** The file's line ending, for a part of it that has none of its own. */
  lineEnding?: string;
  /** The whole file, for the other line endings it has. */
  file?: string;
  /** Whether the opened file ended with a line ending. Undefined for an empty file. */
  finalLineEnding?: boolean;
  /** The source that a changed block had when it was the same as now, as after undo. `present` is the one it
   * has before the edit, if the block was there. */
  recall?: (block: RichNode, present?: string) => string | undefined;
}

const start = (node: SourceNode) => node.position!.start.offset!;
const end = (node: SourceNode) => node.position!.end.offset!;
const slice = (text: string, node: SourceNode) => text.slice(start(node), end(node));
const newline = /\r\n|\r|\n/;

/** A heading without its fences or underline. */
const textOf = (node: SourceNode): SourceNode =>
  ({ ...node, position: { start: node.children![0].position!.start, end: node.children!.at(-1)!.position!.end } });

/** A list item's bullet (`-`, `*`, `+`) or the delimiter after its number (`.`, `)`). */
export function markerCharacter(item: string): string | null {
  const match = /^(?:([-*+])|\d{1,9}([.)]))(?=[ \t\r\n]|$)/.exec(item);
  return match ? match[1] ?? match[2] : null;
}

function withMarkerCharacter(item: string, mark: string): string {
  return /[.)]/.test(mark)
    ? item.replace(/^(\d{1,9})[.)](?=[ \t\r\n]|$)/, `$1${mark}`)
    : item.replace(/^[-*+](?=[ \t\r\n]|$)/, mark);
}

/** The source of a list with another marker character in front of its items. */
function markItems(list: SourceNode, body: string, mark: string): string {
  let result = '', done = start(list);
  for (const item of list.children!) {
    const digits = /^\d*/.exec(body.slice(start(item), end(item)))![0];
    result += body.slice(done, start(item)) + digits + mark;
    done = start(item) + digits.length + 1;
  }
  return result + body.slice(done, end(list));
}

/** The same for a text that starts with a list. */
export function withListMarker(text: string, mark: string): string {
  const list = parseMarkdownAst(text).children[0] as SourceNode | undefined;
  return list?.type === 'list' ? text.slice(0, start(list)) + markItems(list, text, mark) + text.slice(end(list)) : text;
}

/** Match unchanged siblings first, then pair replacements between those anchors.
 * Rich node identity distinguishes insertion/deletion among identically worded blocks;
 * within an unmatched gap, source signatures re-anchor split-recreated siblings past inserted breaks.
 * `blank` tells which old and new siblings are empty paragraphs, so an inserted or removed one does
 * not shift the pairs of the blocks around it. All empty paragraphs have the same signature: a new one
 * would claim any later old one and cut off the blocks in between, so only node identity anchors them. */
function correspondence(oldKeys: unknown[], newKeys: unknown[], fallbackOld?: unknown[], fallbackNew?: unknown[],
  blank?: { old: Blank[]; next: Blank[] }): (number | undefined)[] {
  const positions = new Map<unknown, number[]>(), bySignature = !fallbackOld || !fallbackNew;
  if (bySignature) {
    // What is the same up to the edit and after it comes first. Among equal siblings or lines, such as
    // blank lines, the first one found could be another one.
    const most = Math.min(oldKeys.length, newKeys.length);
    let head = 0, tail = 0;
    while (head < most && oldKeys[head] === newKeys[head]) head++;
    while (tail < most - head && oldKeys[oldKeys.length - 1 - tail] === newKeys[newKeys.length - 1 - tail]) tail++;
    if (head || tail) {
      const oldEnd = oldKeys.length - tail, newEnd = newKeys.length - tail;
      const between = correspondence(oldKeys.slice(head, oldEnd), newKeys.slice(head, newEnd), undefined, undefined,
        blank && { old: blank.old.slice(head, oldEnd), next: blank.next.slice(head, newEnd) });
      return Array.from(newKeys, (_, i) => i < head ? i : i >= newEnd ? i - newEnd + oldEnd : between[i - head] === undefined ? undefined : between[i - head]! + head);
    }
  }
  for (let i = oldKeys.length - 1; i >= 0; i--) {
    if (bySignature && blank?.old[i] === 'line') continue;
    const queue = positions.get(oldKeys[i]);
    if (queue) queue.push(i);
    else positions.set(oldKeys[i], [i]);
  }
  const result = new Array<number | undefined>(newKeys.length);
  let left = 0, right = 0;
  for (let i = 0; i <= newKeys.length; i++) {
    const queue = bySignature && blank?.next[i] === 'line' ? undefined : positions.get(newKeys[i]);
    while (queue?.length && queue.at(-1)! < left) queue.pop();
    const anchor = i === newKeys.length ? oldKeys.length : queue?.pop();
    if (anchor === undefined) continue;
    const sides = blank && { old: blank.old.slice(left, anchor), next: blank.next.slice(right, i) };
    if (fallbackOld && fallbackNew && anchor > left && i > right) {
      const sub = correspondence(fallbackOld.slice(left, anchor), fallbackNew.slice(right, i), undefined, undefined, sides);
      for (let j = 0; j < sub.length; j++) if (sub[j] !== undefined) result[right + j] = left + sub[j]!;
    } else if (sides && (sides.old.some(Boolean) || sides.next.some(Boolean))) {
      pairByContent(sides.old, sides.next).forEach((old, j) => { if (old !== undefined) result[right + j] = left + old; });
    } else {
      for (let j = 0; j < Math.min(anchor - left, i - right); j++) result[right + j] = left + j;
    }
    if (i < newKeys.length) result[i] = anchor;
    left = anchor + 1;
    right = i + 1;
  }
  return result;
}

/** An empty paragraph: a blank line, or the `<br />` line that one was saved as. */
type Blank = 'line' | 'tag' | undefined;
const blankOf = (node: SourceNode): Blank => isEmptyParagraph(node) ? 'line' : isEmptyBreakHtml(node) ? 'tag' : undefined;

/** Pair two runs of siblings in order: as many pairs as possible that both have content, then pairs
 * of an empty paragraph with any sibling. */
function pairByContent(old: Blank[], next: Blank[]): (number | undefined)[] {
  const result = new Array<number | undefined>(next.length);
  const content = (side: Blank[]) => side.flatMap((blank, i) => blank ? [] : [i]);
  const oldContent = content(old), nextContent = content(next), pairs = Math.min(oldContent.length, nextContent.length);
  let left = 0, right = 0;
  for (let k = 0; k <= pairs; k++) {
    const oldEnd = k < pairs ? oldContent[k] : old.length, nextEnd = k < pairs ? nextContent[k] : next.length;
    for (let j = 0; j < Math.min(oldEnd - left, nextEnd - right); j++) result[right + j] = left + j;
    if (k < pairs) result[nextEnd] = oldEnd;
    left = oldEnd + 1;
    right = nextEnd + 1;
  }
  return result;
}

function joinSourceLines(lines: string[], source: string, oldIndices: (number | undefined)[], defaultEnding: string) {
  const endings = source.match(/\r\n|\r|\n/g) ?? [];
  return lines.map((line, i) => {
    if (i === lines.length - 1) return line;
    const old = oldIndices[i];
    return line + (old !== undefined && endings[old] || endings[0] || defaultEnding);
  }).join('');
}

/** Literal code and math values omit their delimiters and each line's container indent. `container` is
 * what stands in front of the block on its first line. */
function literalBlock(raw: string, oldValue: string, nextValue: string, container: string): string | null {
  const lines = raw.split(newline), before = oldValue.split(newline), after = nextValue.split(newline);
  const eol = raw.match(newline)?.[0] ?? '\n';
  const fenced = /^ {0,3}(?:\x60{3,}|~{3,}|\$\$)/.test(lines[0]);
  const first = fenced ? 1 : 0;
  const prefixes = before.map((value, i) => {
    const line = lines[first + i];
    return line !== undefined && line.endsWith(value) ? line.slice(0, line.length - value.length) : null;
  });
  if (prefixes.some(p => p === null)) return null;
  // Indented code starts behind its container. Its other lines have that in front of them, too.
  if (!fenced) prefixes[0] = container + prefixes[0];
  // A blank line has no indentation that a text in its place or next to it could take over.
  const mapping = correspondence(before, after);
  let indent = prefixes[Math.max(0, before.findIndex(Boolean))]!;
  const content = after.map((value, i) => {
    const old = mapping[i], prefix = old === undefined || value && !before[old] ? indent : prefixes[old]!;
    if (old !== undefined && before[old]) indent = prefixes[old]!;
    const line = (fenced || i ? prefix : prefix.slice(container.length)) + value;
    // A new blank line has no spaces of its own. One that was there keeps them.
    return value || old !== undefined && !before[old] ? line : line.replace(/[ \t]+$/, '');
  });
  const tail = first + before.length;
  const result = [...lines.slice(0, first), ...content, ...lines.slice(tail)];
  const indices = [...(first ? [0] : []), ...mapping.map(i => i === undefined ? undefined : first + i),
    ...lines.slice(tail).map((_, i) => tail + i)];
  return joinSourceLines(result, raw, indices, eol);
}

/** The writer protects every line that could start a block, also one that did not in its place. As long as
 * such a line starts with the same marker as before, it needs no backslash. Not for the first line of a block. */
function withoutGuard(old: string, line: string): string {
  const marker = /^(?:[-+*>]|#{1,6}|\d{1,9}[.)])/.exec(old)?.[0], guard = marker?.replace(/^\D|[.)]$/, '\\$&');
  if (!guard || !line.startsWith(guard) || guardLineStart(old, old, false) === old) return line;
  const own = marker + line.slice(guard.length);
  return own === old || showsMarker(own) ? own : line;
}

/** A text node can span soft line breaks inside quotes or indented paragraphs.
 * Its source slice contains the literal continuation prefixes; its value does not. The value does not
 * have the backslashes of the source either, so an edited line only gets the prefix of the old one.
 * The first line has nothing in front of it, whether it was the first one before or not. */
function textLines(raw: string, written: string, oldValue: string, value: string): string {
  const oldLines = raw.split(newline), newLines = written.split(newline);
  const before = oldValue.split(newline), after = value.split(newline);
  if (before.length !== oldLines.length || after.length !== newLines.length) return written;
  const map = correspondence(before, after), prefix = (line: string, i: number) => i ? /^[ \t>]*/.exec(line)![0] : '';
  const result = newLines.map((line, i) => {
    const j = map[i];
    if (j === undefined) return line;
    const own = prefix(line, i), text = line.slice(own.length);
    if (!i || !j) return own + text;
    const before = prefix(oldLines[j], j);
    return before + withoutGuard(oldLines[j].slice(before.length), text);
  });
  return joinSourceLines(result, raw, map, written.match(newline)?.[0] ?? '\n');
}

interface ParagraphLine { prefix: string; content: string; hardBreak: string; eol: string; raw: string }

function splitContinuationPrefix(line: string, quoteDepth: number): { prefix: string; body: string } {
  let i = 0;
  for (let q = 0; q < quoteDepth; q++) {
    const match = /^[ \t]*>/.exec(line.slice(i));
    if (!match) break;
    i += match[0].length;
  }
  i += /^[ \t]*/.exec(line.slice(i))?.[0].length ?? 0;
  return { prefix: line.slice(0, i), body: line.slice(i) };
}

function collectHardBreaks(node: SourceNode, src: string, breaks: Map<number, string>): void {
  if (node.type === 'break') {
    const s = node.position?.start.offset, e = node.position?.end.offset;
    if (s != null && e != null) {
      const raw = src.slice(s, e);
      if (/\r\n|\r|\n$/.test(raw)) breaks.set(e, raw.replace(/\r\n|\r|\n$/, ''));
    }
    return;
  }
  node.children?.forEach(child => collectHardBreaks(child, src, breaks));
}

function paragraphLines(node: SourceNode, src: string, quoteDepth: number): ParagraphLine[] | null {
  const pStart = node.position?.start.offset, pEnd = node.position?.end.offset;
  if (pStart == null || pEnd == null) return null;
  const firstLineStart = Math.max(src.lastIndexOf('\n', pStart - 1), src.lastIndexOf('\r', pStart - 1)) + 1;
  const breaks = new Map<number, string>();
  collectHardBreaks(node, src, breaks);
  const lines: ParagraphLine[] = [];
  const eolRe = /\r\n|\r|\n/g;
  eolRe.lastIndex = firstLineStart;
  let lineStart = firstLineStart;
  while (lineStart <= pEnd) {
    const match = eolRe.exec(src);
    const hasEol = !!match && match.index < pEnd;
    const lineEnd = hasEol ? match.index : pEnd;
    const lineEol = hasEol ? match[0] : '';
    const raw = src.slice(lineStart, lineEnd);
    const split = lines.length === 0
      ? { prefix: src.slice(firstLineStart, pStart), body: src.slice(pStart, lineEnd) }
      : splitContinuationPrefix(raw, quoteDepth);
    const br = hasEol ? (breaks.get(lineEnd + lineEol.length) ?? '') : '';
    const hardBreak = br && split.body.endsWith(br) ? br : '';
    const content = hardBreak ? split.body.slice(0, split.body.length - hardBreak.length) : split.body;
    lines.push({ prefix: split.prefix, content, hardBreak, eol: lineEol, raw });
    if (!hasEol) break;
    lineStart = lineEnd + lineEol.length;
  }
  return lines;
}

/** The same for a line with and without the backslash that only the writer needs in front of it. */
const normalizeLineContent = (line: ParagraphLine) => {
  const text = line.content.replace(/[ \t\uFDD0-\uFDD4]+$/, '');
  return guardLineStart(text, text, false);
};
/** Spaces after the last line of a paragraph are not shown in the editor. The file keeps them. */
const hiddenSpaces = (oldLine: ParagraphLine | undefined, newLine: ParagraphLine) =>
  oldLine && !oldLine.eol && !newLine.eol ? /[ \t]*$/.exec(oldLine.content)![0] : '';

/** How the hard break after a line is spelled: as before, but two spaces need text in front of them. */
const breakAfter = (line: ParagraphLine, old: string | undefined) => line.hardBreak && (line.content && old || line.hardBreak);

/** `startsBlock`: the line is the first one of its block now, and was not before. */
function sameLine(oldLine: ParagraphLine, newLine: ParagraphLine, startsBlock = false): boolean {
  if (Boolean(oldLine.hardBreak) !== Boolean(newLine.hardBreak)) return false;
  // A space at the end of a line is text, except for those that a last line has in the file only.
  const left = oldLine.eol ? oldLine.content : oldLine.content.replace(/[ \t]+$/, ''), right = newLine.content;
  if (left === right || !left || !right) return left === right;
  // The writer protects every line that could start a block, also one that did not in this place.
  if (guardLineStart(left, left, false) === right) return !startsBlock;
  const a = left + '.', b = right + '.';
  return hasEquivalentMarkdownStructure(a, b) && sameSource(parseMarkdownAst(a), parseMarkdownAst(b), a, b);
}

function quoteMarkerPrefix(oldLines: ParagraphLine[], splitIdx: number, quoteDepth: number): string | null {
  if (quoteDepth <= 0) return null;
  for (let k = Math.min(splitIdx, oldLines.length - 1); k >= 0; k--) {
    const prefix = oldLines[k].prefix;
    if (/^[ \t>]*$/.test(prefix) && (prefix.match(/>/g)?.length ?? 0) >= quoteDepth) return prefix;
  }
  return null;
}

function renderCarriedLines(
  oldTail: ParagraphLine[],
  newTail: ParagraphLine[],
  defaultPrefix: string | null,
  eol: string,
): { parts: string[]; eols: string[] } {
  const tailMap = correspondence(oldTail.map(normalizeLineContent), newTail.map(normalizeLineContent));
  const parts: string[] = [];
  const eols: string[] = [];
  for (let t = 0; t < newTail.length; t++) {
    const m = tailMap[t];
    const oldLine = m !== undefined ? oldTail[m] : undefined;
    const newLine = newTail[t];
    if (oldLine && sameLine(oldLine, newLine)) {
      parts.push(oldLine.raw);
    } else if (oldLine) {
      parts.push(oldLine.prefix + withoutGuard(oldLine.content, newLine.content) + breakAfter(newLine, oldLine.hardBreak));
    } else {
      parts.push((defaultPrefix ?? newLine.prefix) + newLine.content + newLine.hardBreak);
    }
    eols.push(oldLine?.eol || eol);
  }
  return { parts, eols };
}

function joinParts(parts: string[], eols: string[], fallbackEol: string): string {
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    out += parts[i];
    if (i < parts.length - 1) out += eols[i] || fallbackEol;
  }
  return out;
}

function renderParagraphEdit(
  oldNode: SourceNode,
  newNode: SourceNode,
  oldSrc: string,
  nextSrc: string,
  quoteDepth: number,
  eol: string,
  splitAnchor?: number,
): string | null {
  const oldLines = paragraphLines(oldNode, oldSrc, quoteDepth);
  const newLines = paragraphLines(newNode, nextSrc, quoteDepth);
  if (!oldLines?.length || !newLines?.length) return null;
  if (splitAnchor !== undefined) {
    const anchor = oldLines[splitAnchor];
    const line0 = anchor && sameLine(anchor, newLines[0], splitAnchor > 0)
      ? anchor.content + anchor.hardBreak
      : newLines[0].content + breakAfter(newLines[0], anchor?.hardBreak);
    if (newLines.length === 1) return line0;
    const carried = renderCarriedLines(oldLines.slice(splitAnchor + 1), newLines.slice(1), null, eol);
    return joinParts([line0, ...carried.parts], [anchor?.eol || eol, ...carried.eols], eol);
  }
  const map = correspondence(oldLines.map(normalizeLineContent), newLines.map(normalizeLineContent));
  const parts: string[] = [];
  const eols: string[] = [];
  let previousOld = 0; // The original line before a new one: where the caret was.
  for (let i = 0; i < newLines.length; i++) {
    const m = map[i];
    const oldLine = m !== undefined ? oldLines[m] : undefined;
    const newLine = newLines[i];
    if (m !== undefined) previousOld = m;
    if (i === 0) {
      if (oldLine && sameLine(oldLine, newLine, m! > 0)) {
        parts.push(oldLine.content + oldLine.hardBreak);
      } else {
        parts.push(newLine.content + (breakAfter(newLine, oldLine?.hardBreak || oldLines[0].hardBreak) || hiddenSpaces(oldLine, newLine)));
      }
      eols.push(oldLine?.eol || oldLines[0].eol || eol);
    } else if (oldLine && sameLine(oldLine, newLine)) {
      parts.push(oldLine.raw);
      eols.push(oldLine.eol || eol);
    } else if (oldLine) {
      parts.push(oldLine.prefix + withoutGuard(oldLine.content, newLine.content) + (breakAfter(newLine, oldLine.hardBreak) || hiddenSpaces(oldLine, newLine)));
      eols.push(oldLine.eol || eol);
    } else {
      // A new line inside a quote copies the quote markers of the line it was added after.
      const quote = quoteMarkerPrefix(oldLines, previousOld, quoteDepth);
      parts.push(quote !== null ? quote + newLine.content + newLine.hardBreak : newLine.raw);
      eols.push(eol);
    }
  }
  return joinParts(parts, eols, eol);
}

/** The checkbox at the end of the marker of a task. */
const CHECKBOX = /\[[ \txX]\][ \t]*$/;

const isEmptyBreakHtml = (node: SourceNode) => node.type === 'html' && node.value === '<br />';

/** What stands in front of an empty paragraph of a quote. When it gets a `<br />`, a second space would
 * be part of that line, and it would not be read as an empty paragraph again. */
const beforeBreakTag = (text: string) => text.replace(/(>[ \t])[ \t]+$/, '$1');

/** The quote markers of one source line, for a new line next to it. A list marker in front of them
 * becomes the indentation of the item's following lines. Those do not go in as far as the text behind a
 * checkbox, and right behind a `>` the first space is not part of the indentation: `>*` needs three. */
const quoteIndent = (prefix: string) => prefix.replace(CHECKBOX, '').replace(/>(?=[^ \t>])/g, '> ').replace(/[^ \t>]/g, ' ');

function renderSplitParagraphs(
  oldNode: SourceNode,
  newNodes: SourceNode[],
  oldSrc: string,
  nextSrc: string,
  quoteDepth: number,
  eol: string,
  containerType: string,
  containerGap: (prevRight: SourceNode, nextRight: SourceNode) => string,
  isTitle: boolean,
): string | null {
  const oldLines = paragraphLines(oldNode, oldSrc, quoteDepth);
  const allNew = newNodes.map(node => paragraphLines(node, nextSrc, quoteDepth));
  if (!oldLines?.length || allNew.some(lines => !lines?.length)) return null;
  const typedNew = allNew as ParagraphLine[][];
  const firstLines = typedNew[0];
  const splitIdx = firstLines.length - 1;
  if (splitIdx >= oldLines.length) return null;

  const lineBoundary = splitIdx + 1 < oldLines.length &&
    normalizeLineContent(firstLines[splitIdx]) === normalizeLineContent(oldLines[splitIdx]);

  const firstParts: string[] = [];
  const firstEols: string[] = [];
  for (let j = 0; j < firstLines.length; j++) {
    const oldLine = oldLines[j], newLine = firstLines[j];
    if (j === splitIdx && lineBoundary && !newLine.hardBreak) {
      firstParts.push((j === 0 ? '' : oldLine.prefix) + oldLine.content);
    } else if (j < firstLines.length - 1 && sameLine(oldLine, newLine)) {
      firstParts.push(j === 0 ? oldLine.content + oldLine.hardBreak : oldLine.raw);
    } else {
      firstParts.push((j === 0 ? newLine.content : oldLine.prefix + withoutGuard(oldLine.content, newLine.content)) + breakAfter(newLine, oldLine.hardBreak));
    }
    firstEols.push(oldLine.eol || eol);
  }
  let out = joinParts(firstParts, firstEols, eol);

  const linePrefix = quoteMarkerPrefix(oldLines, splitIdx, quoteDepth) ?? (quoteDepth > 0 ? quoteIndent(oldLines[0].prefix) : null);
  const quoteSep = linePrefix !== null ? eol + linePrefix.replace(/[ \t]+$/, '') + eol : null;

  for (let p = 1; p < typedNew.length; p++) {
    const blank = isEmptyParagraph(newNodes[p]);
    // The first line below an alert's `[!NOTE]` needs no separator to be a line of its own.
    out += blank && isTitle && p === 1 ? eol : quoteSep ?? containerGap(newNodes[p - 1], newNodes[p]);
    if (blank || isEmptyBreakHtml(newNodes[p])) {
      const prefix = quoteDepth > 0 ? linePrefix ?? typedNew[p][0].prefix : '';
      out += (containerType === 'blockquote' ? beforeBreakTag(prefix) : prefix) + (blank ? EMPTY_PARAGRAPH_MARK : '<br />');
      continue;
    }
    const lines = typedNew[p];
    if (p === typedNew.length - 1 && lineBoundary) {
      const carried0 = oldLines[splitIdx + 1];
      let prefix0 = '';
      if (quoteDepth > 0) {
        prefix0 = /^[ \t>]*$/.test(carried0.prefix) && (carried0.prefix.match(/>/g)?.length ?? 0) >= quoteDepth
          ? carried0.prefix
          : (linePrefix ?? lines[0].prefix);
      } else if (containerType === 'root') {
        prefix0 = /^ {0,3}$/.test(carried0.prefix) ? carried0.prefix : '';
      }
      const body0 = sameLine(carried0, lines[0], true)
        ? carried0.content + carried0.hardBreak
        : lines[0].content + breakAfter(lines[0], carried0.hardBreak);
      const line0 = prefix0 + body0;
      if (lines.length === 1) {
        out += line0;
      } else {
        const carried = renderCarriedLines(oldLines.slice(splitIdx + 2), lines.slice(1), linePrefix, eol);
        out += joinParts([line0, ...carried.parts], [carried0.eol || eol, ...carried.eols], eol);
      }
    } else if (p === typedNew.length - 1) {
      const prefix0 = quoteDepth > 0 ? (linePrefix ?? lines[0].prefix) : '';
      const carriedHardBreak = !firstLines[splitIdx].hardBreak ? oldLines[splitIdx].hardBreak : '';
      const line0 = prefix0 + lines[0].content + breakAfter(lines[0], carriedHardBreak);
      if (lines.length === 1) {
        out += line0;
      } else {
        const carried = renderCarriedLines(oldLines.slice(splitIdx + 1), lines.slice(1), linePrefix, eol);
        out += joinParts([line0, ...carried.parts], [oldLines[splitIdx].eol || eol, ...carried.eols], eol);
      }
    } else {
      const prefix0 = quoteDepth > 0 ? (linePrefix ?? lines[0].prefix) : '';
      const midParts = [
        prefix0 + lines[0].content + lines[0].hardBreak,
        ...lines.slice(1).map(l => (linePrefix ?? l.prefix) + l.content + l.hardBreak),
      ];
      out += midParts.join(eol);
    }
  }
  return out;
}

/** Whether the content of a list item starts on the line below its marker, after an empty paragraph. */
const startsBelow = (item: SourceNode, text: string) =>
  !item.children?.length || newline.test(text.slice(start(item), start(item.children[0])));

/** A list item's marker with its checkbox and the spaces after it. */
function itemMarker(item: SourceNode, text: string): string {
  const head = text.slice(start(item), item.children?.length ? start(item.children[0]) : end(item)), line = head.split(newline)[0];
  return line === head ? head : line.replace(/[ \t]*$/, ' ');
}

/** The same marker for an item that has another checkbox than `item`, or none. */
function markerFor(checked: SourceNode['checked'], item: SourceNode, text: string): string {
  const marker = itemMarker(item, text);
  return (checked ?? null) === (item.checked ?? null) ? marker : marker.replace(CHECKBOX, '') + (checked == null ? '' : `[${checked ? 'x' : ' '}] `);
}

/** A list that starts with an empty item, or with another number than 1, cannot interrupt a paragraph.
 * A `<br />` on a line of its own goes on until a blank line, and text right below a table is one more row. */
function needsBlankLine(above: SourceNode, list: SourceNode, text: string): boolean {
  if (isEmptyBreakHtml(above) || above.type === 'table' && list.type === 'paragraph') return true;
  return list.type === 'list' && !!list.children?.length && (startsBelow(list.children[0], text) || !!list.ordered && list.start !== 1) &&
    above.type === 'paragraph' && !!above.children?.length;
}

/** Whether a block right below another one, without a blank line, can become part of it or change what
 * it is. `spellings` are the ways its source can start here. */
function joinsAbove(above: SourceNode, below: SourceNode, spellings: string[]): boolean {
  if (['heading', 'thematicBreak', 'code', 'math'].includes(above.type)) return false;
  if (['html', 'croquillRawBlock', 'definition'].includes(above.type)) return true;
  switch (below.type) {
    case 'heading': return spellings.some(text => !text.startsWith('#')); // Underlined.
    case 'thematicBreak': return spellings.some(text => text.startsWith('-')); // It would underline the text above.
    case 'code': return spellings.some(text => !/^(?:\x60{3}|~{3})/.test(text)); // Indented.
    case 'table': return above.type !== 'paragraph';
    case 'blockquote': return above.type === 'blockquote';
    case 'list': case 'math': return false;
    default: return true;
  }
}

/** The columns that the spaces and tabs at the start of a text take. */
export const columnsOf = (text: string) => [.../^[ \t]*/.exec(text)![0]].reduce((column, char) => char === '\t' ? column - column % 4 + 4 : column + 1, 0);

/** A block below a list belongs to its last item when it is indented as far as the text of that item.
 * More spaces after the marker of the item keep a block with `columns` of indentation out of it. */
export function indentPast(list: string, columns: number): string {
  const node = parseMarkdownAst(list).children.at(-1) as SourceNode | undefined, last = node?.type === 'list' ? node.children!.at(-1)! : undefined;
  if (!last) return list;
  const from = start(last), column = from - Math.max(list.lastIndexOf('\n', from - 1), list.lastIndexOf('\r', from - 1)) - 1;
  const [head, marker, spaces] = /^([-*+]|\d{1,9}[.)])( {1,4})(?=[^ \t\r\n])/.exec(list.slice(from)) ?? [];
  if (!head) return list;
  const missing = columns + 1 - column - head.length, pad = ' '.repeat(Math.max(0, missing)), text = ' '.repeat(column + head.length);
  if (!pad || spaces.length + missing > 4) return list;
  const lines = list.slice(from + head.length).split(/(\r\n|\r|\n)/);
  return list.slice(0, from) + marker + spaces + pad + lines.map((line, i) => i && line.startsWith(text) ? pad + line : line).join('');
}

/** The text of a task starts behind its checkbox. The parser has it start at the checkbox when a tag, a
 * link or something in bold comes first. */
function behindCheckboxes(node: SourceNode): SourceNode {
  if (!node.children?.length || !['root', 'list', 'listItem', 'blockquote', 'footnoteDefinition'].includes(node.type)) return node;
  const children = node.children.map(behindCheckboxes), text = children[0], from = text.children?.[0]?.position?.start;
  if (node.type === 'listItem' && node.checked != null && text.type === 'paragraph' && from?.offset != null && from.offset > start(text)) {
    children[0] = { ...text, position: { start: from, end: text.position!.end } };
  }
  return children.some((child, i) => child !== node.children![i]) ? { ...node, children } : node;
}

/** The top-level blocks as the editor has them. A protected block across blank lines, such as
 * `<details>`, is one block there and several nodes here. */
function editorBlocks(root: SourceNode, body: string): SourceNode {
  const tree = behindCheckboxes(root), nodes = tree.children!, children: SourceNode[] = [];
  let i = 0;
  for (const block of preservedBlocksOf(root as { children: SourceNode[] }, body)) {
    while (i < nodes.length && start(nodes[i]) < block.from) children.push(nodes[i++]);
    const first = i;
    while (i < nodes.length && start(nodes[i]) < block.to) i++;
    if (i - first < 2) { children.push(...nodes.slice(first, i)); continue; }
    const position = { start: nodes[first].position!.start, end: nodes[i - 1].position!.end };
    children.push({ type: 'croquillRawBlock', value: body.slice(position.start.offset, position.end.offset), position });
  }
  return children.length ? { ...tree, children: [...children, ...nodes.slice(i)] } : tree;
}

/** Whether each source node can be that of the editor block in the same place. Equal numbers do not tell:
 * a protected list next to another list is a block of its own in the editor, and both are one list in the
 * source, but there can be one more blank line in it. `titled`: the first block is the title of an alert. */
const areSameKinds = (nodes: SourceNode[], blocks: readonly RichNode[], protectedAt: Set<number>, titled: boolean) => nodes.every((node, i) =>
  titled && !i || (blocks[i].type.name === 'croquill_raw_block' ? protectedAt.has(start(node)) :
    isEmptyParagraph(node) ? isEmptyRichParagraph(blocks[i]) : matchesType(node, blocks[i])));

/** What follows the last block of the document. An empty paragraph at the end is the line after the
 * last line ending: a new one uses that line ending, and text in its place gets one again. */
export function tailAfter(tail: string, wasEmpty: boolean, isEmpty: boolean, options: PreserveOptions, eol = options.lineEnding ?? '\n'): string {
  if (isEmpty && !wasEmpty) return tail.replace(newline, '');
  return wasEmpty && !isEmpty && options.finalLineEnding !== false && !newline.test(tail) ? eol + tail : tail;
}

/** The file still ends with a line ending when the one it had was inside its last block, as with code
 * that has no closing fence, and other text is at the end now. */
export const needsLastEnding = (text: string, options: PreserveOptions) => !!options.finalLineEnding && !/[\r\n]$/.test(text);

/** Reuse the previous spelling inside a changed block. Offsets always belong to
 * their own parser input. A table's alignment row lives in the gap after its header.
 * Null when nothing of it reads back as `accept` wants it. */
export function preserveUntouchedSource(original: string, serialized: string, before: RichNode, after: RichNode,
  accept: (markdown: string) => boolean, options: PreserveOptions = {}): string | null {
  if (original === serialized) return serialized;
  const old = splitFrontmatter(original), next = splitFrontmatter(serialized);
  if (old.prefix !== next.prefix) return null;
  const [oldTree, newTree] = [old, next].map(({ body }) => parseMarkdownAst(body));
  const oldRoot = editorBlocks(oldTree, old.body), newRoot = editorBlocks(newTree, next.body);
  const [oldProtected, newProtected] = [[oldTree, old.body], [newTree, next.body]].map(([tree, body]) =>
    new Set(preservedBlocksOf(tree as { children: SourceNode[] }, body as string).map(block => block.from)));
  const eol = old.body.match(newline)?.[0] ?? old.prefix.match(newline)?.[0] ?? options.lineEnding ?? '\n';
  const linePrefix = (body: string, offset: number) =>
    quoteIndent(body.slice(Math.max(body.lastIndexOf('\n', offset - 1), body.lastIndexOf('\r', offset - 1)) + 1, offset));
  /** Inside a list item, new lines are indented like the item's old ones and not as the writer does it. */
  let indented: { from: string; to: string } | undefined;
  const withEndings = (text: string) => withLineEnding(text, eol, options.file ?? old.body);
  const fresh = (node: SourceNode, text = slice(next.body, node)) => withEndings(text.split(/(\r\n|\r|\n)/).map((line, i) => {
    if (!i || i % 2 || !indented) return line;
    const { from, to } = indented;
    return line.startsWith(from) ? to + line.slice(from.length) : line === from.replace(/[ \t]+$/, '') ? to.replace(/[ \t]+$/, '') : line;
  }).join(''));

  const hasStandIns = next.body.includes(STAND_IN);
  let titleBlock: RichNode | undefined;
  let wholeBlocksOnly = false, recheckBlankLines = false, canRecall = true, hasRecalled = false;
  /** `mark` is the marker character for the items of a list. */
  function render(a: SourceNode, b: SourceNode, oldRich?: RichNode, newRich?: RichNode, quoteDepth = 0, mark?: string): string {
    const raw = slice(old.body, a), listMark = b.type !== 'list' ? undefined : mark ?? (a.type === 'list' && a.ordered === b.ordered ? markerCharacter(raw) : undefined);
    const written = () => listMark ? fresh(b, markItems(b, next.body, listMark)) : fresh(b);
    const same = oldRich && newRich && isUntouched(oldRich, newRich) || a.type === b.type && a.type !== 'root' && !(wholeBlocksOnly && oldRich && newRich) &&
      markdownNodeSignature(a, old.body) === markdownNodeSignature(b, next.body) && sameSource(a, b, old.body, next.body);
    // A stand-in (src/draft-source.ts) has nothing of the old block, apart from the marker of a list. A
    // broken block that was written without one, as with a text that has no draft, gets it now.
    const standsIn = a.type !== 'root' && hasStandIns && slice(next.body, b).includes(STAND_IN);
    if (same && (!standsIn || raw.includes(STAND_IN))) return mark && a.type === 'list' ? markItems(a, old.body, mark) : raw;
    if (a.type !== b.type || standsIn) return written();
    if (a.type === 'heading' && !raw.startsWith('#')) {
      // The text of a heading with an underline is at the start of a line. It must not start a block there.
      const heading = slice(next.body, b), { from, to } = headingContentRange(heading), text = heading.slice(from, to);
      if (heading.startsWith('#') && guardLineStart(text, text, true) !== text) return fresh(b);
    }
    if (wholeBlocksOnly && a.type !== 'root') return written();
    if (isInlineNode(a) && !newline.test(raw)) return fresh(b);
    if (a.type === 'code' || a.type === 'math') return literalBlock(raw, a.value!, b.value!, linePrefix(old.body, start(a))) ?? fresh(b);
    if (a.type === 'text' && newline.test(raw)) return textLines(raw, fresh(b), a.value!, b.value!);
    const left = a.children, right = b.children;
    const unpositioned = (node: SourceNode) => node.position?.start.offset == null || node.position.end.offset == null;
    if (left?.some(unpositioned) || right?.some(unpositioned)) return fresh(b);
    if (a.type === 'root' && (!left?.length || !right?.length)) {
      const tail = left?.length ? old.body.slice(end(left.at(-1)!)) : old.body;
      return right?.length ? withEndings(next.body.slice(0, end(right.at(-1)!))) + rootTail(tail, left?.at(-1), right.at(-1)!) : tail;
    }
    if (a.type === 'tableCell' && (!left?.length || !right?.length)) {
      const text = right?.length ? next.body.slice(start(right[0]), end(right.at(-1)!)) : '';
      if (left?.length) return raw.slice(0, start(left[0]) - start(a)) + text + raw.slice(end(left.at(-1)!) - start(a));
      // The spaces of an empty cell are only there to make it as wide as the others.
      const [, open, spaces, close] = /^(\|?)([ \t]*)(\|?)$/.exec(raw) ?? ['', raw, '', ''], space = text && spaces && ' ';
      return open + (text ? space + text + space : spaces) + close;
    }
    // An empty cell needs a pipe on both sides, also in a table that has none at the edges.
    if (a.type === 'tableRow' && !raw.startsWith('|') && right?.some(cell => !cell.children?.length)) return fresh(b);
    if (a.type === 'listItem' && left?.length && !right?.length) return markerFor(b.checked, a, old.body);
    if (a.type === 'listItem' && !left?.length && right?.length) {
      // Typing into an empty ordered item keeps its number, `.` or `)` and the spaces after it.
      const marker = orderedMarker(raw), written = fresh(b), writtenMarker = orderedMarker(written);
      if (marker && writtenMarker) return raw.slice(0, marker.length) + (marker.spacing || writtenMarker.spacing) +
        written.slice(writtenMarker.length + writtenMarker.spacing.length);
    }
    if (!left?.length || !right?.length) return fresh(b);
    // Keep syntax only while its attributes (e.g. the level of a heading) agree. A checkbox is part of the marker.
    if (markdownNodeSignature({ ...a, children: [], checked: b.checked }, old.body) !== markdownNodeSignature({ ...b, children: [] }, next.body)) return written();
    const underlined = a.type === 'heading' && !raw.startsWith('#');
    if (!wholeBlocksOnly && a.type === b.type && (a.type === 'paragraph' || underlined) &&
        (left.length !== right.length || left.some(c => c.type !== 'text') || right.some(c => c.type !== 'text'))) {
      // The underline of a heading is not one of its lines.
      const [oldText, newText] = underlined ? [a, b].map(textOf) : [a, b];
      const edited = newline.test(slice(old.body, oldText)) || newline.test(slice(next.body, newText))
        ? renderParagraphEdit(oldText, newText, old.body, next.body, quoteDepth, eol) : null;
      if (edited !== null) return underlined ? old.body.slice(start(a), start(oldText)) + edited + old.body.slice(end(oldText), end(a)) : edited;
    }
    const nextQuoteDepth = quoteDepth + (a.type === 'blockquote' ? 1 : 0);
    const sequence = ['root', 'list', 'table', 'blockquote', 'listItem'].includes(a.type);
    // An alert's `[!NOTE]` on a line of its own. The content starts on the next line.
    const hasTitle = (quote: SourceNode, first: SourceNode, text: string) =>
      quote.type === 'blockquote' && !!alertTypeOf(quote, text) && /^\[![A-Z]+\][ \t]*$/.test(slice(text, first));
    const titled = hasTitle(b, right[0], next.body), oldTitled = hasTitle(a, left[0], old.body);
    /** The editor's blocks for these source nodes. The editor adds a paragraph for the caret at the
     * end, and an empty one in front of a list item's first block that is not text. It has no block for
     * the title of an alert. */
    const richChildren = (rich: RichNode | undefined, nodes: SourceNode[], withTitle: boolean, protectedAt: Set<number>): readonly RichNode[] | undefined => {
      if (!sequence || !rich) return undefined;
      let children: readonly RichNode[] = withTitle ? [titleBlock ??= rich.type.schema.text('[!]'), ...rich.content.content] : rich.content.content;
      if (children.length === nodes.length + 1) {
        if (a.type === 'root' && isEmptyRichParagraph(rich.lastChild)) children = children.slice(0, -1);
        else if (a.type === 'listItem' && isEmptyRichParagraph(rich.firstChild) && nodes[0].type !== 'paragraph') children = children.slice(1);
      }
      if (children.length !== nodes.length) return undefined;
      return ['list', 'table'].includes(a.type) || areSameKinds(nodes, children, protectedAt, withTitle) ? children : undefined;
    };
    const oldBlocks = richChildren(oldRich, left, oldTitled, oldProtected), newBlocks = richChildren(newRich, right, titled, newProtected);
    const aligned = !!oldBlocks && !!newBlocks;
    const sigs = (nodes: SourceNode[], text: string) => nodes.map(node => markdownNodeSignature(node, text));
    const oldSigs = sigs(left, old.body), nextSigs = sigs(right, next.body);
    // Extra blank lines are paragraphs only in these two containers (src/empty-paragraphs.ts).
    const flow = a.type === 'root' || a.type === 'blockquote';
    const blank = flow ? { old: left.map(isEmptyParagraph), next: right.map(isEmptyParagraph) } : undefined;
    const pairs = flow ? { old: left.map(blankOf), next: right.map(blankOf) } : undefined;
    // Cells stay in their columns. By their content one empty cell would stand for another one.
    const map = a.type === 'tableRow' && left.length === right.length ? left.map((_, i) => i) : aligned
      ? correspondence([...oldBlocks], [...newBlocks], oldSigs, nextSigs, pairs)
      : correspondence(oldSigs, nextSigs, undefined, undefined, pairs);
    if (!sequence && left.length !== right.length) {
      // Keep the fences of a heading or the padding and pipes of a table cell.
      if (['heading', 'tableCell'].includes(a.type)) return old.body.slice(start(a), start(left[0])) +
        fresh(b, next.body.slice(start(right[0]), end(right.at(-1)!))) + old.body.slice(end(left.at(-1)!), end(a));
      return fresh(b);
    }
    const indent = (i: number) => a.type === 'root' ?
      /[ \t]*$/.exec(old.body.slice(i ? end(left[i - 1]) : 0, start(left[i])))![0] : '';
    const gap = (i: number) => old.body.slice(end(left[i - 1]), start(left[i]) - indent(i).length);
    const newlines = (s: string) => s.match(/\r\n|\r|\n/g)?.length ?? 0;
    /** Quote markers in front of a new line at `i`: those of the nearest old line before it, else after it. */
    const markers = (i: number): string | null => {
      if (a.type !== 'blockquote') return '';
      const near = (at: number | undefined) => at !== undefined && !isEmptyParagraph(left[at]);
      let k = i - 1;
      while (k >= 0 && !near(map[k])) k--;
      const before = k >= 0;
      if (!before) for (k = i; k < right.length && !near(map[k]);) k++;
      if (k === right.length) return null;
      const node = left[map[k]!], lines = before && node.type === 'paragraph' ? paragraphLines(node, old.body, nextQuoteDepth) : null;
      const last = lines && quoteMarkerPrefix(lines, lines.length - 1, nextQuoteDepth);
      return last ?? quoteIndent(old.body.slice(lineStart(start(node)), start(node)));
    };
    let tail = old.body.slice(end(left.at(-1)!), end(a));
    /** A protected block keeps all blank lines after it, where any other block has empty paragraphs.
     * The lines right below an alert's title stay there, too. */
    const ownsGap = (at: number | undefined) => {
      if (at === undefined || !blank || blank.old[at]) return false;
      if (at + 1 === left.length) return a.type === 'root' && newlines(tail) > 1;
      return oldTitled && at === 0 || !blank.old[at + 1] && newlines(gap(at + 1)) > 3;
    };
    const blankLine = (prefix: string) => eol + prefix.replace(/[ \t]+$/, '');
    const kept = (i: number) => map[i] !== undefined && (aligned ? isUntouched(oldBlocks[map[i]!], newBlocks[i]) : oldSigs[map[i]!] === nextSigs[i]);
    /** Two untouched blocks that were next to each other keep all that is between them. */
    const keptPair = (i: number) => !!map[i] && map[i - 1] === map[i]! - 1 && kept(i - 1) && kept(i);
    /** Whether old block `map[i]` was right below another kind of block, and has to stay a block of its own. */
    const joins = (i: number) => {
      const at = map[i]!;
      return !(left[at - 1].type === right[i - 1].type && left[at].type === right[i].type) &&
        joinsAbove(right[i - 1], right[i], [slice(old.body, left[at]), slice(next.body, right[i])]);
    };
    /** An empty paragraph is a blank line of its own, so both its neighbours need a blank line too.
     * Tight neighbours such as a heading and the paragraph right below it get one, also when the heading
     * is a paragraph now. */
    const keptGap = (i: number) => {
      const at = map[i]!;
      if (keptPair(i)) return gap(at);
      if (map[i - 1] !== at - 1 && ownsGap(at - 1)) return insertedGap(i, right[i - 1], right[i]);
      const text = gap(at), missing = 2 - newlines(text);
      if (missing <= 0 || !flow) return text;
      const beside = !(titled && i === 1) && (blank!.next[i] || blank!.next[i - 1] || recheckBlankLines || joins(i));
      return beside || needsBlankLine(right[i - 1], right[i], next.body) ? blankLine(markers(i) ?? '>').repeat(missing) + text : text;
    };
    /** The nearest block with content on one side of an old blank line is not the one it was. */
    const newNeighbour = (i: number, step: 1 | -1) => {
      let from = map[i]! + step, to = i + step;
      while (blank!.old[from]) from += step;
      while (blank!.next[to]) to += step;
      return oldSigs[from] !== nextSigs[to];
    };
    const insertedGap = (i: number, prevRight: SourceNode, nextRight: SourceNode) => {
      const nextGap = next.body.slice(end(prevRight), start(nextRight)).replace(/\r\n|\r|\n/g, eol);
      if (flow) {
        const before = map[i - 1];
        if (ownsGap(before)) return before! + 1 < left.length ? gap(before! + 1) : tail;
        // Always one blank line: an old gap with more of them holds empty paragraphs of its own.
        const prefix = markers(i);
        const below = titled && prevRight === right[0] && !needsBlankLine(prevRight, nextRight, next.body);
        if (prefix !== null) return below ? eol + prefix : blankLine(prefix) + eol + prefix;
      }
      const sampleGap = sequence && left.length > 1 ? gap(Math.min((map[i - 1] ?? 0) + 1, left.length - 1)) : undefined;
      if (sampleGap !== undefined && (a.type === 'list' || newlines(sampleGap) >= newlines(nextGap))) return sampleGap;
      // How far a new item of a nested list goes in, or a new paragraph of an item, depends on the old one there.
      const prefix = a.type === 'list' ? linePrefix(old.body, start(a)) : a.type === 'listItem' ? itemIndent(0) : undefined;
      return prefix === undefined || !newlines(nextGap) ? nextGap : blankLine(prefix).repeat(newlines(nextGap) - 1) + eol + prefix;
    };
    /** What stands in front of the first line of an old block in a list item, on a line of its own. */
    const itemIndent = (at: number) => linePrefix(old.body, start(left[at]));
    /** The marker of a list item with the way to its first block. After an empty paragraph that block
     * is on the next line, unless the item already had it next to its marker. */
    const itemStart = () => {
      const marker = markerFor(b.checked, a, old.body);
      if (!startsBelow(b, next.body)) return marker;
      if (marker === itemMarker(a, old.body) && map[0] === 0 && left[0].type === right[0].type) return old.body.slice(start(a), start(left[0]));
      return marker + eol + itemIndent(map[0] ?? 0);
    };
    const itemGap = (i: number) => {
      const at = map[i], list = right[i];
      if (keptPair(i)) return gap(at!);
      let text = at ? gap(at) : insertedGap(i, right[i - 1], list);
      // The block is new, or a paragraph was put in front of the item's first block.
      if (!at && newlines(text) < 3) text = (newlines(text) > 1 ? blankLine(itemIndent(0)) : '') + eol + itemIndent(0);
      const parts = text.split(/(\r\n|\r|\n)/), indent = parts.at(-1)!;
      // An empty first sub-item gets a blank line above it. Once that item has text, a tight item
      // (spread false) drops the blank line again.
      if (needsBlankLine(right[i - 1], list, next.body) || at && joins(i)) return parts.length < 5 ? blankLine(indent) + text : text;
      if (newRich?.type.name !== 'list_item' || newRich.attrs.spread !== false || list.type !== 'list' || parts.length < 5 ||
          parts.slice(2, -1).some((part, k) => k % 2 === 0 && !/^[ \t>]*$/.test(part))) return text;
      return parts[0] + parts[1] + indent;
    };
    let result = a.type === 'listItem' ? itemStart() : leading(left, map[0] ?? 0);
    const numbering = !wholeBlocksOnly && a.type === 'list' && a.ordered && b.ordered ? listNumbering(left, map, b.start ?? 1) : null;
    // One list has one marker character (`-`, `*` or `+`, or the `.` / `)` after a number).
    // New and rewritten items take the list's own, so the list stays one list. Only the number changes: the delimiter, spacing and content stay as rendered.
    const item = (text: string, i: number) => {
      const marker = numbering && orderedMarker(text);
      const numbered = !numbering || !marker ? text : numberLike(numbering.numbers[i], marker.digits) +
        (map[i] === undefined ? numbering.delimiter : marker.delimiter) + text.slice(marker.length);
      return listMark ? withMarkerCharacter(numbered, listMark) : numbered;
    };
    let markAbove: string | null = null;
    /** Another marker for list `i`, when one list right next to it has the same: they would become one.
     * An untouched list only gives way to the one above it, when there was no other marker left for that. */
    const markApart = (i: number, template: number | undefined): string | undefined => {
      const own = (at: number | undefined, i: number) => at !== undefined && left[at].type === 'list' && left[at].ordered === right[i].ordered
        ? markerCharacter(slice(old.body, left[at])) : markerCharacter(slice(next.body, right[i]));
      const mark = own(template, i), below = !kept(i) && right[i + 1]?.type === 'list' && kept(i + 1) ? own(map[i + 1], i + 1) : null;
      const others = (/[.)]/.test(mark ?? '') ? ['.', ')'] : ['-', '*', '+']).filter(other => other !== markAbove);
      const other = mark !== markAbove && mark !== below ? undefined : others.find(other => other !== below) ?? (mark === markAbove ? others[0] : undefined);
      markAbove = other ?? mark;
      return other;
    };
    /** Whether a changed block can have the spaces its old one had in front of it. In front of the tag that
     * an empty paragraph can get they would make another block of it. A new list or fenced block is
     * written for the margin: only its first line would move. */
    const keepsIndent = (from: SourceNode, to: SourceNode) => !wholeBlocksOnly && (!isEmptyParagraph(to) || isEmptyParagraph(from)) &&
      (from.type === to.type || !['list', 'code', 'math'].includes(to.type));
    /** The indentation of the next block with content below `i`, when that block keeps its source. */
    const indentBelow = (i: number) => {
      let below = i + 1;
      while (blank?.next[below]) below++;
      return kept(below) ? columnsOf(indent(map[below]!) + slice(old.body, left[map[below]!])) : 0;
    };
    const outer = indented;
    if (a.type === 'listItem') indented = { from: linePrefix(next.body, start(right[0])), to: itemIndent(0) };
    for (let i = 0; i < right.length; i++) {
      const at = map[i];
      if (i) {
        if (a.type === 'table' && i === 1) {
          result += left.length > 1 ? gap(1) : tail + eol + linePrefix(old.body, start(a));
          if (left.length === 1) tail = '';
        } else if (a.type === 'table') result += at !== undefined && at > 1 ? gap(at) : eol + linePrefix(old.body, start(a));
        else if (a.type === 'listItem') result += itemGap(i);
        else if (at !== undefined && at > 0) result += keptGap(i);
        else result += insertedGap(i, right[i - 1], right[i]);
      }
      if (right[i].type !== 'list') markAbove = null;
      const recalled = a.type === 'root' && aligned && canRecall && !kept(i) ? options.recall?.(newBlocks[i], at === undefined ? undefined : slice(old.body, left[at])) : undefined;
      if (recalled !== undefined) hasRecalled = true;
      if (!wholeBlocksOnly && recalled === undefined && at !== undefined && ['root', 'blockquote', 'listItem'].includes(a.type) &&
          left[at].type === 'paragraph' && right[i].type === 'paragraph' && !(aligned && oldBlocks[at] === newBlocks[i]) &&
          !(blank && (blank.old[at] || blank.next[i])) && !(oldTitled && at === 0)) {
        let k = i;
        while (k + 1 < right.length && map[k + 1] === undefined &&
            (right[k + 1].type === 'paragraph' || isEmptyBreakHtml(right[k + 1]))) k++;
        if (k > i) {
          const splitText = renderSplitParagraphs(
            left[at], right.slice(i, k + 1), old.body, next.body, nextQuoteDepth, eol, a.type,
            (prevR, nextR) => insertedGap(i + 1, prevR, nextR), titled && i === 0,
          );
          if (splitText !== null) {
            result += indent(at) + splitText;
            i = k;
            continue;
          }
        }
      }
      if (!wholeBlocksOnly && a.type === 'list' && i > 0 && at === undefined) {
        const prevAt = map[i - 1];
        const prevOld = prevAt !== undefined ? left[prevAt] : undefined;
        const prevNew = right[i - 1], curNew = right[i];
        const splitChildIdx = (prevNew.children?.length ?? 0) - 1;
        if (prevOld?.type === 'listItem' && prevNew.type === 'listItem' && curNew.type === 'listItem' && prevOld.checked === curNew.checked &&
            prevOld.children?.length && curNew.children?.length === 1 &&
            splitChildIdx >= 0 && splitChildIdx < prevOld.children.length &&
            prevOld.children[splitChildIdx].type === 'paragraph' &&
            prevNew.children![splitChildIdx].type === 'paragraph' &&
            curNew.children[0].type === 'paragraph') {
          const prevOldLines = paragraphLines(prevOld.children[splitChildIdx], old.body, nextQuoteDepth);
          const prevFirst = paragraphLines(prevNew.children![splitChildIdx], next.body, nextQuoteDepth);
          const splitHint = prevFirst ? prevFirst.length - 1 : 0;
          const listLineBoundary = !!prevOldLines && !!prevFirst && splitHint + 1 < prevOldLines.length &&
            normalizeLineContent(prevFirst[splitHint]) === normalizeLineContent(prevOldLines[splitHint]);
          const anchorIdx = listLineBoundary ? splitHint + 1 : splitHint;
          const marker = old.body.slice(start(prevOld), start(prevOld.children[0]));
          const body = renderParagraphEdit(prevOld.children[splitChildIdx], curNew.children[0], old.body, next.body, nextQuoteDepth, eol, anchorIdx);
          if (body !== null) {
            result += item(marker + body + old.body.slice(end(prevOld.children.at(-1)!), end(prevOld)), i);
            continue;
          }
        }
      }
      // The blank line stays, but it can need a `<br />` now, e.g. when the text between it and a
      // second list is gone. The mark lets the writer decide that again.
      if (recheckBlankLines && blank && at !== undefined && blank.old[at] && blank.next[i] && (newNeighbour(i, -1) || newNeighbour(i, 1))) {
        result += fresh(right[i]);
        continue;
      }
      const template = at ?? (a.type === 'table' || a.type === 'list' ? map[i - 1] ?? 0 : splitList(left, i));
      if (at !== undefined && (kept(i) || keepsIndent(left[at], right[i]))) result += indent(at);
      // Text typed into an empty paragraph of a quote gets the space its neighbours have after the marker.
      if (pairs && at !== undefined && pairs.old[at] && !pairs.next[i] && a.type === 'blockquote') {
        const from = start(left[at]), own = quoteIndent(old.body.slice(lineStart(from), from)), full = markers(i);
        if (full?.startsWith(own)) result += full.slice(own.length);
      }
      const mark = a.type !== 'list' && right[i].type === 'list' ? markApart(i, template) : undefined;
      const text = recalled ?? item(template === undefined ? fresh(right[i], mark && markItems(right[i], next.body, mark)) : render(left[template], right[i],
        aligned ? oldBlocks[template] : undefined, aligned ? newBlocks[i] : undefined, nextQuoteDepth, mark), i);
      // The list that a stand-in is for has its own marker in the file.
      const columns = a.type === 'root' && right[i].type === 'list' && !kept(i) && !text.includes(STAND_IN) ? indentBelow(i) : 0;
      if (a.type === 'blockquote' && (text === EMPTY_PARAGRAPH_MARK || text === '<br />')) result = beforeBreakTag(result);
      result += columns ? indentPast(text, columns) : text;
    }
    indented = outer;
    if (a.type === 'root') {
      if (map.at(-1) !== left.length - 1 && ownsGap(left.length - 1)) tail = eol;
      // An empty paragraph that keeps its `<br />` line ends like any other line.
      if (!(blank!.next.at(-1) && result.endsWith('<br />'))) tail = rootTail(tail, left.at(-1), right.at(-1)!);
      if (!tail && !blank!.next.at(-1) && needsLastEnding(result, options)) tail = eol;
    }
    return result + tail;

    /** What comes before the first block, old block `first`. The old blocks in front of it are gone. */
    function leading(left: SourceNode[], first: number): string {
      const to = start(left[first]) - indent(first).length;
      const emptyOnly = !!blank && first > 0 && blank.old.slice(0, first).every(Boolean);
      if (!first || a.type !== 'blockquote' && !emptyOnly) return old.body.slice(start(a), start(left[0]) - indent(0).length);
      // An empty paragraph takes its two line endings along. Any other one stays.
      const lines = old.body.slice(emptyOnly ? start(left[0]) : lineStart(to), to).split(/(\r\n|\r|\n)/);
      const text = lines.slice(emptyOnly ? 4 * first : 0).join('');
      if (a.type === 'root') return text;
      // The markers of the outer quotes on this first line are already there.
      let own = -1;
      for (let depth = 0; depth <= quoteDepth; depth++) own = text.indexOf('>', own + 1);
      return text.slice(Math.max(0, own));
    }

    /** Leaving a list in the middle splits it. The second list keeps the source of its untouched items.
     * An item is a new node when its number changes, but what it contains is not. */
    function splitList(left: SourceNode[], i: number): number | undefined {
      if (!aligned || !flow || right![i].type !== 'list') return undefined;
      const texts = new Set(newBlocks[i].content.content.map(item => item.firstChild));
      const from = map.slice(0, i).reverse().find(at => at !== undefined && left[at].type === 'list');
      return from !== undefined && oldBlocks[from].content.content.some(item => texts.has(item.firstChild)) ? from : undefined;
    }
  }
  function rootTail(tail: string, oldLast: SourceNode | undefined, newLast: SourceNode): string {
    if (!oldLast && !tail && !options.finalLineEnding) return tail;
    return tailAfter(tail, !oldLast ? !tail : isEmptyParagraph(oldLast), isEmptyParagraph(newLast), options, eol);
  }
  function lineStart(offset: number): number {
    return Math.max(old.body.lastIndexOf('\n', offset - 1), old.body.lastIndexOf('\r', offset - 1)) + 1;
  }
  /** The numbers of a list that got new items, or that starts at another number since its first items are gone. */
  function listNumbering(items: SourceNode[], map: (number | undefined)[], first: number) {
    const markers = items.map(node => orderedMarker(old.body.slice(start(node))));
    if (markers.some(marker => !marker)) return null;
    const own = markers.map(marker => marker!.number), numbers = options.numberInsertedListItems ? insertedItemNumbers(own, map) :
      map[0] !== undefined && own[map[0]] !== first ? Array.from(map, (_, i) => first + i) : null;
    return numbers && { numbers, delimiter: markers[0]!.delimiter };
  }
  const tried = new Set<string>();
  const attempt = (blankLines: boolean, whole: boolean) => {
    recheckBlankLines = blankLines;
    wholeBlocksOnly = whole;
    const candidate = old.prefix + render(oldRoot, newRoot, before, after);
    if (tried.has(candidate)) return null;
    tried.add(candidate);
    if (candidate === serialized && !candidate.includes(EMPTY_PARAGRAPH_MARK)) return accept(candidate) ? candidate : null;
    return settleEmptyParagraphs(candidate, serialized, eol, accept);
  };
  const attempts = () => attempt(false, false) ?? attempt(true, false);
  const result = attempts();
  // A source that a block had before may not fit next to the blocks it has now.
  canRecall = false;
  return result ?? (hasRecalled ? attempts() : null) ?? attempt(true, true);
}
