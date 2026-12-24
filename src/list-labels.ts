import type { Node as RichNode } from '@milkdown/kit/prose/model';
import { isHistoryTransaction } from '@milkdown/kit/prose/history';
import { Plugin } from '@milkdown/kit/prose/state';
import { AttrStep, StepResult, type Mappable } from '@milkdown/kit/prose/transform';

/** Sets an attribute of a list item. An undone edit of a table can leave a row more than there was, and then all
 * places below it are wrong in the steps before that. The stock step throws an error where it finds a text, and undo
 * is stuck from there on. This one has no effect. */
class ItemStep extends AttrStep {
  apply(doc: RichNode) { return doc.nodeAt(this.pos)?.type.name === 'list_item' ? super.apply(doc) : StepResult.fail('No list item'); }
  invert(doc: RichNode) { return new ItemStep(this.pos, this.attr, doc.nodeAt(this.pos)!.attrs[this.attr]); }
  map(mapping: Mappable) {
    const { pos, deletedAfter } = mapping.mapResult(this.pos, 1);
    return deletedAfter ? null : new ItemStep(pos, this.attr, this.value);
  }
}

/** Keeps the numbers in front of ordered list items up to date, and makes an ordered list of a bullet
 * list that starts with an item from one. It takes the place of Milkdown's `syncListOrderPlugin`. In the
 * second case that one took positions inside the list for positions in the document, and so gave the
 * attributes of a list item to the first block of the file: an HTML block there lost its content, a
 * heading its level.
 * That one also kept its steps out of the history. An undone move brought the items back with the numbers of
 * the list they had been in, and an earlier click on a checkbox could not be undone in an item that had been
 * replaced by a copy. Here they belong to the edit they follow, and only set attributes. Undo and redo then
 * bring back the kind of every list as it was. */
export const listLabelPlugin = () => new Plugin({
  appendTransaction: (transactions, _before, state) => {
    const isRestored = transactions.some(isHistoryTransaction);
    if (!isRestored && transactions.some(tr => tr.getMeta('addToHistory') === false || !tr.isGeneric)) return null;
    const { ordered_list: ordered, bullet_list: bullet, list_item: item } = state.schema.nodes, { tr } = state;
    const number = (list: RichNode, pos: number, first: number) => list.forEach((child, offset, index) => {
      if (child.type !== item) return;
      for (const [name, value] of [['label', `${first + index}.`], ['listType', 'ordered']]) {
        if (child.attrs[name] !== value) tr.step(new ItemStep(pos + 1 + offset, name, value));
      }
    });
    state.doc.descendants((node, pos) => {
      if (node.type === ordered) number(node, pos, node.attrs.order ?? 1);
      else if (!isRestored && node.type === bullet && node.firstChild?.type === item && node.firstChild.attrs.listType === 'ordered') {
        tr.setNodeMarkup(pos, ordered, { spread: true });
        number(node, pos, 1);
      }
      return !node.isTextblock;
    });
    return tr.docChanged ? tr.setMeta('addToHistory', transactions.some(({ docChanged }) => docChanged)) : null;
  },
});
