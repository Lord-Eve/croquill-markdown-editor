import { parseMarkdownAst } from './markdown-ast';
export { parseMarkdownAst } from './markdown-ast';
import { headingAttributes, headingContentRange, inlineSourceText, withoutHeadingAttributes } from './inline-source';
import { customHeadingId } from './heading-anchors';
import { inlineHtmlRanges, renderedHtmlTagRanges } from './inline-html-ranges';
import { categoriesOf, preservedBlocksOf, type PreservedBlock, type SourceRange } from './preserved-blocks';
export { isBareHtmlBreak, type PreservedBlock } from './preserved-blocks';

interface SyntaxNode {
  type: string;
  value?: string;
  children?: SyntaxNode[];
  position?: { start: { offset?: number; line?: number }; end: { offset?: number } };
}
export interface MarkdownParts { prefix: string; frontmatter: string; body: string; incomplete: boolean }

/** Keep a transport BOM and a closed header outside the rich body. */
export function splitFrontmatter(markdown: string): MarkdownParts {
  const opening = /^\uFEFF?---[ \t]*(?:\r\n|\n|\r)/.exec(markdown);
  if (!opening) return { prefix: markdown.startsWith('\uFEFF') ? '\uFEFF' : '', frontmatter: '', body: markdown.replace(/^\uFEFF/, ''), incomplete: false };
  const rest = markdown.slice(opening[0].length);
  const closing = /^(?:---|\.\.\.)[ \t]*(?=\r?$|\r)/m.exec(rest);
  if (!closing) {
    return { prefix: markdown.startsWith('\uFEFF') ? '\uFEFF' : '', frontmatter: '', body: markdown.replace(/^\uFEFF/, ''), incomplete: /^[ \t]*[\w\u0080-\uFFFF-]+[ \t]*:/m.test(rest) };
  }
  const end = opening[0].length + closing.index + closing[0].length;
  const separator = /^(?:\r\n|\n|\r)(?:[ \t]*(?:\r\n|\n|\r))*/.exec(markdown.slice(end))?.[0] || '';
  const prefix = markdown.slice(0, end + separator.length);
  return { prefix, frontmatter: markdown.slice(0, end), body: markdown.slice(prefix.length), incomplete: false };
}

/** The opaque blocks of one Markdown body. */
export function preservedMarkdownBlocks(body: string): PreservedBlock[] {
  // remark treats a leading BOM as transport metadata, excluding it from offsets.
  if (body.startsWith('\uFEFF')) return preservedMarkdownBlocks(body.slice(1)).map(block => ({ ...block, from: block.from + 1, to: block.to + 1 }));
  return preservedBlocksOf(parseMarkdownAst(body), body);
}

/** Protection is reserved for metadata we cannot safely separate yet. */
export function detectUnsafeMarkdown(markdown: string): string | null {
  if (/^\uFEFF?\+\+\+[ \t]*(?:\r\n|\n|\r)/.test(markdown)) return 'TOML 元数据暂未支持原样拆分，已启用源码保护';
  if (splitFrontmatter(markdown).incomplete) return '文首 YAML 元数据缺少结束标记，已启用源码保护';
  return null;
}

function semanticTree(value: unknown, source: string, emptyTags = false): unknown {
  if (Array.isArray(value)) {
    const children = value.map((child) => semanticTree(child, source, emptyTags));
    return children.reduce<Record<string, unknown>[]>((merged, child) => {
      const current = child as Record<string, unknown>;
      const previous = merged.at(-1);
      if (current?.type === 'text' && previous?.type === 'text') previous.value = String(previous.value) + String(current.value);
      else merged.push(current);
      return merged;
    }, []);
  }
  if (!value || typeof value !== 'object') return value;
  const node = value as Record<string, unknown>;
  if (emptyTags && node.type === 'html' && node.value === '<br />') return { children: [], type: 'paragraph' };
  if (node.type === 'inlineMath') {
    const positions = node.position as { start: { offset: number }; end: { offset: number } } | undefined;
    if (positions && source[positions.start.offset + 1] !== '$') {
      const raw = source.slice(positions.start.offset, positions.end.offset).replace(/\r\n?/g, '\n');
      if (/^\$\s/.test(raw) || /\s\$$/.test(raw) || /\d/.test(source[positions.end.offset] || '')) return { type: 'text', value: raw };
    }
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(node).sort()) {
    if (key === 'position' || key === 'data' || key === 'spread') continue;
    // A line ending inside a value (a soft break, a code block) is the file's newline
    // style, which is kept separately; CRLF and LF there are the same structure.
    copy[key] = key === 'value' && typeof node[key] === 'string' ? (node[key] as string).replace(/\r\n?/g, '\n') : semanticTree(node[key], source, emptyTags);
  }
  return copy;
}

export function markdownNodeSignature(node: unknown, source: string): string {
  return JSON.stringify(semanticTree(node, source));
}

/** The same check for Markdown that has no metadata in front, such as a part of a document. */
export function hasEquivalentMarkdownBody(before: string, after: string, emptyTags = false): boolean {
  return before === after ||
    JSON.stringify(semanticTree(parseMarkdownAst(before), before, emptyTags)) ===
    JSON.stringify(semanticTree(parseMarkdownAst(after), after, emptyTags));
}

/** Keep the semantic last gate, with metadata compared as its literal source. With `emptyTags`, a
 * `<br />` line counts as the empty paragraph it can stand for (src/empty-paragraph-writer.ts). */
export function hasEquivalentMarkdownStructure(before: string, after: string, emptyTags = false): boolean {
  if (before === after) return true;
  const a = splitFrontmatter(before), b = splitFrontmatter(after);
  return a.frontmatter === b.frontmatter && hasEquivalentMarkdownBody(a.body, b.body, emptyTags);
}

/** A top-level Markdown heading extracted for the document outline. */
export interface MarkdownOutlineItem {
  level: number;
  text: string;
  line: number;
}

function headingAttributeOffsets(node: SyntaxNode, source: string): SourceRange[] {
  const start = node.position?.start.offset, end = node.position?.end.offset;
  if (start == null || end == null) return [];
  const raw = source.slice(start, end);
  if (!raw.includes('{')) return [];
  const { from, to } = headingContentRange(raw), base = start + from;
  return headingAttributes(raw.slice(from, to)).map(attr => ({ from: base + attr.from, to: base + attr.to }));
}

/** Extract visible text while retaining Markdown's interpretation of images, links and code. */
export function astNodeVisibleText(node: unknown, hiddenTags?: Set<number>, source = '', attributes: SourceRange[] = []): string {
  const item = node as SyntaxNode & { alt?: string };
  const from = item.position?.start.offset, to = item.position?.end.offset;
  if (item.type === 'html' && hiddenTags?.has(from ?? -1)) return '';
  if (attributes.length) {
    if (from != null && to != null) {
      if (attributes.some(attr => attr.from <= from && to <= attr.to)) return '';
      if (item.type === 'text' && attributes.some(attr => attr.from < to && attr.to > from)) {
        let raw = source.slice(from, to);
        for (const attr of [...attributes].reverse()) {
          if (attr.from < to && attr.to > from) raw = raw.slice(0, Math.max(0, attr.from - from)) + raw.slice(Math.min(to, attr.to) - from);
        }
        return inlineSourceText(raw);
      }
    } else if (item.type === 'text') return withoutHeadingAttributes(item.value || '');
  }
  return item.value ?? item.alt ?? item.children?.map(child => astNodeVisibleText(child, hiddenTags, source, attributes)).join('') ?? '';
}

function collectHeadingAttributes(node: SyntaxNode, source: string, ranges: SourceRange[]): void {
  if (node.type === 'heading') ranges.push(...headingAttributeOffsets(node, source));
  else node.children?.forEach(child => collectHeadingAttributes(child, source, ranges));
}

/** Keep the existing source-based count, omitting hidden HTML tags and heading attributes. */
export function markdownForWordCount(markdown: string): string {
  if (!/<[a-z]|\{[.#]/i.test(markdown)) return markdown;
  const { prefix, body } = splitFrontmatter(markdown);
  const tags: SourceRange[] = [];
  for (const block of parseMarkdownAst(body).children) {
    const start = tags.length;
    if (categoriesOf(block, body, tags).size) tags.length = start;
    else collectHeadingAttributes(block, body, tags);
  }
  if (!tags.length) return markdown;
  let result = prefix, from = 0;
  for (const tag of tags.sort((a, b) => a.from - b.from)) {
    result += body.slice(from, tag.from);
    from = tag.to;
  }
  return result + body.slice(from);
}

/** Counts direct top-level heading nodes in a Markdown fragment (e.g. a protected raw block). */
export function countTopLevelAstHeadings(markdown: string): number {
  const ast = parseMarkdownAst(markdown);
  let count = 0;
  for (const child of ast.children) {
    if (child.type === 'heading') count += 1;
  }
  return count;
}

export interface MarkdownHeadingTarget {
  level: number;
  text: string;
  custom?: string;
  line: number;
}

function bodyWithLineOffset(markdown: string): { source: string; lines: number } {
  const parts = splitFrontmatter(markdown);
  if (parts.frontmatter && !/\r(?!\n)/.test(parts.prefix)) {
    return { source: parts.body, lines: parts.prefix.split('\n').length - 1 };
  }
  if (!parts.frontmatter && !/^\s*(?:---|\+\+\+)[^\S\n]*(?:\n|$)/.test(parts.body)) {
    return { source: parts.body, lines: 0 };
  }
  const rows = markdown.split('\n');
  const first = rows[0]?.replace(/^\uFEFF/, '').trim();
  if (first === '---' || first === '+++') {
    const closing = rows.findIndex((row, index) => index > 0 && (row.trim() === first || first === '---' && row.trim() === '...'));
    const length = closing < 0 ? rows.length : closing + 1;
    for (let index = 0; index < length; index++) rows[index] = '';
  }
  return { source: rows.join('\n').replace(/^\uFEFF/, ''), lines: 0 };
}

export function markdownOutline(markdown: string): MarkdownOutlineItem[] {
  const { source, lines } = bodyWithLineOffset(markdown);
  return outlineOfBody(source, lines);
}

/** Collect headings at every nesting level in document order for fragment matching. */
export function astHeadings(source: string, lineOffset = 0, skipHtmlBlocks = false): MarkdownHeadingTarget[] {
  const ast = parseMarkdownAst(source);
  const htmlBlocks = skipHtmlBlocks
    ? preservedMarkdownBlocks(source).filter(block => block.categories.length === 1 && block.categories[0] === 'HTML')
    : [];
  const headings: MarkdownHeadingTarget[] = [];
  function visit(node: SyntaxNode & { depth?: number }): void {
    if (node.type === 'heading') {
      const ranges = inlineHtmlRanges(node, source);
      const hidden = ranges?.length ? new Set(renderedHtmlTagRanges(ranges).map(tag => tag.from)) : undefined;
      const start = node.position?.start.offset, end = node.position?.end.offset;
      const raw = start != null && end != null ? source.slice(start, end) : '';
      const range = raw ? headingContentRange(raw) : { from: 0, to: 0 };
      const custom = raw ? customHeadingId(raw.slice(range.from, range.to)) : undefined;
      headings.push({
        level: node.depth ?? 1,
        text: astNodeVisibleText(node, hidden, source, headingAttributeOffsets(node, source)),
        custom,
        line: lineOffset + (node.position?.start.line ?? 1),
      });
      return;
    }
    if (node.type === 'code' || node.type === 'math' || node.type === 'html') return;
    node.children?.forEach(visit);
  }
  for (const child of ast.children as (SyntaxNode & { depth?: number })[]) {
    const start = child.position?.start.offset;
    if (start != null && htmlBlocks.some(block => start >= block.from && start < block.to)) continue;
    visit(child);
  }
  return headings;
}

export function markdownAllHeadings(markdown: string): MarkdownHeadingTarget[] {
  const { source, lines } = bodyWithLineOffset(markdown);
  return astHeadings(source, lines, true);
}

function outlineOfBody(source: string, lines: number): MarkdownOutlineItem[] {
  const ast = parseMarkdownAst(source);
  const headings: MarkdownOutlineItem[] = [];
  for (const child of ast.children) {
    if (child.type === 'heading') {
      const ranges = inlineHtmlRanges(child, source);
      const hidden = ranges?.length ? new Set(renderedHtmlTagRanges(ranges).map(tag => tag.from)) : undefined;
      headings.push({ level: child.depth, text: astNodeVisibleText(child, hidden, source, headingAttributeOffsets(child, source)), line: lines + (child.position?.start.line ?? 1) });
    }
  }
  return headings;
}
