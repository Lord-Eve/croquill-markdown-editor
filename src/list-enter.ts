import { TextSelection, type Transaction } from '@milkdown/kit/prose/state';
import { splitListItem } from '@milkdown/kit/prose/schema-list';
import type { Node as RichNode } from '@milkdown/kit/prose/model';
import type { EditorView } from '@milkdown/kit/prose/view';

const isPlainEnter = (event: KeyboardEvent) =>
  event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;

/** Enter inside a text block of an ordered list item that would create a new item.
 * An empty last block is excluded: there Enter leaves the list (or the nesting level). */
export function isOrderedListEnter(view: EditorView, event: KeyboardEvent): boolean {
  if (!isPlainEnter(event) || event.isComposing || view.composing) return false;
  const { selection, schema } = view.state;
  if (!(selection instanceof TextSelection)) return false;
  const { $from, $to } = selection;
  if (!$from.sameParent($to) || !$from.parent.isTextblock || $from.depth < 3) return false;
  if ($from.node(-1).type !== schema.nodes.list_item || $from.node(-2).type !== schema.nodes.ordered_list) return false;
  return !($from.parent.content.size === 0 && $from.node(-1).childCount === $from.indexAfter(-1));
}

/** Match Milkdown's label sync (`order + index`) inside the same transaction, so a single
 * undo also restores the labels of the items after the new one. */
function syncOrderedLabels(tr: Transaction, list: RichNode, listPos: number): void {
  const order = Number(list.attrs.order ?? 1);
  let pos = listPos + 1;
  list.forEach((item, _offset, index) => {
    const label = `${order + index}.`;
    if (item.attrs.label !== label || item.attrs.listType !== 'ordered') {
      tr.setNodeMarkup(pos, undefined, { ...item.attrs, label, listType: 'ordered' });
    }
    pos += item.nodeSize;
  });
}

/** Split the current ordered list item, as the stock Enter binding does. */
export function splitOrderedListItem(view: EditorView): boolean {
  const { list_item: itemType, ordered_list: listType } = view.state.schema.nodes;
  return splitListItem(itemType)(view.state, tr => {
    const $pos = tr.selection.$from;
    for (let depth = $pos.depth; depth > 0; depth--) {
      if ($pos.node(depth).type !== listType) continue;
      syncOrderedLabels(tr, $pos.node(depth), $pos.before(depth));
      break;
    }
    view.dispatch(tr.scrollIntoView());
  });
}

const MARKER = /^(\d{1,9})([.)])([ \t]*)/;

/** An ordered list marker at the start of `source`; `length` excludes the spaces after it. */
export function orderedMarker(source: string): { number: number; digits: string; delimiter: string; length: number; spacing: string } | null {
  const match = MARKER.exec(source);
  return match ? { number: Number(match[1]), digits: match[1], delimiter: match[2], length: match[1].length + 1, spacing: match[3] } : null;
}

/** Write `number` in the style of `digits`: unchanged numbers keep their exact digits,
 * zero-padded numbers (`003`) keep their width. */
export function numberLike(number: number, digits: string): string {
  if (Number(digits) === number) return digits;
  return digits.length > 1 && digits.startsWith('0') ? String(number).padStart(digits.length, '0') : String(number);
}

/** Numbers for a list after items were inserted, following the list's own style:
 * consecutive lists stay consecutive from their first number, lists that repeat one
 * number keep repeating it, and otherwise a new item takes the previous number plus one.
 * `map[i]` is the old index of new item i, or undefined for an inserted item.
 * Returns null unless the change only inserts items. */
export function insertedItemNumbers(oldNumbers: number[], map: (number | undefined)[]): number[] | null {
  if (!oldNumbers.length || map.length <= oldNumbers.length) return null;
  // `map` may be sparse: read it by index.
  const olds = Array.from({ length: map.length }, (_, i) => map[i]);
  const matched = olds.filter((index): index is number => index !== undefined);
  if (matched.length !== oldNumbers.length || matched.some((index, i) => index !== i)) return null;
  const first = oldNumbers[0];
  const consecutive = oldNumbers.every((number, i) => number === first + i);
  const same = oldNumbers.length > 1 && oldNumbers.every(number => number === first);
  if (consecutive) return olds.map((_, i) => first + i);
  if (same) return olds.map(() => first);
  const result: number[] = [];
  olds.forEach((old, i) => result.push(old !== undefined ? oldNumbers[old] : i === 0 ? first : result[i - 1] + 1));
  return result;
}
