import type { Ctx } from '@milkdown/kit/ctx';
import { imageSchema } from '@milkdown/kit/preset/commonmark';
import { Fragment, Slice, type Node as RichNode } from '@milkdown/kit/prose/model';
import type { EditorView as RichView } from '@milkdown/kit/prose/view';

/** One line of plain text from another program can start or end with spaces, which a parser drops. This puts them
 * back around the parsed text. Whatever is not a single paragraph is left to the clipboard plugin, and so is
 * anything that comes with a format of its own. */
export function pasteLine(view: RichView, event: ClipboardEvent, parse: (text: string) => RichNode): boolean {
  const data = event.clipboardData!, text = data.getData('text/plain');
  if (data.getData('text/html') || data.getData('vscode-editor-data')) return false;
  // Text of several lines does not match.
  const line = /^([ \t]*)(.*?)([ \t]*)$/.exec(text);
  if (!line || !line[1] && !line[3]) return false;
  const [, lead, body, trail] = line, { state } = view, { schema, selection: { $from, $to } } = state;
  // Indented code in the place of all the text of a paragraph becomes a code block.
  const above = Math.max(0, $from.depth - 1);
  if (!$from.parentOffset && $to.parentOffset === $to.parent.content.size && parse(text).firstChild?.type.spec.code &&
      $from.node(above).canReplaceWith($from.index(above), $from.indexAfter(above), schema.nodes.code_block)) return false;
  let content = Fragment.empty;
  if (body) {
    const doc = parse(body);
    if (doc.childCount !== 1 || doc.firstChild!.type !== schema.nodes.paragraph) return false;
    ({ content } = doc.firstChild!);
  }
  const spaces = (text: string) => text ? Fragment.from(schema.text(text)) : Fragment.empty;
  content = spaces(lead).append(content).append(spaces(trail));
  // As the clipboard plugin does it.
  const tr = content.childCount === 1 && content.firstChild!.isText ? state.tr.replaceSelectionWith(content.firstChild!, true) :
    state.tr.replaceSelection(new Slice(Fragment.from(schema.nodes.paragraph.create(null, content)), 1, 1));
  view.dispatch(tr.scrollIntoView());
  event.preventDefault();
  return true;
}

/** Pasted Markdown goes through the DOM, where a picture without a title has an empty one. The stock rule then
 * takes its text for the title. */
export function configureImageText(ctx: Ctx): void {
  ctx.update(imageSchema.key, previous => inner => {
    const schema = previous(inner);
    return {
      ...schema,
      parseDOM: schema.parseDOM!.map(rule => ({ ...rule, getAttrs: (dom: HTMLElement) => {
        const attrs = (rule.getAttrs as (dom: HTMLElement) => Record<string, unknown>)(dom);
        return { ...attrs, title: dom.getAttribute('title') ?? attrs.title };
      } }) as typeof rule),
    };
  });
}
