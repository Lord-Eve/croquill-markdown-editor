import { Fragment, type Node as RichNode } from '@milkdown/kit/prose/model';
import { LEAD, RESERVED, SPACE, SPACE_REFERENCE, STAND_IN, TAB, TAB_REFERENCE, writeSpaces } from './draft-marks';
import { isEmptyRichParagraph } from './empty-paragraph-writer';
import { hasEquivalentMarkdownBody } from './fidelity';
import { markerCharacter, withListMarker } from './untouched-source';

/**
 * The writer works on a draft of the file. The draft always reads back exactly as the editor shows
 * it, so every block of it can be checked. Two things do not read back from Markdown. They have
 * placeholders in the draft, and `publishDraft` puts the real text in their place:
 * - The spaces at the edges of a line, which a parser drops. Each one is a mark (src/draft-marks.ts).
 * - A block whose own Markdown is read as something else, such as a paragraph with half an HTML tag.
 *   A stand-in takes its place, so all other blocks are still checked one by one.
 */

/** Where a text block is: the first paragraph of a list item with more content, or of a task item,
 * a table cell, or anything else. */
type Place = 'item' | 'task' | 'cell' | 'block';

const marked: Record<Place, WeakMap<RichNode, RichNode>> = { item: new WeakMap(), task: new WeakMap(), cell: new WeakMap(), block: new WeakMap() };
const isNewline = (node: RichNode | undefined) => node?.type.name === 'hardbreak' && !node.attrs.croquillHtmlBreak;
const isPlainText = (node: RichNode | undefined) => !!node?.isText && !node.marks.length;
const isBlank = (node: RichNode) => isPlainText(node) && /^[ \t]*$/.test(node.text!);
const hasEdges = (block: RichNode) => block.content.content.some(node => isPlainText(node) && /^[ \t]|[ \t]$/.test(node.text!));

/** Text blocks of an opened file with spaces at an edge. Those spaces did come back from the file:
 * the one before a soft break or a `\`, or a second one after a checkbox. */
const reopened = new WeakSet<RichNode>(), known = new WeakSet<RichNode>();
function rememberOpened(doc: RichNode): void {
  if (known.has(doc)) return;
  known.add(doc);
  doc.descendants(node => {
    if (node.isTextblock && !node.type.spec.code && hasEdges(node)) reopened.add(node);
    return !node.isTextblock;
  });
}

const clean = new WeakSet<RichNode>();
/** Whether the text or an attribute somewhere in a node contains the characters used as marks. */
function hasReserved(node: RichNode): boolean {
  if (clean.has(node)) return false;
  const found = (value: unknown) => typeof value === 'string' && RESERVED.test(value);
  if (node.isText) return found(node.text) || node.marks.some(mark => Object.values(mark.attrs).some(found));
  if (Object.values(node.attrs).some(found) || node.content.content.some(hasReserved)) return true;
  clean.add(node);
  return false;
}

const rawMarks = (spaces: string, space = SPACE) => spaces.replace(/[ \t]/g, char => char === ' ' ? space : TAB);
const referenceFirst = (spaces: string) => (spaces[0] === ' ' ? SPACE_REFERENCE : TAB_REFERENCE) + rawMarks(spaces.slice(1));

function markText(block: RichNode, place: Place): RichNode {
  if (!hasEdges(block)) return block;
  const heading = block.type.name === 'heading', opened = reopened.has(block);
  // In a cell every line break is a `<br />`, so the cell is one line.
  const lines: { nodes: RichNode[]; end?: RichNode }[] = [{ nodes: [] }];
  for (const node of block.content.content) {
    if (place !== 'cell' && isNewline(node)) { lines.at(-1)!.end = node; lines.push({ nodes: [] }); }
    else lines.at(-1)!.nodes.push(node);
  }
  // A line of nothing but spaces is an empty line, also behind a `<br>` that is its only content.
  const isTag = (node: RichNode) => node.type.name === 'hardbreak';
  for (const line of lines) if (line.nodes.every(node => isBlank(node) || isTag(node))) line.nodes = line.nodes.filter(isTag);
  let last = lines.length - 1;
  while (last > 0 && !lines[last].nodes.length) last--;
  const content = lines.flatMap(({ nodes, end }, i) => {
    const mark = (at: number, spell: (text: string) => string) => {
      if (isPlainText(nodes[at])) nodes = nodes.map((node, i) => i === at ? block.type.schema.text(spell(node.text!)) : node);
    };
    if (nodes.length && !(opened && place === 'task')) mark(0, text => text.replace(/^[ \t]+/, spaces => {
      if (place === 'cell') return rawMarks(spaces);
      // Four spaces or a tab make a code block. More spaces after a list marker move the rest of
      // the item out of it.
      if (spaces.length > 3 || spaces.includes('\t') || place === 'item' && !i) return referenceFirst(spaces);
      return rawMarks(spaces, heading || place === 'task' || i ? SPACE : LEAD);
    }));
    if (nodes.length && !(opened && i < last)) mark(nodes.length - 1, text => text.replace(/[ \t]+$/, spaces =>
      // Two spaces in front of a line ending make a hard break.
      i < last && end!.attrs.isInline && / {2}$/.test(spaces) ? rawMarks(spaces.slice(0, -1)) + SPACE_REFERENCE : rawMarks(spaces)));
    return end ? [...nodes, end] : nodes;
  });
  const next = Fragment.fromArray(content);
  return next.eq(block.content) ? block : block.copy(next);
}

function markBlock(node: RichNode, place: Place): RichNode {
  if (node.isLeaf || node.type.spec.code) return node;
  const cached = marked[place].get(node);
  if (cached) return cached;
  let result = node;
  if (node.isTextblock) result = markText(node, place);
  else {
    const { name } = node.type;
    let content = node.content;
    node.forEach((child, _offset, i) => {
      const next = markBlock(child, ['table_cell', 'table_header'].includes(name) ? 'cell' :
        name !== 'list_item' || i ? 'block' : node.attrs.checked != null ? 'task' : node.childCount > 1 ? 'item' : 'block');
      if (next !== child) content = content.replaceChild(i, next);
    });
    if (content !== node.content) result = node.copy(content);
  }
  marked[place].set(node, result);
  return result;
}

/** The editor document with marks for the spaces at the edges of its lines. Paragraphs of spaces
 * alone are empty. A block without such spaces stays the same object. `opened` is the document as
 * it was read from the file. Null when the text itself contains the characters used as marks. */
export function markEdgeSpaces(doc: RichNode, opened: RichNode | undefined): RichNode | null {
  const blocks = doc.content.content;
  if (blocks.some(hasReserved)) return null;
  if (opened) rememberOpened(opened);
  const result = blocks.map(block => markBlock(block, 'block'));
  return result.some((block, i) => block !== blocks[i]) ? doc.copy(Fragment.fromArray(result)) : doc;
}

/** The document for a copy with formats. A copied text can start with a space, which HTML only has when
 * the Markdown spells it as a reference. */
export function referenceLeads(node: RichNode): RichNode {
  if (node.isLeaf || node.type.spec.code) return node;
  const all = node.content.content;
  return node.copy(Fragment.fromArray(all.map((child, i) => {
    if (!node.isTextblock) return referenceLeads(child);
    const spaces = isPlainText(child) && (!i || all[i - 1].type.name === 'hardbreak') && /^[ \t]+/.exec(child.text!)?.[0];
    return spaces ? child.type.schema.text(referenceFirst(spaces) + child.text!.slice(spaces.length)) : child;
  })));
}

function adoptOpened(node: RichNode, same: RichNode): void {
  if (node === same) return;
  if (node.isTextblock) { if (reopened.has(same)) reopened.add(node); }
  else if (node.childCount === same.childCount) node.forEach((child, _offset, i) => adoptOpened(child, same.child(i)));
}

/** An undone step brings a document back with new nodes for the blocks it changed. They belong to the
 * same draft as those of the equal document `from`, so they get the same marks. They stay nodes of their
 * own: the next edit is found by the nodes that it leaves alone. `adopt` gets every new block, as the
 * draft has it, and the one it is equal to. */
export function adoptMarks(doc: RichNode, from: RichNode, adopt: (block: RichNode, same: RichNode) => void): void {
  if (doc.childCount !== from.childCount) return;
  doc.forEach((child, _offset, i) => {
    const same = from.child(i);
    if (child === same) return;
    adoptOpened(child, same);
    adopt(markBlock(child, 'block'), markBlock(same, 'block'));
  });
}

const NUMBER = `${STAND_IN}(\\d+)${STAND_IN}`, EOL = '(?:\\r\\n|\\r|\\n)';
const STAND_INS = new RegExp(`(?:# |> |([-*+]|\\d{1,9}[.)])[ \\t]+)?${NUMBER}|\\| *${NUMBER} *\\|${EOL}\\| *-+ *\\|(?:${EOL}\\| *\\|)?`, 'g');

/** The Markdown of a stand-in. It is a heading, a quote, a list or a table for one of those, and a
 * paragraph for anything else: a block right above or below it, without a blank line, is then read as it
 * is next to the block itself. A list starts its text in the same column, which decides whether an indented
 * block below belongs to it. A protected ordered list gets a bullet: there are three of them, so one is left
 * when there is another list on both sides. */
function standInText(block: RichNode, source: string, id: string): string {
  const { name } = block.type, number = STAND_IN + id + STAND_IN, isProtected = name === 'croquill_raw_block';
  if (name === 'heading') return '# ' + number;
  if (name === 'blockquote' || name === 'croquill_alert') return '> ' + number;
  if (name === 'table') return `|${number}|${/\r\n|\r|\n/.exec(source)?.[0] ?? '\n'}|-|`;
  const item = isProtected || /^(?:bullet|ordered)_list$/.test(name) ? /^([-*+]|\d{1,9}[.)])([ \t]+|(?=[\r\n])|$)/.exec(source) : null;
  if (!item) return number;
  const [, marker, spaces] = item, width = marker.length + Math.min(4, Math.max(1, spaces.length));
  return (isProtected && /\d/.test(marker) ? '-'.padEnd(Math.min(5, width)) : marker.padEnd(width)) + number;
}

/** The blocks that take the place of others in the draft's document, by editor node: the stand-ins for
 * blocks which cannot be read back, and lists that need a tag in their first item. They stay known as
 * long as the node does, so a block that was not written right the last time is not checked against the
 * editor later either, when only its neighbours change. */
export class StandIns {
  private readonly blocks = new WeakMap<RichNode, { node: RichNode; stands?: { id: string; source: string; text: string } }>();
  private readonly sources = new Map<string, string>();
  /** The numbers of lists that can get another marker. */
  private readonly lists = new Set<string>();
  private count = 0;

  constructor(private readonly parse: (markdown: string) => RichNode) {}

  has(block: RichNode): boolean { return !!this.blocks.get(block)?.stands; }

  /** The stand-in for a block, as it was made. */
  textOf(block: RichNode): string | undefined { return this.blocks.get(block)?.stands?.text; }

  /** A block that an undone step brought back takes the place of the one it is equal to. */
  adopt(block: RichNode, same: RichNode): void {
    const entry = this.blocks.get(same);
    if (entry) this.blocks.set(block, entry);
  }

  /** Let a number stand for `block`, whose Markdown is `source`. Returns its text in the draft. A block
   * keeps the stand-in it has: the present draft contains it. */
  add(block: RichNode, source: string): string {
    const known = this.blocks.get(block)?.stands;
    if (known) return known.text;
    const id = String(++this.count), text = standInText(block, source, id);
    this.blocks.set(block, { node: this.parse(text).firstChild!, stands: { id, source, text } });
    this.sources.set(id, source);
    if (/^(?:bullet|ordered)_list$/.test(block.type.name)) this.lists.add(id);
    return text;
  }

  /** To the parser an empty item right below an indented code block is text. Give the lists that start
   * with one there now, also inside a quote, a `<br />` in it, so the code block can stay as it is.
   * Whether there are any. */
  tagItemsBelowCode(doc: RichNode, before: RichNode | undefined): boolean {
    let above: RichNode | undefined, found = false;
    const placed = new Set<RichNode>();
    before?.forEach(block => {
      if (above?.type.name === 'code_block') placed.add(block);
      if (!isEmptyRichParagraph(block)) above = block;
    });
    above = undefined;
    const tagged = (node: RichNode): RichNode | null => {
      const { name } = node.type, first = node.firstChild;
      const next = !first ? null : name === 'list_item' ? isEmptyRichParagraph(first) ? first.copy(Fragment.from(
        node.type.schema.nodes.hardbreak.create({ croquillHtmlBreak: '<br />' }))) : null :
        ['blockquote', 'bullet_list', 'ordered_list'].includes(name) ? tagged(first) : null;
      return next && node.copy(node.content.replaceChild(0, next));
    };
    doc.forEach(block => {
      const node = above?.type.name === 'code_block' && !placed.has(block) && !this.blocks.has(block) ? tagged(block) : null;
      if (node) { this.blocks.set(block, { node }); found = true; }
      if (!isEmptyRichParagraph(block)) above = block;
    });
    return found;
  }

  /** The document that belongs to the draft. */
  apply(doc: RichNode): RichNode {
    let content = doc.content;
    for (let i = 0; i < doc.childCount; i++) {
      const entry = this.blocks.get(doc.child(i));
      if (!entry) continue;
      if (entry.stands) this.sources.set(entry.stands.id, entry.stands.source);
      content = content.replaceChild(i, entry.node);
    }
    return content === doc.content ? doc : doc.copy(content);
  }

  /** The draft with the Markdown of the blocks themselves, or of those in `only`. A list has the marker
   * that its stand-in got in the draft, next to other lists. */
  expand(draft: string, only?: Set<string>): string {
    return !draft.includes(STAND_IN) ? draft : draft.replace(STAND_INS, (text: string, item?: string, own?: string, inTable?: string) => {
      const id = own ?? inTable!, source = this.sources.get(id), marker = item && this.lists.has(id) ? markerCharacter(item) : null;
      if (source === undefined || only && !only.has(id)) return text;
      return marker && markerCharacter(source) !== marker ? withListMarker(source, marker) : source;
    });
  }

  /** What an edit from `before` to `after` starts from: the draft and the document that belongs to it. A
   * block that the edit changed has its own Markdown there and no stand-in, which has nothing of the lines
   * that stay as they are. */
  reveal(draft: string, before: RichNode, after: RichNode): { draft: string; doc: RichNode } {
    const kept = new Set(after.content.content), edited = new Set<string>();
    let { content } = before;
    before.forEach((block, _offset, i) => {
      const entry = this.blocks.get(block);
      if (entry?.stands && !kept.has(block)) edited.add(entry.stands.id);
      else if (entry) content = content.replaceChild(i, entry.node);
    });
    return { draft: edited.size ? this.expand(draft, edited) : draft, doc: before.copy(content) };
  }

  /** Forget the sources that none of the kept drafts uses. */
  prune(drafts: string[]): void {
    if (this.sources.size < 100) return;
    const used = new Set(drafts.flatMap(draft => [...draft.matchAll(STAND_INS)].map(match => match[2] ?? match[3])));
    for (const id of this.sources.keys()) if (!used.has(id)) this.sources.delete(id);
  }
}

/** Spaces at the start of a paragraph stay spaces unless they would move it, e.g. into the list
 * above it. `before` is the Markdown from the block above up to this one. */
function settleLeads(before: string, block: string): string {
  const runs = new RegExp(LEAD + '+', 'g');
  return block.replace(runs, (run, at: number) => {
    const rest = (from: number, to?: number) => writeSpaces(block.slice(from, to).replace(runs, ''));
    const head = before + rest(0, at), tail = rest(at + run.length);
    return hasEquivalentMarkdownBody(head + tail, head + ' '.repeat(run.length) + tail) ? run : SPACE_REFERENCE + run.slice(1);
  });
}

/** The text for the file. `blocks` gives the ranges of the top-level blocks in the draft. `settled` has
 * the blocks that started with spaces the last time, as they were written, and gets those of this text.
 * Null when a placeholder is left over: it must never get into the file in the place of a text. */
export function publishDraft(draft: string, standIns: StandIns, settled: Map<string, string>,
  blocks: () => readonly { from: number; to: number }[]): string | null {
  if (!RESERVED.test(draft)) return draft;
  let text = standIns.expand(draft);
  if (text.includes(LEAD)) {
    const last = new Map(settled);
    settled.clear();
    let result = '', done = 0, above = 0;
    for (const { from, to } of blocks()) {
      if (from === to) continue; // An empty paragraph.
      const block = standIns.expand(draft.slice(from, to));
      if (block.includes(LEAD)) {
        const before = writeSpaces(standIns.expand(draft.slice(above, from))), key = before + LEAD + block;
        const spelled = settled.get(key) ?? last.get(key) ?? settleLeads(before, block);
        settled.set(key, spelled);
        result += standIns.expand(draft.slice(done, from)) + spelled;
        done = to;
      }
      above = from;
    }
    text = result + standIns.expand(draft.slice(done));
  }
  return text.includes(STAND_IN) ? null : writeSpaces(text);
}
