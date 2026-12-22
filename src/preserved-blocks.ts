import { alertTypeOf } from './alert-types';
import { tocMarkerOf } from './document-syntax';
import { isHtmlComment } from './html-comments';
import { inlineHtmlRanges, isInlineHtmlRun, renderedHtmlTagRanges, type InlineHtmlRange } from './inline-html-ranges';

interface SyntaxNode {
  type: string;
  value?: string;
  children?: SyntaxNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}
export interface PreservedBlock { from: number; to: number; raw: string; categories: string[] }

/** Only these attribute-free spellings can be edited as a literal HTML break. */
export function isBareHtmlBreak(value: string): boolean { return /^<br(?: ?\/)?>$/i.test(value); }

export type SourceRange = { from: number; to: number };

export function categoriesOf(node: SyntaxNode, source: string, renderedTags?: SourceRange[]): Set<string> {
  const categories = new Set<string>();
  const text: string[] = [];
  function visit(child: SyntaxNode, html?: { tags: Set<number>; literals: InlineHtmlRange[] } | null): void {
    if (tocMarkerOf(child, source)) return;
    if (isInlineHtmlRun(child)) {
      const ranges = inlineHtmlRanges(child, source);
      const tags = ranges && renderedHtmlTagRanges(ranges);
      html = ranges && tags ? { tags: new Set(tags.map(tag => tag.from)), literals: ranges.filter(range => !range.element) } : null;
      if (tags && renderedTags) for (const tag of tags) renderedTags.push(tag);
    }
    if (['code', 'inlineCode', 'math', 'inlineMath'].includes(child.type)) { text.push('\n'); return; }
    const from = child.position?.start.offset, to = child.position?.end.offset;
    if (from != null && to != null && html?.literals.some(range => range.from <= from && to <= range.to)) { text.push('\0'); return; }
    if (child.type === 'html' && !isBareHtmlBreak(child.value || '') && !isHtmlComment(child.value || '') && !html?.tags.has(from ?? -1)) {
      categories.add('HTML');
      // Malformed inline syntax still belongs to a protected Markdown block.
      // Only actual HTML blocks should use the block renderer.
      if (html === null) categories.add('行内 HTML 边界');
    }
    if (child.type === 'blockquote' && /^\[![A-Z]+\]/.test(child.children?.[0]?.children?.[0]?.value || '') && !alertTypeOf(child, source)) categories.add('提示块');
    if (child.type === 'text') text.push(child.value || '');
    child.children?.forEach(nested => visit(nested, html));
  }
  visit(node);
  const prose = text.join('');
  if (/\[TOC\]/i.test(prose)) categories.add('目录');
  return categories;
}

const preservedByTree = new WeakMap<object, PreservedBlock[]>();

/** Parsed HTML and extension-bearing blocks are opaque locally, never executed. `body` is the
 * text the tree's offsets belong to. */
export function preservedBlocksOf(tree: { children: readonly unknown[] }, body: string): PreservedBlock[] {
  const cached = preservedByTree.get(tree);
  if (cached) return cached;
  const nodes = tree.children as SyntaxNode[];
  const blocks: PreservedBlock[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const categories = categoriesOf(node, body);
    if (!categories.size) continue;
    let last = i;
    // CommonMark can split HTML containers around blank lines. Keep the complete
    // paired region together, including Markdown-like text between the tags.
    if (node.type === 'html') {
      const tag = /^\s*<([A-Za-z][\w-]*)(?:\s[^>]*|\s*)>/.exec(node.value || '')?.[1];
      if (tag && !['br', 'hr', 'img', 'input', 'meta', 'link', 'area', 'base', 'embed', 'source', 'wbr'].includes(tag.toLowerCase())) {
        const tokens = new RegExp(`<(/?)${tag}(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
        let balance = 0;
        for (let j = i; j < nodes.length; j++) {
          if (nodes[j].type !== 'html') continue;
          const html = (nodes[j].value || '').replace(/<!--[\s\S]*?-->/g, '');
          for (const token of html.matchAll(tokens)) {
            if (token[1]) balance--;
            else if (!/\/\s*>$/.test(token[0])) balance++;
          }
          if (balance <= 0) { last = j; break; }
        }
      }
    }
    const from = node.position?.start.offset;
    let to = nodes[last].position?.end.offset;
    if (from == null || to == null) continue;
    for (let j = i + 1; j <= last; j++) categoriesOf(nodes[j], body).forEach(value => categories.add(value));
    // Keep original separator whitespace too (e.g. CRLF between a footnote reference and definition).
    const nextStart = nodes[last + 1]?.position?.start.offset ?? body.length;
    if (/^[ \t\r\n]*$/.test(body.slice(to, nextStart))) to = nextStart;
    blocks.push({ from, to, raw: body.slice(from, to), categories: [...categories] });
    i = last;
  }
  preservedByTree.set(tree, blocks);
  return blocks;
}
