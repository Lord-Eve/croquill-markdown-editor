import type { Ctx } from '@milkdown/kit/ctx';
import type { Root } from '@milkdown/kit/transformer';
import { hardbreakFilterNodes, hardbreakSchema, headingSchema, paragraphSchema } from '@milkdown/kit/preset/commonmark';
import { tableCellSchema, tableHeaderSchema } from '@milkdown/kit/preset/gfm';
import { Fragment, type Node as RichNode } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { isBareHtmlBreak } from './fidelity';
import { EMPTY_PARAGRAPH_MARK } from './empty-paragraphs';
import { isEmptyRichParagraph, marksEmptyParagraphs } from './empty-paragraph-writer';

interface BreakTreeNode {
  type: string;
  value?: string;
  data?: Record<string, unknown>;
  children?: BreakTreeNode[];
  position?: unknown;
}

/** Avoid the default command's paragraph splitting in cells and trailing breaks. */
export function handleHtmlBreakKey(view: EditorView, event: KeyboardEvent): boolean {
  if (event.key !== 'Enter' || !event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  const { selection, schema, tr } = view.state;
  if (!(selection instanceof TextSelection)) return false;
  const { $from } = selection;
  let inCell = false;
  for (let depth = $from.depth; depth > 0; depth--) {
    if (['table_cell', 'table_header'].includes($from.node(depth).type.name)) { inCell = true; break; }
  }
  if (!inCell && !['paragraph', 'heading'].includes($from.parent.type.name)) return false;
  // Stop the editor keymaps while leaving the native IME event untouched.
  if (event.isComposing || view.composing) return true;
  event.preventDefault();
  const attrs = !inCell && $from.parent.type.name === 'paragraph' ? { isInline: true } : { croquillHtmlBreak: '<br />' };
  view.dispatch(tr.setMeta('hardbreak', true).replaceSelectionWith(schema.nodes.hardbreak.create(attrs), false).scrollIntoView());
  return true;
}

/** Run after raw-block protection and before Milkdown's HTML transforms. */
export function parseHtmlBreaks() {
  return (tree: Root) => {
    function visit(parent: BreakTreeNode): void {
      parent.children = parent.children?.map(child => {
        if (child.type === 'html' && isBareHtmlBreak(child.value || '')) {
          const lineBreak: BreakTreeNode = {
            type: 'break', data: { croquillHtmlBreak: child.value }, position: child.position,
          };
          // A bare tag on its own line is an HTML block in CommonMark.
          return ['root', 'blockquote', 'listItem', 'footnoteDefinition'].includes(parent.type)
            ? { type: 'paragraph', children: [lineBreak], position: child.position }
            : lineBreak;
        }
        visit(child);
        return child;
      });
    }
    visit(tree as unknown as BreakTreeNode);
    return tree;
  };
}

/** A line break where the source has to stay on one line. One with a tag of its own keeps it. */
const tagBreak = (node: RichNode) => node.type.name !== 'hardbreak' || isBareHtmlBreak(String(node.attrs.croquillHtmlBreak || '')) ? node :
  node.type.create({ ...node.attrs, isInline: false, croquillHtmlBreak: '<br />' }, null, node.marks);

/** Keep each original tag on its own node, so deleting the break deletes the tag. */
export function configureHtmlBreaks(ctx: Ctx): void {
  ctx.update(hardbreakFilterNodes.key, nodes => nodes.filter(name => name !== 'table'));
  ctx.update(hardbreakSchema.key, previous => innerCtx => {
    const schema = previous(innerCtx);
    return {
      ...schema,
      attrs: { ...schema.attrs, croquillHtmlBreak: { default: '', validate: 'string' } },
      toDOM: node => node.attrs.isInline ? ['br', { 'data-is-inline': 'true' }] : schema.toDOM!(node),
      parseDOM: [{ tag: 'br[data-is-inline="true"]', attrs: { isInline: true } }, ...schema.parseDOM || []],
      parseMarkdown: {
        ...schema.parseMarkdown,
        runner: (state, node, type) => {
          const raw = (node.data as Record<string, unknown> | undefined)?.croquillHtmlBreak;
          if (typeof raw === 'string' && isBareHtmlBreak(raw)) state.addNode(type, { croquillHtmlBreak: raw });
          else schema.parseMarkdown.runner(state, node, type);
        },
      },
      toMarkdown: {
        ...schema.toMarkdown,
        runner: (state, node) => {
          const raw = String(node.attrs.croquillHtmlBreak || '');
          if (isBareHtmlBreak(raw)) state.addNode('html', undefined, raw);
          else schema.toMarkdown.runner(state, node);
        },
      },
    };
  });
  // The stock writer drops a final hardbreak. Encode the trailing run as HTML
  // so every visible break survives Markdown parsing, including new ones.
  ctx.update(paragraphSchema.key, previous => innerCtx => {
    const schema = previous(innerCtx);
    return {
      ...schema,
      toMarkdown: {
        ...schema.toMarkdown,
        runner: (state, node) => {
          // An empty paragraph is a blank line. In list items, footnotes and table cells, where a
          // blank line does not come back as a paragraph, the stock writer puts `<br />`.
          if (isEmptyRichParagraph(node)) {
            if (!['root', 'blockquote', 'croquillAlert'].includes(String(state.top()?.type))) {
              schema.toMarkdown.runner(state, node.copy(Fragment.empty));
              return;
            }
            state.openNode('paragraph');
            if (marksEmptyParagraphs()) state.addNode('html', undefined, EMPTY_PARAGRAPH_MARK);
            state.closeNode();
            return;
          }
          let content = node.content;
          let trailing = true;
          // A line containing only leading break tags can open a CommonMark HTML block.
          const firstContent = node.content.content.findIndex(child =>
            child.type.name !== 'hardbreak' && !(child.isText && /^[ \t]+$/.test(child.text!)));
          // In a quote (or a `> [!NOTE]` alert), an empty line between text lines keeps a
          // line of its own (`>\`), so no `<br />` is glued to the start of the following line.
          const quoted = ['blockquote', 'croquillAlert'].includes(String(state.top()?.type));
          for (let index = node.childCount - 1; index >= 0; index--) {
            const child = node.child(index);
            if (child.type.name !== 'hardbreak') { trailing = false; continue; }
            const previous = node.maybeChild(index - 1);
            const emptyLine = !previous || previous.type.name === 'hardbreak' && !previous.attrs.croquillHtmlBreak;
            if (!trailing && !(child.attrs.isInline && (emptyLine || firstContent === -1 || index < firstContent))) continue;
            if (isBareHtmlBreak(String(child.attrs.croquillHtmlBreak || ''))) continue;
            const ownLine = quoted && !trailing && emptyLine && firstContent !== -1 && index > firstContent;
            content = content.replaceChild(index, child.type.create({ ...child.attrs, isInline: false, croquillHtmlBreak: ownLine ? '' : '<br />' }, null, child.marks));
          }
          if (content === node.content && node.lastChild?.type.name !== 'hardbreak') schema.toMarkdown.runner(state, node);
          else state.openNode('paragraph').next(content).closeNode();
        },
      },
    };
  });
  // A cell's inline content is serialized directly. Keep trailing breaks as
  // well, including a newly inserted Shift+Enter at the end of the cell. A row is
  // one line of source, so every line break in it needs a tag, wherever it came from.
  for (const cell of [tableCellSchema, tableHeaderSchema]) {
    ctx.update(cell.key, previous => innerCtx => {
      const schema = previous(innerCtx);
      return {
        ...schema,
        toMarkdown: {
          ...schema.toMarkdown,
          runner: (state, node) => {
            const paragraph = node.firstChild;
            if (node.childCount === 1 && paragraph?.type.name === 'paragraph') {
              state.openNode('tableCell').next(Fragment.fromArray(paragraph.content.content.map(tagBreak))).closeNode();
            } else schema.toMarkdown.runner(state, node);
          },
        },
      };
    });
  }
  ctx.update(headingSchema.key, previous => innerCtx => {
    const schema = previous(innerCtx);
    return { ...schema, toMarkdown: { ...schema.toMarkdown, runner: (state, node) => {
      // The stock heading writer also drops its last break, including an explicit HTML tag.
      // An ATX heading is one line. A heading with an underline can have several, but no empty one.
      const depth = node.attrs.level, { content } = node.content;
      const last = content.map(child => child.type.name !== 'hardbreak').lastIndexOf(true);
      state.openNode('heading', undefined, { depth }).next(Fragment.fromArray(content.map((child, i) =>
        depth > 2 || i > last || !i || content[i - 1].type.name === 'hardbreak' ? tagBreak(child) : child))).closeNode();
    } } };
  });
}
