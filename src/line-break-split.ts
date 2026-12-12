import { TextSelection } from '@milkdown/kit/prose/state';
import { canSplit } from '@milkdown/kit/prose/transform';
import type { Node as RichNode } from '@milkdown/kit/prose/model';
import type { EditorView } from '@milkdown/kit/prose/view';
import { sourceEnterMarkers } from './inline-source-view';

/** Delete the line break at `from`..`to` and split the text block there, in one undo step.
 * The caret ends at the start of the second block. Inside a list item the item is split,
 * as Enter does there (work order 13). */
export function splitAtLineBreak(view: EditorView, from: number, to: number): boolean {
  const { schema } = view.state;
  const tr = view.state.tr.delete(from, to);
  let splitPos = from;
  const $split = tr.doc.resolve(splitPos);
  const markers = sourceEnterMarkers($split.parent, $split.parentOffset);
  if (markers) {
    tr.insertText(markers.closing + markers.opening, splitPos);
    splitPos += markers.closing.length;
    tr.setSelection(TextSelection.create(tr.doc, splitPos));
  }
  const $target = tr.doc.resolve(splitPos);
  if ($target.depth >= 2 && $target.node(-1).type === schema.nodes.list_item) {
    const nextType = splitPos === $target.end() ? $target.node(-1).contentMatchAt(0).defaultType : null;
    const types = nextType ? [null, { type: nextType }] : undefined;
    if (!canSplit(tr.doc, splitPos, 2, types)) return false;
    tr.split(splitPos, 2, types);
  } else {
    if (!canSplit(tr.doc, splitPos, 1)) return false;
    tr.split(splitPos, 1);
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

const isBreak = (node: RichNode | null | undefined) => node?.type.name === 'hardbreak';

/** The line breaks of a paragraph as content offsets. A `<br>` tag at the end of a source
 * line is followed by that line's own newline (a soft break); together they are one break. */
function lineBreaks(paragraph: RichNode): { from: number; to: number }[] {
  const breaks: { from: number; to: number }[] = [];
  let offset = 0;
  for (let i = 0; i < paragraph.childCount; i++) {
    const child = paragraph.child(i);
    if (isBreak(child)) {
      const next = paragraph.maybeChild(i + 1);
      if (child.attrs.croquillHtmlBreak && isBreak(next) && next!.attrs.isInline && !next!.attrs.croquillHtmlBreak) {
        breaks.push({ from: offset, to: offset + 2 });
        offset += 2;
        i++;
        continue;
      }
      breaks.push({ from: offset, to: offset + 1 });
    }
    offset += child.nodeSize;
  }
  return breaks;
}

/** Shift+Enter that would leave an empty line inside a paragraph splits it into two
 * paragraphs instead, as official Typora does (work order 16 A): a second Shift+Enter at the
 * end of a paragraph, or Shift+Enter between two lines of text. The line break at that point
 * is removed, as Enter removes it (work order 13). Only plain paragraphs, including those in
 * quotes and alerts; lists, tables and headings keep their own Shift+Enter. */
export function handleShiftEnterSplit(view: EditorView, event: KeyboardEvent): boolean {
  if (event.key !== 'Enter' || !event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.isComposing || view.composing) return false;
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type.name !== 'paragraph') return false;
  for (let depth = $from.depth - 1; depth > 0; depth--) {
    if (!['blockquote', 'croquill_alert'].includes($from.node(depth).type.name)) return false;
  }
  const paragraph = $from.parent, caret = $from.parentOffset;
  const breaks = lineBreaks(paragraph);
  if (!breaks.length) return false;
  // Line k runs from the end of break k-1 to the start of break k.
  const lines = Array.from({ length: breaks.length + 1 }, (_, k) => ({
    from: k ? breaks[k - 1].to : 0,
    to: k < breaks.length ? breaks[k].from : paragraph.content.size,
  }));
  const line = lines.findIndex(range => range.from <= caret && caret <= range.to);
  if (line < 0) return false; // Between a `<br>` tag and its newline.
  const empty = (k: number) => lines[k].from === lines[k].to;
  const last = lines.length - 1;
  let removed: { from: number; to: number } | undefined;
  if (line === last && empty(line) && lines.slice(0, line).some((_, k) => !empty(k))) removed = breaks[line - 1];
  else if (!empty(line) && caret === lines[line].from && line > 0 && !empty(line - 1)) removed = breaks[line - 1];
  else if (!empty(line) && caret === lines[line].to && line < last && !empty(line + 1)) removed = breaks[line];
  if (!removed) return false;
  const start = $from.start();
  if (!splitAtLineBreak(view, start + removed.from, start + removed.to)) return false;
  event.preventDefault();
  return true;
}
