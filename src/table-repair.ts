import type { Ctx } from '@milkdown/kit/ctx';
import { editorStateOptionsCtx } from '@milkdown/kit/core';
import { tableSchema } from '@milkdown/kit/preset/gfm';
import { isHistoryTransaction } from '@milkdown/kit/prose/history';
import type { Node as RichNode } from '@milkdown/kit/prose/model';
import { Plugin, type Transaction } from '@milkdown/kit/prose/state';
import { tableEditingKey } from '@milkdown/kit/prose/tables';
import { hasBareRow } from './rich-match';

/** Whether undo or redo made this change, or a plugin did in answer to one. */
const isTravel = (transaction: Transaction): boolean => {
  const root: Transaction | undefined = transaction.getMeta('appendedTransaction');
  return isHistoryTransaction(transaction) || !!root && isHistoryTransaction(root);
};

/** The stock table plugin gives short rows their missing cells after every change. Undo takes such cells away
 * together with the edit they came with, and the plugin put them back at once. The older steps know nothing of
 * these, so from there on undo changed text in other places. What undo and redo bring back was there before and
 * needs no repair. The rest of the plugin stays, such as its care for the selection. */
function withoutRepairAfterUndo(plugin: Plugin): Plugin {
  const append = plugin.spec.appendTransaction!;
  return new Plugin({
    ...plugin.spec,
    // The plugin repairs what lies between the two states.
    appendTransaction: (transactions, before, state) => append.call(plugin, transactions, transactions.some(isTravel) ? state : before, state),
  });
}

export function configureTables(ctx: Ctx): void {
  // In its own place: the plugins in front of it and behind it handle the same keys.
  ctx.update(editorStateOptionsCtx, previous => given => {
    const options = previous(given);
    return { ...options, plugins: options.plugins?.map(plugin => plugin.spec.key === tableEditingKey ? withoutRepairAfterUndo(plugin) : plugin) };
  });
  ctx.update(tableSchema.key, previous => inner => {
    const schema = previous(inner), { parseMarkdown: read, toMarkdown: write } = schema;
    return {
      ...schema,
      attrs: { ...schema.attrs, headerOnly: { default: false, validate: 'boolean' } },
      parseDOM: [{ tag: 'table', getAttrs: dom => ({ headerOnly: dom.hasAttribute('data-header-only') }) }],
      toDOM: node => ['table', node.attrs.headerOnly ? { 'data-header-only': '' } : {}, ['tbody', 0]],
      // The editor always has a row below the header. It gets cells at once: without them the buttons of the table
      // do not work, and the first edit would have to add them.
      parseMarkdown: { ...read, runner: (state, node, type) => {
        const [header, ...rows] = node.children!, align = node.align as (string | null)[], headerOnly = !rows.length;
        if (headerOnly) rows.push({ type: 'tableRow', children: header.children!.map(() => ({ type: 'tableCell', children: [] })) });
        state.openNode(type, { headerOnly }).next([header, ...rows].map((row, i) => ({ ...row, align, isHeader: !i }))).closeNode();
      } },
      // A row without cells is not written.
      toMarkdown: { ...write, runner: (state, node) => write.runner(state, hasBareRow(node) ?
        node.copy(node.content.replaceChild(1, node.child(1).type.create())) : node) },
    };
  });
}
