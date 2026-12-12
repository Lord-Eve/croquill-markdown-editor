import type { Node as RichNode } from '@milkdown/kit/prose/model';
import type { Transaction } from '@milkdown/kit/prose/state';
import type { Mapping } from '@milkdown/kit/prose/transform';
import { parseMarkdownAst, splitFrontmatter } from './fidelity';
import { indexMarkdown } from './local-markdown';
import { insertedItemNumbers, numberLike } from './list-enter';

interface AstNode {
  type: string;
  ordered?: boolean | null;
  children?: AstNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** A list item's marker in the source: a bullet, or a number and its delimiter. */
export interface ItemMarker {
  /** Source offset of the marker in the whole text. */
  from: number;
  text: string;
  /** The bullet (`-`, `*`, `+`) or the delimiter after the number (`.`, `)`). */
  mark: string;
  number: number | null;
  digits: string;
}

const MARKER = /^(?:([-*+])|(\d{1,9})([.)]))(?=[ \t\r\n]|$)/;

/** The source marker of each list item in the top-level block `block`, by the item's
 * position in `doc`. Items pair up in document order; a block whose items do not pair up
 * with the source gives no markers. */
export function listItemMarkers(text: string, doc: RichNode, block: number): Map<number, ItemMarker> {
  const result = new Map<number, ItemMarker>();
  const index = indexMarkdown(text, doc);
  const range = index?.ranges[block];
  if (!range || range.blocked || block >= doc.childCount) return result;
  const { prefix, body } = splitFrontmatter(text);
  const ast = (parseMarkdownAst(body).children as AstNode[]).find(node => node.position?.start.offset === range.from - prefix.length);
  if (!ast) return result;
  let at = 0;
  for (let i = 0; i < block; i++) at += doc.child(i).nodeSize;
  const rich: { pos: number; ordered: boolean }[] = [];
  doc.child(block).descendants((node, pos, parent) => {
    if (node.type.name === 'list_item') rich.push({ pos: at + 1 + pos, ordered: parent?.type.name === 'ordered_list' });
  });
  const source: { node: AstNode; ordered: boolean }[] = [];
  (function visit(node: AstNode): void {
    node.children?.forEach(child => {
      if (child.type === 'listItem') source.push({ node: child, ordered: !!node.ordered });
      visit(child);
    });
  })({ type: 'root', children: [ast] });
  if (rich.length !== source.length || rich.some((item, k) => item.ordered !== source[k].ordered)) return result;
  rich.forEach((item, k) => {
    const offset = source[k].node.position?.start.offset;
    if (offset == null) return;
    const from = prefix.length + offset, match = MARKER.exec(text.slice(from));
    if (!match) return;
    result.set(item.pos, {
      from, text: match[0], mark: match[1] ?? match[3],
      number: match[2] === undefined ? null : Number(match[2]), digits: match[2] ?? '',
    });
  });
  return result;
}

interface ListInfo { pos: number; node: RichNode; items: number[] }

function listsIn(doc: RichNode, block: number): ListInfo[] {
  let at = 0;
  for (let i = 0; i < block; i++) at += doc.child(i).nodeSize;
  const lists: ListInfo[] = [];
  const visit = (node: RichNode, pos: number) => {
    if (['bullet_list', 'ordered_list'].includes(node.type.name)) {
      const items: number[] = [];
      node.forEach((child, offset) => { if (child.type.name === 'list_item') items.push(pos + 1 + offset); });
      lists.push({ pos, node, items });
    }
  };
  visit(doc.child(block), at);
  doc.child(block).descendants((node, pos) => { visit(node, at + 1 + pos); });
  return lists;
}

/** Typora's rule (work order 15): when every item has the same number, keep it;
 * otherwise number the list consecutively from its first number. */
const keepOrCount = (numbers: number[], first = numbers[0]) =>
  numbers.every(number => number === numbers[0]) ? numbers.map(() => first) : numbers.map((_, k) => first + k);

export interface ListMovePlan {
  /** New item position → the marker to write there. */
  markers: Map<number, string>;
  /** New ordered list position → its first number. */
  orders: Map<number, number>;
}

/** Markers after Tab (`sink`) or Shift+Tab out of a nested list (`lift`), as official
 * Typora writes them (work order 16 B, C). A list that keeps exactly its old items keeps
 * its markers. A list that continues an old list (same first item) uses that list's bullet
 * or delimiter; one that starts at a moved item keeps that item's own. Numbers:
 * - items left a list: keep-or-count over the remaining numbers (a removed tail changes nothing);
 * - Tab into an existing sublist: keep-or-count over the old numbers, the moved items' included;
 * - Shift+Tab into the outer list: as Enter inserts (`insertedItemNumbers`);
 * - Tab into a new sublist: from 1;
 * - the siblings that follow a Shift+Tab item, now its sublist: from 1, or the number the whole
 *   old sublist shared. */
export function planListMove(before: RichNode, after: RichNode, mapping: Mapping, old: Map<number, ItemMarker>,
  move: 'sink' | 'lift', block: number): ListMovePlan {
  const plan: ListMovePlan = { markers: new Map(), orders: new Map() };
  const oldLists = listsIn(before, block);
  const owner = new Map<number, { list: ListInfo; index: number }>();
  for (const list of oldLists) list.items.forEach((pos, index) => owner.set(pos, { list, index }));
  const origin = new Map<number, number>();
  for (const pos of owner.keys()) {
    const result = mapping.mapResult(pos + 1, 1);
    if (result.deleted) continue;
    const $pos = after.resolve(result.pos);
    if ($pos.parent.type.name !== 'list_item' || $pos.parentOffset !== 0) continue;
    const item = before.nodeAt(pos)!;
    if (!$pos.parent.firstChild || !item.firstChild || !$pos.parent.firstChild.eq(item.firstChild)) continue;
    origin.set($pos.before(), pos);
  }
  for (const list of listsIn(after, block)) {
    const sources = list.items.map(pos => origin.get(pos));
    if (sources.some(pos => pos !== undefined && !old.has(pos))) continue;
    const from = sources.map(pos => pos === undefined ? undefined : owner.get(pos)!);
    const first = from[0];
    if (!first) continue;
    const base = first.list;
    if (from.every((entry, k) => entry?.list === base && entry.index === k) && base.items.length === list.items.length) continue;
    const continued = first.index === 0;
    // An item without an old counterpart comes from splitting one: when Shift+Tab lifts an item
    // out of a parent that has more content after its sublist, that content becomes a new item.
    const markers = sources.map(pos => pos === undefined ? undefined : old.get(pos)!);
    if (markers.includes(undefined) && !(continued && move === 'lift')) continue;
    const mark = continued ? old.get(base.items[0])?.mark : markers[0]!.mark;
    if (!mark) continue;
    let numbers: number[] | null = null;
    if (list.node.type.name === 'ordered_list') {
      const olds = markers.map(marker => marker ? marker.number : 0);
      if (olds.some(number => number === null)) continue;
      const own = olds as number[];
      const foreign = from.some(entry => entry?.list !== base);
      if (continued && !foreign) {
        const removedTail = from.every((entry, k) => entry!.index === k);
        numbers = removedTail ? own : keepOrCount(own);
      } else if (continued && move === 'lift') {
        const baseNumbers = base.items.map(pos => old.get(pos)?.number ?? null);
        const inserted = baseNumbers.some(number => number === null) ? null :
          insertedItemNumbers(baseNumbers as number[], from.map(entry => entry?.list === base ? entry.index : undefined));
        if (!inserted && markers.includes(undefined)) continue;
        numbers = inserted ?? keepOrCount(own);
      } else if (continued) {
        numbers = keepOrCount(own);
      } else if (move === 'sink') {
        numbers = keepOrCount(own, 1);
      } else {
        const original = base.items.map(pos => old.get(pos)?.number ?? null);
        const shared = original.every(number => number !== null && number === original[0]);
        numbers = shared ? own.map(() => original[0]!) : own.map((_, k) => 1 + k);
      }
      plan.orders.set(list.pos, numbers[0]);
    }
    list.items.forEach((pos, k) => {
      plan.markers.set(pos, numbers ? numberLike(numbers[k], markers[k]?.digits ?? String(numbers[k])) + mark : mark);
    });
  }
  return plan;
}

/** Keep the editor's list numbers (`order`, item labels) in step with the planned markers,
 * in the same transaction, so one undo restores both. */
export function applyListOrders(tr: Transaction, plan: ListMovePlan): void {
  for (const [pos, order] of plan.orders) {
    const list = tr.doc.nodeAt(pos);
    if (!list || list.type.name !== 'ordered_list') continue;
    if (list.attrs.order !== order) tr.setNodeMarkup(pos, undefined, { ...list.attrs, order });
    let item = pos + 1;
    list.forEach((child, _offset, index) => {
      const label = `${order + index}.`;
      if (child.type.name === 'list_item' && (child.attrs.label !== label || child.attrs.listType !== 'ordered')) {
        tr.setNodeMarkup(item, undefined, { ...child.attrs, label, listType: 'ordered' });
      }
      item += child.nodeSize;
    });
  }
}

/** Write the planned markers into `text`, the Markdown of `doc`. Only the marker bytes change. */
export function writeListMarkers(text: string, doc: RichNode, block: number, plan: ListMovePlan): string {
  if (!plan.markers.size) return text;
  const current = listItemMarkers(text, doc, block);
  const changes: { from: number; to: number; text: string }[] = [];
  for (const [pos, marker] of plan.markers) {
    const found = current.get(pos);
    if (!found) return text;
    if (found.text !== marker) changes.push({ from: found.from, to: found.from + found.text.length, text: marker });
  }
  let result = text;
  for (const change of changes.sort((a, b) => b.from - a.from)) result = result.slice(0, change.from) + change.text + result.slice(change.to);
  return result;
}
