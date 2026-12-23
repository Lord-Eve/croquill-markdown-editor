import type { Node as RichNode } from '@milkdown/kit/prose/model';
import { STAND_IN } from './draft-marks';
import { isEmptyRichParagraph } from './empty-paragraph-writer';
import { EMPTY_PARAGRAPH_MARK } from './empty-paragraphs';
import { splitFrontmatter } from './fidelity';
import { changedBlocks, type BlockIndex, type BlockPlaces } from './local-markdown';
import { columnsOf, indentPast, markerCharacter, withListMarker } from './untouched-source';

/**
 * The other way to write a whole document. src/untouched-source.ts compares the last text with a freshly
 * written one, and finds the blocks of the editor in both. For that a parser has to divide them into the
 * same blocks as the editor. It does not when a protected list, such as `- a <kbd>`, is next to another list
 * with the same marker: both are one list to a parser, and a protected block cannot get another marker.
 *
 * Here every block of the editor is written on its own: an untouched one with the source it has, any other
 * one as `write` spells it, and a blank line between them. So each block is in the text exactly once.
 */

interface Piece {
  block: number;
  /** Its place in the document before the edit, if it is untouched. */
  at?: number;
  /** Whether it is untouched and still written anew. */
  isAnew?: boolean;
  /** How many empty paragraphs are in front of it. */
  blanks: number;
  text: string;
  /** What marks its items, if it is a list: in the file, and in the draft. A stand-in for a list can have
   * another marker than the list itself. */
  marker: string | null;
  draftMarker: string | null;
  /** Whether it is a list that can get another marker. */
  isFree: boolean;
}

/** How many of the untouched blocks above and below a change are written anew, too. Two blocks that both
 * keep their source can become one, such as two `*` lists without the paragraph that was between them, or
 * indented code below a new list. */
export type Reach = readonly [above: number, below: number];

export interface BlockSources {
  draft: string;
  /** Where the blocks of `before` are in the draft. */
  index: BlockIndex;
  before: RichNode;
  after: RichNode;
  /** How many blocks of `after` belong to the file. One more at the end is the editor's own, for the caret. */
  count: number;
  /** The source of a block that was changed or added, or one that has nothing of the source it had. */
  write(i: number, isAnew: boolean): string;
  reach: Reach;
  /** A text with the blocks themselves in the place of their stand-ins. */
  expand(text: string): string;
  lineEnding: string;
  finalLineEnding?: boolean;
}

/** Another marker for the items of a list than those that are `taken`, if there is one. */
const otherMarker = (marker: string, taken: (string | null | undefined)[]) =>
  (/[.)]/.test(marker) ? ['.', ')'] : ['-', '*', '+']).find(other => !taken.includes(other));

/** The draft of `after`, with marks for new empty paragraphs. `find` tells where all blocks are in it once
 * these marks have become blank lines. */
export function writeBlocks({ draft, index, before, after, count, write, reach, expand, lineEnding: eol, finalLineEnding }: BlockSources) {
  const { ranges } = index, { first, oldEnd, newEnd } = changedBlocks(before, after), pieces: Piece[] = [];
  const start = (at: number) => ranges[at].from;
  /** The spaces in front of an old block on its first line. They are not part of its range. */
  const indentation = (at: number) => /[ \t]*$/.exec(draft.slice(Math.max(0, start(at) - 80), start(at)))![0];
  const areEmpty = (from: number, to: number) => {
    for (let at = from; at < to; at++) if (!isEmptyRichParagraph(before.child(at))) return false;
    return true;
  };
  const moved = new Map<RichNode, number>();
  for (let at = first; at < oldEnd; at++) moved.set(before.child(at), at);
  let trailing = 0;
  for (let block = 0; block < count; block++) {
    if (isEmptyRichParagraph(after.child(block))) { trailing++; continue; }
    const at = block < first ? block : block >= newEnd ? block - newEnd + oldEnd : moved.get(after.child(block));
    pieces.push({ block, at, blanks: trailing, text: '', marker: null, draftMarker: null, isFree: false });
    trailing = 0;
  }
  const last = pieces.at(-1)?.at, oldCount = before.childCount - (index.caret ? 1 : 0);
  /** Whether nothing changed above each piece, up to the one before it, and at last below all of them. */
  const isSame = pieces.map(({ at, blanks }, i) => {
    const above = i ? pieces[i - 1].at : -1;
    return at !== undefined && above !== undefined && at === above + blanks + 1 && areEmpty(above + 1, at);
  });
  isSame.push(last !== undefined && trailing === oldCount - 1 - last && areEmpty(last + 1, oldCount));
  isSame.forEach((same, i) => {
    if (same) return;
    for (let k = 1; k <= reach[0] && pieces[i - k]?.at !== undefined; k++) pieces[i - k].isAnew = true;
    for (let k = 0; k < reach[1] && pieces[i + k]?.at !== undefined; k++) pieces[i + k].isAnew = true;
  });
  for (const piece of pieces) {
    const { block, at, isAnew = false } = piece, { name } = after.child(block).type, isList = /^(?:bullet|ordered)_list$/.test(name);
    const markerOf = (source: string) => isList || name === 'croquill_raw_block' ? markerCharacter(source) : null;
    piece.text = at === undefined || isAnew ? write(block, isAnew) : draft.slice(start(at), ranges[at].to);
    piece.marker = markerOf(expand(piece.text));
    piece.draftMarker = markerOf(piece.text);
    piece.isFree = isList && (at === undefined || isAnew) && !piece.text.includes(STAND_IN);
  }

  // Two lists with the same marker right next to each other are one. A new list gives way to the others.
  pieces.forEach((piece, i) => {
    if (!piece.isFree) return;
    const next: Piece | undefined = pieces[i + 1];
    const above = piece.blanks ? null : pieces[i - 1]?.marker, below = next && !next.blanks && !next.isFree ? next.marker : null;
    const other = piece.marker !== above && piece.marker !== below ? undefined : otherMarker(piece.marker!, [above, below]);
    if (other) { piece.text = withListMarker(piece.text, other); piece.marker = piece.draftMarker = other; }
    // More spaces after the marker of its last item keep an indented block below it out of the list.
    const columns = next?.at === undefined || next.isAnew ? 0 : columnsOf(indentation(next.at) + next.text);
    if (columns) piece.text = indentPast(piece.text, columns);
  });
  // Next to a protected list nothing can. In the draft at least its stand-in is a list of its own.
  pieces.forEach((piece, i) => {
    const taken = [pieces[i - 1]?.draftMarker, pieces[i + 1]?.draftMarker];
    const other = piece.draftMarker && piece.text.includes(STAND_IN) && taken.includes(piece.draftMarker) ? otherMarker(piece.draftMarker, taken) : undefined;
    if (other) { piece.text = withListMarker(piece.text, other); piece.draftMarker = other; }
  });

  const { prefix } = splitFrontmatter(draft);
  let text = '';
  pieces.forEach(({ at, isAnew, blanks, text: own }, i) => {
    const indent = at === undefined ? '' : indentation(at);
    if (isSame[i]) text += draft.slice(i ? ranges[pieces[i - 1].at!].to : 0, start(at!) - indent.length);
    else {
      if (i) text += eol + eol;
      else {
        // The blank lines at the start of the file stay, unless they are empty paragraphs.
        text = blanks || !before.childCount || isEmptyRichParagraph(before.firstChild) ? prefix : draft.slice(0, start(0) - indentation(0).length);
        if (prefix && prefix !== '\uFEFF' && !/[\r\n]$/.test(text)) text += eol + eol;
      }
      text += (EMPTY_PARAGRAPH_MARK + eol + eol).repeat(blanks);
    }
    text += (isAnew ? '' : indent) + own;
  });
  text += isSame[pieces.length] ? draft.slice(ranges[last!].to) :
    (eol + eol + EMPTY_PARAGRAPH_MARK).repeat(trailing) + (trailing || finalLineEnding === false ? '' : eol);

  const find = (written: string): BlockPlaces => {
    const places: BlockPlaces['ranges'] = [];
    let at = prefix.length;
    for (const piece of pieces) {
      for (let k = 0; k < piece.blanks; k++) places.push({ from: at, to: at });
      const from = written.indexOf(piece.text, at);
      at = from + piece.text.length;
      places.push({ from, to: at });
    }
    while (places.length < after.childCount) places.push({ from: written.length, to: written.length });
    return { ranges: places, caret: count < after.childCount };
  };
  return { text, find };
}
