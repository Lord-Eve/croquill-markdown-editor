import { EMPTY_PARAGRAPH_MARK } from './empty-paragraphs';
import { guardLineStart, headingContentRange } from './inline-source';

interface SourceNode {
  type: string;
  children?: SourceNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

const CONTAINERS = new Set(['root', 'blockquote', 'list', 'listItem', 'table', 'tableRow', 'footnoteDefinition']);
const LITERALS = new Set(['code', 'math', 'html', 'thematicBreak', 'definition', 'croquillRawBlock']);
/** What the editor does not have as text. The writer spells it in its own way. */
const SPELLED = new Set(['break', 'image', 'imageReference', 'linkReference', 'footnoteReference', 'inlineMath']);
export const isInlineNode = (node: { type: string }) => !CONTAINERS.has(node.type) && !LITERALS.has(node.type) && !['paragraph', 'heading', 'tableCell'].includes(node.type);

/** The lines of a text block or an inline node without what only belongs to their place: container
 * markers, the padding of a cell, the fences of a heading. */
function textOf(node: SourceNode, body: string): string[] {
  let text = '', at = node.position!.start.offset!;
  const read = (child: SourceNode) => {
    if (!SPELLED.has(child.type)) { child.children?.forEach(read); return; }
    text += body.slice(at, child.position!.start.offset!) + (child.type === 'break' ? '\n' : '\uFFFC');
    at = child.position!.end.offset!;
  };
  read(node);
  text += body.slice(at, node.position!.end.offset!);
  if (node.type === 'heading') { const { from, to } = headingContentRange(text); text = text.slice(from, to); }
  if (node.type === 'tableCell') text = text.replace(/^\|?[ \t]*/, '').replace(/[ \t]*\|?$/, '');
  return text.split(/\r\n|\r|\n/).map((line, i) => (i ? line.replace(/^[ \t>]*/, '') : line).replace(isInlineNode(node) ? /$^/ : /[ \t]+$/, ''));
}

/** Whether two nodes with the same structure are also the same text. Inline Markdown is text in the
 * editor: a space more inside the parentheses of a link, or a backslash less, is an edit that the
 * syntax tree does not show. */
export function sameSource(a: SourceNode, b: SourceNode, oldBody: string, nextBody: string): boolean {
  if (LITERALS.has(a.type)) return true;
  if (CONTAINERS.has(a.type)) return (a.children ?? []).every((child, i) => sameSource(child, b.children![i], oldBody, nextBody));
  if (a.position?.start.offset == null || b.position?.start.offset == null) return true;
  const left = textOf(a, oldBody), right = textOf(b, nextBody);
  return left.length === right.length && left.every((line, i) => line === right[i] || guardLineStart(line, line, !i) === right[i]);
}

/** New text with the line ending of the file. A file can have more than one kind: a pasted one that is among
 * them stays as it is. */
export const withLineEnding = (text: string, eol: string, file: string) => text.replace(/\r\n|\r|\n/g, own =>
  own !== '\n' && (own === '\r' ? /\r(?!\n)/ : /\r\n/).test(file) ? own : eol);

/** The letters of a text in the order in which they are there, without those of tags for line breaks and of
 * character references. The digits of list items, and whether a checkbox has a capital letter in it, are up
 * to the spelling. */
const lettersOf = (text: string) =>
  (text.replaceAll(EMPTY_PARAGRAPH_MARK, '').replace(/<br ?\/?>|&#x[\da-f]+;/gi, '').match(/\p{L}+/gu) ?? []).join('').toLowerCase();

/** Whether two ways to write a document have the same text, whatever a parser makes of them. */
export const haveSameLetters = (a: string, b: string) => lettersOf(a) === lettersOf(b);
