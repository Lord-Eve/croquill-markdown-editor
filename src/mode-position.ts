import { EditorSelection, Transaction } from '@codemirror/state';
import type { EditorView as CMView } from '@codemirror/view';
import { EditorStateReady, EditorViewReady, editorStateCtx, editorViewCtx, editorViewTimerCtx } from '@milkdown/kit/core';
import type { Node as PMNode, ResolvedPos } from '@milkdown/kit/prose/model';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState as PMState } from '@milkdown/kit/prose/state';
import type { EditorView as PMView } from '@milkdown/kit/prose/view';
import { addTimer } from '@milkdown/kit/utils';
import { isEmptyRichParagraph, takesCaretParagraph } from './empty-paragraph-writer';
import { splitFrontmatter } from './fidelity';
import { hasBareRow } from './rich-match';
import { parsePositionedRichMarkdown } from './rich-markdown';
import { normalizedOffset, sourceOffset } from './search-core';

const MODE_POSITION_META = 'croquill-mode-position';
const MAX_SCROLL_RESTORE_FRAMES = 30;
const STABLE_SCROLL_RESTORE_FRAMES = 2;

type AstPosition = {
  start: { offset?: number };
  end: { offset?: number };
};

interface AstNodeLike {
  type: string;
  depth?: number;
  checked?: boolean | null;
  ordered?: boolean;
  value?: string;
  label?: string;
  url?: string;
  alt?: string | null;
  title?: string | null;
  alertType?: string;
  position?: AstPosition;
  children?: AstNodeLike[];
}

export type InlineSegment =
  | { kind: 'exact'; rawFrom: number; rawTo: number; pmFrom: number; pmTo: number }
  | { kind: 'gap'; rawFrom: number; rawSplitRaw: number; rawTo: number; pmFrom: number; pmTo: number };

export interface AlignedBlock {
  rawStart: number;
  rawEnd: number;
  richPos: number;
  richEnd: number;
  isTextblock: boolean;
  canNodeSelect: boolean;
  contentSize: number;
  rawEmptyOffset: number;
  segments: InlineSegment[] | null;
}

export interface AlignedContainer {
  rawStart: number;
  rawEnd: number;
  richPos: number;
  alertMarkerEnd?: number;
  childBlockIndices: number[];
}

export interface DocumentAlignment {
  prefixLen: number;
  blocks: AlignedBlock[];
  containers: AlignedContainer[];
  unverifiedRanges: { rawStart: number; rawEnd: number }[];
}

export type ModeScrollAnchor =
  | { kind: 'caret'; top: number }
  | { kind: 'block'; rawStart: number; rawEnd: number; offsetFromVpTop: number };

export interface CapturedModePosition {
  rawOffset: number;
  scrollAnchor: ModeScrollAnchor | null;
}

type PmToken =
  | { kind: 'text'; text: string; pmFrom: number; pmTo: number }
  | { kind: 'break'; soft: boolean; pmFrom: number; pmTo: number }
  | { kind: 'inline_raw'; raw: string; pmFrom: number; pmTo: number }
  | { kind: 'footnote_ref'; label: string; pmFrom: number; pmTo: number }
  | { kind: 'inline_node'; node: PMNode; pmFrom: number; pmTo: number };

function collectPmTokens(node: PMNode): PmToken[] {
  const tokens: PmToken[] = [];
  node.forEach((child, offset) => {
    if (child.isText) {
      const text = child.text ?? '';
      const last = tokens[tokens.length - 1];
      if (last && last.kind === 'text' && last.pmTo === offset) {
        last.text += text;
        last.pmTo += text.length;
      } else {
        tokens.push({ kind: 'text', text, pmFrom: offset, pmTo: offset + text.length });
      }
      return;
    }
    const name = child.type.name;
    if (name === 'hardbreak') {
      tokens.push({ kind: 'break', soft: child.attrs.isInline === true, pmFrom: offset, pmTo: offset + child.nodeSize });
    } else if (name === 'croquill_inline_raw') {
      tokens.push({
        kind: 'inline_raw',
        raw: String(child.attrs.value ?? ''),
        pmFrom: offset,
        pmTo: offset + child.nodeSize,
      });
    } else if (name === 'footnote_reference') {
      const label = String(child.attrs.label ?? child.attrs.identifier ?? '');
      tokens.push({ kind: 'footnote_ref', label, pmFrom: offset, pmTo: offset + child.nodeSize });
    } else {
      tokens.push({ kind: 'inline_node', node: child, pmFrom: offset, pmTo: offset + child.nodeSize });
    }
  });
  return tokens;
}

/** The editor puts an empty paragraph in front of a list item's first block that is not text. */
function hasLeadingParagraph(astItem: AstNodeLike | null, pmItem: PMNode): boolean {
  return astItem?.type === 'listItem' && !!astItem.children?.length && pmItem.childCount === astItem.children.length + 1 &&
    astItem.children[0].type !== 'paragraph' && isEmptyRichParagraph(pmItem.firstChild);
}

function verifyTextblockSegments(
  body: string,
  prefixLen: number,
  astBlock: AstNodeLike,
  astParent: AstNodeLike | null,
  isFirstChild: boolean,
  pmNode: PMNode,
): { segments: InlineSegment[] | null; rawEmptyOffset: number } | null {
  const blockEnd = astBlock.position?.end.offset;
  if (blockEnd == null) return null;

  const astChildren = astBlock.children ?? [];
  if (astChildren.length === 0) {
    // Spaces alone are not in the source, whether in an empty paragraph or in a cell.
    if (/^[ \t]*$/.test(pmNode.textContent) && pmNode.content.content.every(child => child.isText)) {
      return { segments: [], rawEmptyOffset: prefixLen + blockEnd };
    }
    return null;
  }

  const pmTokens = collectPmTokens(pmNode);
  const firstStart = astChildren[0]?.position?.start?.offset;
  const lastEnd = astChildren[astChildren.length - 1]?.position?.end?.offset;
  if (firstStart == null || lastEnd == null) return null;

  // The parser leaves out the spaces at the edges of a line. In the source they are next to the text,
  // unless they had to be written as a reference.
  const spacesAt = (index: number, edge: RegExp) => {
    const token = pmTokens[index];
    return token?.kind === 'text' ? edge.exec(token.text)![0] : '';
  };
  /** The start of a line's text at `at`, moved back over the spaces the token begins with. */
  const lineStart = (at: number, index: number) => {
    const spaces = spacesAt(index, /^[ \t]*/);
    return spaces && !body.startsWith(spaces, at) && !/^&#x(?:20|9);/.test(body.slice(at, at + 6)) && body.endsWith(spaces, at) ? at - spaces.length : at;
  };
  let rawPos = lineStart(firstStart, 0), rawEnd = lastEnd;
  const trailing = spacesAt(pmTokens.length - 1, /[ \t]*$/);
  if (trailing && !body.slice(rawPos, rawEnd).endsWith(trailing) && body.startsWith(trailing, rawEnd)) rawEnd += trailing.length;

  // Task list items may include "[x] " in the AST paragraph start before Milkdown strips the marker.
  if (astParent?.type === 'listItem' && typeof astParent.checked === 'boolean' && isFirstChild) {
    const taskMatch = body.slice(rawPos, rawEnd).match(/^(\[[xX ]\]\s+)/);
    const firstPmText = pmTokens[0]?.kind === 'text' ? pmTokens[0].text : '';
    if (taskMatch && !firstPmText.startsWith(taskMatch[1])) {
      rawPos += taskMatch[1].length;
    }
  }

  const segments: InlineSegment[] = [];
  let hasUnmappedInline = false;

  for (const [index, token] of pmTokens.entries()) {
    if (token.kind === 'text') {
      let tIdx = 0;
      const tLen = token.text.length;
      let segRawStart = rawPos;
      let segPmStart = token.pmFrom;

      while (tIdx < tLen) {
        if (rawPos < rawEnd && body[rawPos] === token.text[tIdx]) {
          rawPos += 1;
          tIdx += 1;
          continue;
        }
        if (token.text[tIdx] === '\n' || token.text[tIdx] === '\r' || token.text[tIdx] === ' ') {
          const contMatch = body.slice(rawPos, rawEnd).match(/^(\r\n?|\n)((?:[ \t]*>[ \t]?)*[ \t]*)/);
          if (contMatch) {
            if (rawPos > segRawStart) {
              segments.push({
                kind: 'exact',
                rawFrom: prefixLen + segRawStart,
                rawTo: prefixLen + rawPos,
                pmFrom: segPmStart,
                pmTo: token.pmFrom + tIdx,
              });
            }
            const nlLen = contMatch[1].length;
            const fullLen = contMatch[0].length;
            segments.push({
              kind: 'gap',
              rawFrom: prefixLen + rawPos,
              rawSplitRaw: prefixLen + rawPos + nlLen,
              rawTo: prefixLen + rawPos + fullLen,
              pmFrom: token.pmFrom + tIdx,
              pmTo: token.pmFrom + tIdx + 1,
            });
            rawPos += fullLen;
            tIdx += 1;
            segRawStart = rawPos;
            segPmStart = token.pmFrom + tIdx;
            continue;
          }
        }
        // A space written as a reference, or a character with a backslash in front of it so that the
        // line does not start another block.
        const reference = token.text[tIdx] === ' ' ? '&#x20;' : token.text[tIdx] === '\t' ? '&#x9;' : null;
        const written = reference && body.startsWith(reference, rawPos) ? reference.length :
          body[rawPos] === '\\' && body[rawPos + 1] === token.text[tIdx] ? 1 : 0;
        if (!written || rawPos + written > rawEnd) return null;
        if (rawPos > segRawStart) {
          segments.push({ kind: 'exact', rawFrom: prefixLen + segRawStart, rawTo: prefixLen + rawPos, pmFrom: segPmStart, pmTo: token.pmFrom + tIdx });
        }
        const width = written > 1 ? 1 : 0;
        segments.push({
          kind: 'gap', rawFrom: prefixLen + rawPos, rawSplitRaw: prefixLen + rawPos + written, rawTo: prefixLen + rawPos + written,
          pmFrom: token.pmFrom + tIdx, pmTo: token.pmFrom + tIdx + width,
        });
        rawPos += written;
        tIdx += width;
        segRawStart = rawPos;
        segPmStart = token.pmFrom + tIdx;
      }

      if (rawPos > segRawStart) {
        segments.push({
          kind: 'exact',
          rawFrom: prefixLen + segRawStart,
          rawTo: prefixLen + rawPos,
          pmFrom: segPmStart,
          pmTo: token.pmFrom + tLen,
        });
      }
      continue;
    }

    if (token.kind === 'break') {
      const slice = body.slice(rawPos, rawEnd);
      const lineBreak = slice.match(/^((?: {2,}|\\)(?:\r\n?|\n))((?:[ \t]*>[ \t]?)*[ \t]*)/);
      if (lineBreak) {
        const nlLen = lineBreak[1].length;
        const fullLen = lineStart(rawPos + lineBreak[0].length, index + 1) - rawPos;
        segments.push({
          kind: 'gap',
          rawFrom: prefixLen + rawPos,
          rawSplitRaw: prefixLen + rawPos + nlLen,
          rawTo: prefixLen + rawPos + fullLen,
          pmFrom: token.pmFrom,
          pmTo: token.pmTo,
        });
        rawPos += fullLen;
        continue;
      }
      const nextToken = pmTokens[index + 1];
      // A physical newline after an inline <br> can be a separate soft-break node.
      const nextStartsNl = (nextToken?.kind === 'break' && nextToken.soft) ||
        (nextToken?.kind === 'text' && /^[\r\n]/.test(nextToken.text));
      const htmlBr = slice.match(
        nextStartsNl ? /^<br\b[^>]*\/?>/i : /^<br\b[^>]*\/?>(?:[ \t]*(?:\r\n?|\n)(?:[ \t]*>[ \t]?)*[ \t]*)?/i,
      );
      if (htmlBr) {
        const tagOnly = slice.match(/^<br\b[^>]*\/?>/i)![0].length;
        const len = htmlBr[0].length;
        segments.push({
          kind: 'gap',
          rawFrom: prefixLen + rawPos,
          rawSplitRaw: prefixLen + rawPos + tagOnly,
          rawTo: prefixLen + rawPos + len,
          pmFrom: token.pmFrom,
          pmTo: token.pmTo,
        });
        rawPos += len;
        continue;
      }
      const softBreak = slice.match(/^(\r\n?|\n)((?:[ \t]*>[ \t]?)*[ \t]*)/);
      if (softBreak) {
        const nlLen = softBreak[1].length;
        const fullLen = lineStart(rawPos + softBreak[0].length, index + 1) - rawPos;
        segments.push({
          kind: 'gap',
          rawFrom: prefixLen + rawPos,
          rawSplitRaw: prefixLen + rawPos + nlLen,
          rawTo: prefixLen + rawPos + fullLen,
          pmFrom: token.pmFrom,
          pmTo: token.pmTo,
        });
        rawPos += fullLen;
        continue;
      }
      return null;
    }

    if (token.kind === 'inline_raw') {
      if (!token.raw || !body.slice(rawPos, rawEnd).startsWith(token.raw)) return null;
      segments.push({
        kind: 'gap',
        rawFrom: prefixLen + rawPos,
        rawSplitRaw: prefixLen + rawPos + Math.max(0, token.raw.length - 1),
        rawTo: prefixLen + rawPos + token.raw.length,
        pmFrom: token.pmFrom,
        pmTo: token.pmTo,
      });
      rawPos += token.raw.length;
      continue;
    }

    if (token.kind === 'footnote_ref') {
      const refMatch = body.slice(rawPos, rawEnd).match(/^\[\^([^\]]+)\]/);
      if (!refMatch || (token.label && refMatch[1] !== token.label)) return null;
      const len = refMatch[0].length;
      segments.push({
        kind: 'gap',
        rawFrom: prefixLen + rawPos,
        rawSplitRaw: prefixLen + rawPos + Math.max(0, len - 1),
        rawTo: prefixLen + rawPos + len,
        pmFrom: token.pmFrom,
        pmTo: token.pmTo,
      });
      rawPos += len;
      continue;
    }

    // A positioned inline node and exact surrounding text can verify the
    // enclosing block even when this node's internal mapping is unknown.
    const inline = astChildren.find(child => child.position?.start.offset === rawPos &&
      child.type !== 'text' && child.type !== 'break');
    const end = inline?.position?.end.offset;
    if (!inline || end == null || end <= rawPos || end > rawEnd) return null;

    const { type, attrs } = token.node;
    const verifiedMath = type.name === 'math_inline' && inline.type === 'inlineMath' && inline.value === attrs.value;
    const verifiedImage = type.name === 'image' && inline.type === 'image' && inline.url === attrs.src &&
      (inline.alt ?? '') === attrs.alt && (inline.title ?? '') === attrs.title;
    if (!verifiedMath && !verifiedImage) hasUnmappedInline = true;
    segments.push({
      kind: 'gap',
      rawFrom: prefixLen + rawPos,
      rawSplitRaw: prefixLen + end,
      rawTo: prefixLen + end,
      pmFrom: token.pmFrom,
      pmTo: token.pmTo,
    });
    rawPos = end;
  }

  if (rawPos !== rawEnd) return null;
  return { segments: hasUnmappedInline ? null : segments, rawEmptyOffset: prefixLen + rawPos };
}

function editableAst(body: string): AstNodeLike {
  return parsePositionedRichMarkdown(body) as AstNodeLike;
}

function nodePairCompatible(body: string, astNode: AstNodeLike, pmNode: PMNode): 'container' | 'textblock' | 'degenerate' | 'mismatch' {
  const pmType = pmNode.type.name;
  const start = astNode.position?.start.offset;
  const end = astNode.position?.end.offset;
  if (start == null || end == null) return 'mismatch';

  if (pmType === 'croquill_raw_block' && astNode.type === 'croquillRawBlock' && typeof pmNode.attrs.value === 'string') {
    // The editor may still hold the previous separator whitespace after a neighboring edit.
    const valueEnd = start + pmNode.attrs.value.length;
    if (valueEnd >= end && valueEnd <= start + (astNode.value?.length ?? 0) && body.slice(start, valueEnd) === pmNode.attrs.value) {
      return 'degenerate';
    }
  }
  if (pmType === 'croquill_html_comment' && astNode.type === 'croquillHtmlComment' && pmNode.attrs.value === astNode.value) return 'degenerate';
  if (pmType === 'croquill_toc' && astNode.type === 'croquillToc' && pmNode.attrs.value === astNode.value) return 'degenerate';
  if (pmType === 'image-block' && astNode.type === 'paragraph' && astNode.children?.length === 1) {
    const image = astNode.children[0];
    if (image.type === 'image' && image.url === pmNode.attrs.src && (image.alt ?? '') === pmNode.attrs.alt &&
      (image.title ?? '') === pmNode.attrs.caption) return 'degenerate';
  }
  if (pmType === 'table' && astNode.type === 'table' && astNode.children?.length === pmNode.childCount - (hasBareRow(pmNode) ? 1 : 0)) return 'degenerate';
  if ((pmType === 'code_block' || pmType === 'math_block') && (astNode.type === 'code' || astNode.type === 'math')) {
    if (pmNode.textContent.replace(/\r\n?/g, '\n') === astNode.value?.replace(/\r\n?/g, '\n')) return 'degenerate';
  }
  if (pmType === 'hr' && astNode.type === 'thematicBreak') return 'degenerate';
  if (pmType === 'footnote_definition' && astNode.type === 'footnoteDefinition' && pmNode.attrs.label === astNode.label) return 'degenerate';

  if (pmType === 'paragraph' && astNode.type === 'paragraph') return 'textblock';
  if (pmType === 'heading' && astNode.type === 'heading' && Number(pmNode.attrs.level) === astNode.depth) return 'textblock';

  if (pmType === 'blockquote' && astNode.type === 'blockquote') return 'container';
  if (pmType === 'croquill_alert' && astNode.type === 'croquillAlert' && pmNode.attrs.alertType === astNode.alertType) return 'container';
  if (astNode.type === 'list' && pmType === (astNode.ordered ? 'ordered_list' : 'bullet_list')) return 'container';
  if (pmType === 'list_item' && astNode.type === 'listItem') return 'container';

  return 'mismatch';
}

export type SourceSegmentLookup = (pos: ResolvedPos) => InlineSegment[] | null;

/** Build the positioned tree on the first lookup and share it for the life of this source snapshot. */
export function createSourceSegmentLookup(body: string, prefixLength: number): SourceSegmentLookup {
  let root: AstNodeLike | undefined;
  return pos => {
    root ??= editableAst(body);
    return segmentsForBlock(body, prefixLength, root, pos);
  };
}

/** Follow the textblock path without applying mode switching's whole-table selection policy. */
function segmentsForBlock(body: string, prefixLength: number, ast: AstNodeLike, $pos: ResolvedPos): InlineSegment[] | null {
  for (let depth = 0; depth < $pos.depth; depth++) {
    const index = $pos.index(depth) - (hasLeadingParagraph(ast, $pos.node(depth)) ? 1 : 0);
    const child = ast.children?.[index];
    const pm = $pos.node(depth + 1);
    if (!child) return null;

    if (child.type === 'tableRow' && pm.type.name === (index === 0 ? 'table_header_row' : 'table_row')) {
      ast = child;
      continue;
    }
    // Markdown stores inline children directly in the cell. Milkdown adds a paragraph.
    if (child.type === 'tableCell' && (pm.type.name === 'table_header' || pm.type.name === 'table_cell') &&
        pm.childCount === 1 && pm.firstChild === $pos.parent && $pos.parent.type.name === 'paragraph') {
      return verifyTextblockSegments(body, prefixLength, child, ast, index === 0, $pos.parent)?.segments ?? null;
    }
    const kind = nodePairCompatible(body, child, pm);
    if (kind === 'textblock' && depth + 1 === $pos.depth) {
      return verifyTextblockSegments(body, prefixLength, child, ast, index === 0, pm)?.segments ?? null;
    }
    if (kind !== 'container' && !(kind === 'degenerate' && child.type === 'table')) return null;
    ast = child;
  }
  return null;
}

const documentAlignments = new WeakMap<PMNode, { raw: string; alignment: DocumentAlignment }>();

/** Builds a deterministic block-and-inline correspondence table between Markdown source and ProseMirror doc. */
export function buildDocumentAlignment(raw: string, richDoc: PMNode): DocumentAlignment {
  const cached = documentAlignments.get(richDoc);
  if (cached?.raw === raw) return cached.alignment;
  const { prefix, body } = splitFrontmatter(raw);
  const prefixLen = prefix.length;
  const astRoot = editableAst(body);
  const blocks: AlignedBlock[] = [];
  const containers: AlignedContainer[] = [];
  const unverifiedRanges: DocumentAlignment['unverifiedRanges'] = [];

  function pushDegenerate(start: number, end: number, pmNode: PMNode, richPos: number): number {
    const blockIndex = blocks.length;
    blocks.push({
      rawStart: prefixLen + start,
      rawEnd: prefixLen + end,
      richPos,
      richEnd: richPos + pmNode.nodeSize,
      isTextblock: pmNode.isTextblock,
      canNodeSelect: NodeSelection.isSelectable(pmNode),
      contentSize: pmNode.content.size,
      rawEmptyOffset: prefixLen + start,
      segments: null,
    });
    return blockIndex;
  }

  function alignChildren(
    astChildren: AstNodeLike[],
    astParent: AstNodeLike | null,
    pmParent: PMNode,
    pmContentStart: number,
  ): number[] {
    const childBlocks: number[] = [];
    const pmChildren: { node: PMNode; pos: number }[] = [];
    pmParent.forEach((child, offset) => pmChildren.push({ node: child, pos: pmContentStart + offset }));

    // Crepe appends a caret paragraph after a final non-paragraph, non-heading node.
    const trailing = astParent === null && pmChildren.length === astChildren.length + 1 && takesCaretParagraph(pmParent)
      ? pmChildren.pop() : undefined;

    function appendEmptyParagraph(child: (typeof pmChildren)[number], start: number, end: number): void {
      childBlocks.push(blocks.length);
      blocks.push({
        rawStart: prefixLen + start,
        rawEnd: prefixLen + end,
        richPos: child.pos,
        richEnd: child.pos + child.node.nodeSize,
        isTextblock: true,
        canNodeSelect: false,
        contentSize: child.node.content.size,
        rawEmptyOffset: prefixLen + end,
        segments: [],
      });
    }

    // The first line of a list item whose content is not text. Only the marker is there.
    if (astParent && hasLeadingParagraph(astParent, pmParent)) {
      const from = astParent.position!.start.offset!, marker = /^(?:[-*+]|\d{1,9}[.)])([ \t]*)([\r\n]?)/.exec(body.slice(from));
      const width = marker ? marker[0].length - marker[2].length - (marker[2] ? 0 : marker[1].length) : 0;
      appendEmptyParagraph(pmChildren.shift()!, from, from + width);
    }

    // Empty list items and empty documents have a synthetic paragraph too.
    if (astChildren.length === 0 && pmChildren.every(child => isEmptyRichParagraph(child.node))) {
      const parentEnd = astParent?.position?.end?.offset ?? body.length;
      const parentStart = astParent?.position?.start?.offset ?? body.length;
      for (const child of pmChildren) appendEmptyParagraph(child, parentStart, parentEnd);
      return childBlocks;
    }

    const sameCount = astChildren.length === pmChildren.length;
    for (let i = 0; i < astChildren.length; i++) {
      const astChild = astChildren[i];
      const start = astChild.position?.start.offset;
      const end = astChild.position?.end.offset;
      const pm = pmChildren[i];
      if (pm && start != null && end != null) {
        const { node: pmChild, pos: pmPos } = pm;
        const kind = nodePairCompatible(body, astChild, pmChild);
        if (kind === 'degenerate') {
          childBlocks.push(pushDegenerate(start, end, pmChild, pmPos));
          continue;
        }
        if (kind === 'container' && sameCount) {
          const nestedIndices = alignChildren(astChild.children ?? [], astChild, pmChild, pmPos + 1);
          if (nestedIndices.length > 0) {
            const markerLine = astChild.type === 'croquillAlert' ? /^[^\r\n]*/.exec(body.slice(start, end))?.[0] : undefined;
            containers.push({
              rawStart: prefixLen + start,
              rawEnd: prefixLen + end,
              richPos: pmPos,
              alertMarkerEnd: markerLine == null ? undefined : prefixLen + start + markerLine.length,
              childBlockIndices: nestedIndices,
            });
            childBlocks.push(...nestedIndices);
            continue;
          }
          // Even a marker-only alert has its own caret paragraph in the rich editor.
          if (astChild.type === 'croquillAlert') {
            childBlocks.push(pushDegenerate(start, end, pmChild, pmPos));
            continue;
          }
        }
        if (kind === 'textblock') {
          const verified = verifyTextblockSegments(body, prefixLen, astChild, astParent, i === 0, pmChild);
          if (verified?.segments) {
            childBlocks.push(blocks.length);
            blocks.push({
              rawStart: Math.min(prefixLen + start, verified.segments[0]?.rawFrom ?? Infinity),
              rawEnd: prefixLen + end,
              richPos: pmPos,
              richEnd: pmPos + pmChild.nodeSize,
              isTextblock: true,
              canNodeSelect: false,
              contentSize: pmChild.content.size,
              rawEmptyOffset: verified.rawEmptyOffset,
              segments: verified.segments,
            });
            continue;
          }
          // The sibling slot and block type still identify the source range.
          if (sameCount) {
            childBlocks.push(pushDegenerate(start, end, pmChild, pmPos));
            continue;
          }
        }
      }

      // Different sibling counts leave later ordinals ambiguous after a mismatch.
      const unverifiedEnd = sameCount ? end : astChildren.at(-1)?.position?.end.offset;
      if (start != null && unverifiedEnd != null) {
        unverifiedRanges.push({ rawStart: prefixLen + start, rawEnd: prefixLen + unverifiedEnd });
      }
      if (!sameCount) break;
    }

    if (trailing) appendEmptyParagraph(trailing, body.length, body.length);
    return childBlocks;
  }

  alignChildren(astRoot.children ?? [], null, richDoc, 0);
  const alignment = { prefixLen, blocks, containers, unverifiedRanges };
  documentAlignments.set(richDoc, { raw, alignment });
  return alignment;
}

function findDeepestRichBlock(alignment: DocumentAlignment, richPos: number): AlignedBlock | null {
  let match: AlignedBlock | null = null;
  for (const block of alignment.blocks) {
    if (richPos >= block.richPos && richPos < block.richEnd) {
      if (!match || block.richPos >= match.richPos) match = block;
    }
  }
  return match;
}

function previousAlignedBlock(alignment: DocumentAlignment, end: 'rawEnd' | 'richEnd', offset: number): AlignedBlock | undefined {
  for (let i = alignment.blocks.length - 1; i >= 0; i--) {
    const block = alignment.blocks[i];
    if (block[end] <= offset) return block;
  }
}

/** Maps the head of a Rich ProseMirror selection to an exact raw Markdown character offset. */
export function mapRichSelectionToRawOffset(alignment: DocumentAlignment, rawLength: number, selection: Selection): number {
  const clampRaw = (offset: number) => Math.max(0, Math.min(rawLength, offset));

  if (selection instanceof NodeSelection) {
    const exactNode = alignment.blocks.find(block => block.richPos === selection.from);
    if (exactNode) return clampRaw(exactNode.rawStart);
    const enclosing = findDeepestRichBlock(alignment, selection.from);
    if (enclosing) return clampRaw(enclosing.rawStart);
  }

  const head = selection instanceof NodeSelection ? selection.from : selection.head;
  const block = findDeepestRichBlock(alignment, head);
  if (!block) {
    const previous = previousAlignedBlock(alignment, 'richEnd', head);
    return clampRaw(previous?.rawEnd ?? alignment.prefixLen);
  }

  if (!block.segments || !block.isTextblock) {
    return clampRaw(block.rawStart);
  }

  if (block.segments.length === 0) {
    return clampRaw(block.rawEmptyOffset);
  }

  const pmOffset = Math.max(0, Math.min(block.contentSize, head - (block.richPos + 1)));
  for (const seg of block.segments) {
    if (seg.kind === 'exact') {
      if (pmOffset >= seg.pmFrom && pmOffset <= seg.pmTo) {
        return clampRaw(seg.rawFrom + (pmOffset - seg.pmFrom));
      }
    } else if (pmOffset <= seg.pmFrom) {
      return clampRaw(seg.rawFrom);
    } else if (pmOffset === seg.pmTo) {
      return clampRaw(seg.rawTo);
    }
  }

  const last = block.segments[block.segments.length - 1];
  return clampRaw(last.rawTo);
}

function findDeepestRawBlockIndex(alignment: DocumentAlignment, rawOffset: number): number {
  let match = -1;
  let bestSpan = Infinity;
  for (let i = 0; i < alignment.blocks.length; i++) {
    const block = alignment.blocks[i];
    if (rawOffset >= block.rawStart && rawOffset <= block.rawEnd) {
      const span = block.rawEnd - block.rawStart;
      if (span <= bestSpan) {
        bestSpan = span;
        match = i;
      }
    }
  }
  return match;
}

function createDegenerateBlockSelection(richDoc: PMNode, block: AlignedBlock): Selection {
  const node = richDoc.nodeAt(block.richPos);
  if (!node) return Selection.atStart(richDoc);

  if (block.isTextblock) {
    return TextSelection.create(richDoc, block.richPos + 1);
  }

  const isLeafLike =
    node.isAtom ||
    node.isLeaf ||
    node.type.name === 'croquill_raw_block' ||
    node.type.name === 'image-block' ||
    node.type.name === 'croquill_toc' ||
    node.type.name === 'croquill_html_comment' ||
    node.type.name === 'hr';

  if (isLeafLike && block.canNodeSelect) {
    try {
      return NodeSelection.create(richDoc, block.richPos);
    } catch {
      // Fallback below if ProseMirror disallows NodeSelection on this context.
    }
  }

  const innerStart = Math.min(richDoc.content.size, block.richPos + 1);
  const found = Selection.findFrom(richDoc.resolve(innerStart), 1, true);
  if (found && found.from >= block.richPos && found.to <= block.richEnd) {
    return found;
  }

  if (block.canNodeSelect) {
    try {
      return NodeSelection.create(richDoc, block.richPos);
    } catch {
      // Fallback below.
    }
  }
  return Selection.near(richDoc.resolve(block.richPos), 1);
}

function selectBlockEnd(richDoc: PMNode, block: AlignedBlock): Selection {
  if (block.isTextblock) return TextSelection.create(richDoc, block.richPos + 1 + block.contentSize);
  const end = richDoc.resolve(block.richEnd - 1);
  const inside = Selection.findFrom(end, -1, true);
  return inside && inside.from >= block.richPos ? inside : createDegenerateBlockSelection(richDoc, block);
}

/** Maps a raw Markdown character offset to a Rich ProseMirror selection, falling back safely to block starts. */
export function mapRawOffsetToRichSelection(
  alignment: DocumentAlignment,
  richDoc: PMNode,
  rawOffset: number,
): Selection {
  if (alignment.blocks.length === 0) return Selection.atStart(richDoc);
  if (rawOffset < alignment.prefixLen) return createDegenerateBlockSelection(richDoc, alignment.blocks[0]);

  const blockIndex = findDeepestRawBlockIndex(alignment, rawOffset);
  if (blockIndex === -1) {
    const alert = alignment.containers.find(container => container.alertMarkerEnd != null &&
      rawOffset >= container.rawStart && rawOffset <= container.alertMarkerEnd);
    if (alert) return Selection.near(richDoc.resolve(alert.richPos + 1), 1);

    if (alignment.unverifiedRanges.some(range => rawOffset >= range.rawStart && rawOffset <= range.rawEnd)) {
      const previous = previousAlignedBlock(alignment, 'rawEnd', rawOffset);
      return previous ? selectBlockEnd(richDoc, previous) : Selection.atStart(richDoc);
    }
    // A blank line right after an empty paragraph, in the same containers, shows as that paragraph.
    const above = previousAlignedBlock(alignment, 'rawEnd', rawOffset);
    if (above?.isTextblock && above.segments && !above.segments.length && alignment.containers.every(container =>
      rawOffset <= container.rawEnd || !container.childBlockIndices.includes(alignment.blocks.indexOf(above)))) {
      return TextSelection.create(richDoc, above.richPos + 1 + above.contentSize);
    }
    // Check if inside a container blank line before picking next or last block.
    for (let c = alignment.containers.length - 1; c >= 0; c--) {
      const container = alignment.containers[c];
      if (rawOffset >= container.rawStart && rawOffset <= container.rawEnd && container.childBlockIndices.length > 0) {
        const nextChildIdx =
          container.childBlockIndices.find(idx => alignment.blocks[idx].rawStart >= rawOffset) ??
          container.childBlockIndices[container.childBlockIndices.length - 1];
        const block = alignment.blocks[nextChildIdx];
        return block.isTextblock ? TextSelection.create(richDoc, block.richPos + 1) : createDegenerateBlockSelection(richDoc, block);
      }
    }

    const nextIdx = alignment.blocks.findIndex(block => block.rawStart >= rawOffset);
    if (nextIdx !== -1) {
      const block = alignment.blocks[nextIdx];
      return block.isTextblock ? TextSelection.create(richDoc, block.richPos + 1) : createDegenerateBlockSelection(richDoc, block);
    }

    return selectBlockEnd(richDoc, alignment.blocks[alignment.blocks.length - 1]);
  }

  const block = alignment.blocks[blockIndex];
  if (!block.segments || !block.isTextblock) {
    return createDegenerateBlockSelection(richDoc, block);
  }

  if (block.segments.length === 0) {
    return TextSelection.create(richDoc, block.richPos + 1 + block.contentSize);
  }

  const firstSeg = block.segments[0];
  if (rawOffset < firstSeg.rawFrom) {
    return TextSelection.create(richDoc, block.richPos + 1);
  }

  for (const seg of block.segments) {
    if (seg.kind === 'exact') {
      if (rawOffset >= seg.rawFrom && rawOffset <= seg.rawTo) {
        return TextSelection.create(richDoc, block.richPos + 1 + seg.pmFrom + (rawOffset - seg.rawFrom));
      }
    } else if (rawOffset >= seg.rawFrom && rawOffset < seg.rawTo) {
      const pmPos = rawOffset < seg.rawSplitRaw ? seg.pmFrom : seg.pmTo;
      return TextSelection.create(richDoc, block.richPos + 1 + pmPos);
    }
  }

  return TextSelection.create(richDoc, block.richPos + 1 + block.contentSize);
}

function measureRichSelectionRect(view: PMView, selection: Selection): { top: number; bottom: number } | null {
  try {
    if (selection instanceof NodeSelection) {
      const dom = view.nodeDOM(selection.from);
      if (dom instanceof Element) {
        const rect = dom.getBoundingClientRect();
        if (rect.height > 0 || rect.width > 0) return { top: rect.top, bottom: rect.bottom };
      }
    }
    const coords = view.coordsAtPos(selection.head);
    return { top: coords.top, bottom: coords.bottom };
  } catch {
    return null;
  }
}

function measureSourcePosRect(view: CMView, cmPos: number): { top: number; bottom: number } | null {
  try {
    const clamped = Math.max(0, Math.min(view.state.doc.length, cmPos));
    const coords = view.coordsAtPos(clamped);
    if (coords) return { top: coords.top, bottom: coords.bottom };
    const lineBlock = view.lineBlockAt(clamped);
    return { top: view.documentTop + lineBlock.top, bottom: view.documentTop + lineBlock.bottom };
  } catch {
    return null;
  }
}

function measureRichBlockBox(view: PMView, block: AlignedBlock): { top: number; bottom: number } | null {
  try {
    const dom = view.nodeDOM(block.richPos);
    if (dom instanceof Element) {
      const rect = dom.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    }
    const start = view.coordsAtPos(block.richPos + (block.isTextblock ? 1 : 0));
    return { top: start.top, bottom: start.bottom };
  } catch {
    return null;
  }
}

function collectAstBlockRanges(raw: string): { rawStart: number; rawEnd: number }[] {
  const { prefix, body } = splitFrontmatter(raw);
  const prefixLen = prefix.length;
  const astRoot = editableAst(body);
  const ranges: { rawStart: number; rawEnd: number }[] = [];

  const visit = (node: AstNodeLike) => {
    if (['blockquote', 'croquillAlert', 'list', 'listItem'].includes(node.type) && node.children?.length) {
      const before = ranges.length;
      for (const child of node.children) visit(child);
      if (ranges.length > before) return;
    }
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (start != null && end != null) {
      ranges.push({ rawStart: prefixLen + start, rawEnd: prefixLen + end });
    }
  };

  for (const child of astRoot.children ?? []) visit(child);
  return ranges;
}

function measureSourceBlockBox(view: CMView, raw: string, range: { rawStart: number; rawEnd: number }): { top: number; bottom: number } | null {
  try {
    const docLen = view.state.doc.length;
    const from = Math.max(0, Math.min(docLen, normalizedOffset(raw, range.rawStart)));
    const to = Math.max(from, Math.min(docLen, normalizedOffset(raw, range.rawEnd)));
    const topBlock = view.lineBlockAt(from);
    const botBlock = view.lineBlockAt(to);
    return {
      top: view.documentTop + topBlock.top,
      bottom: view.documentTop + botBlock.bottom,
    };
  } catch {
    return null;
  }
}

/** Captures the caret's source offset and its window position, or the first exposed block. */
export function captureModePosition(options: {
  fromMode: 'rich' | 'source';
  raw: string;
  richView: PMView | null;
  sourceView: CMView | null;
  scrollContainer?: HTMLElement;
}): CapturedModePosition | null {
  const { fromMode, raw, richView, sourceView, scrollContainer } = options;
  if (fromMode === 'rich') {
    if (!richView) return null;
    const alignment = buildDocumentAlignment(raw, richView.state.doc);
    const rawOffset = mapRichSelectionToRawOffset(alignment, raw.length, richView.state.selection);
    if (!scrollContainer) return { rawOffset, scrollAnchor: null };

    const vp = scrollContainer.getBoundingClientRect();
    const caret = measureRichSelectionRect(richView, richView.state.selection);
    if (caret && caret.bottom > vp.top + 0.5 && caret.top < vp.bottom - 0.5) {
      return { rawOffset, scrollAnchor: { kind: 'caret', top: caret.top } };
    }

    for (const block of alignment.blocks) {
      const box = measureRichBlockBox(richView, block);
      if (box && box.bottom > vp.top + 0.5 && box.top < vp.bottom - 0.5) {
        return {
          rawOffset,
          scrollAnchor: { kind: 'block', rawStart: block.rawStart, rawEnd: block.rawEnd, offsetFromVpTop: box.top - vp.top },
        };
      }
    }
    return { rawOffset, scrollAnchor: null };
  }

  if (!sourceView) return null;
  const cmHead = sourceView.state.selection.main.head;
  const rawOffset = sourceOffset(raw, cmHead);
  if (!scrollContainer) return { rawOffset, scrollAnchor: null };

  const vp = scrollContainer.getBoundingClientRect();
  const caret = measureSourcePosRect(sourceView, cmHead);
  if (caret && caret.bottom > vp.top + 0.5 && caret.top < vp.bottom - 0.5) {
    return { rawOffset, scrollAnchor: { kind: 'caret', top: caret.top } };
  }

  for (const range of collectAstBlockRanges(raw)) {
    const box = measureSourceBlockBox(sourceView, raw, range);
    if (box && box.bottom > vp.top + 0.5 && box.top < vp.bottom - 0.5) {
      return {
        rawOffset,
        scrollAnchor: { kind: 'block', rawStart: range.rawStart, rawEnd: range.rawEnd, offsetFromVpTop: box.top - vp.top },
      };
    }
  }

  return { rawOffset, scrollAnchor: null };
}

/** Applies Source caret from a raw offset without mutating undo history or scrolling. */
export function applySourceSelectionFromRaw(sourceView: CMView, raw: string, rawOffset: number): void {
  const cmPos = Math.max(0, Math.min(sourceView.state.doc.length, normalizedOffset(raw, rawOffset)));
  sourceView.dispatch({
    selection: EditorSelection.cursor(cmPos),
    annotations: [Transaction.addToHistory.of(false)],
  });
}

function richModeSelectionTransaction(state: PMState, raw: string, rawOffset: number) {
  const alignment = buildDocumentAlignment(raw, state.doc);
  const selection = mapRawOffsetToRichSelection(alignment, state.doc, rawOffset);
  return state.tr
    .setSelection(selection)
    .setMeta('addToHistory', false)
    .setMeta(MODE_POSITION_META, true);
}

/** Seeds the restored selection before mounting node views that capture the initial selection. */
export function initializeRichModePosition(raw: string, rawOffset: number) {
  return addTimer(async (ctx, _plugin, allowMount) => {
    await ctx.wait(EditorStateReady);
    const state = ctx.get(editorStateCtx);
    // Run the kernel's trailing paragraph transaction before mapping the caret at EOF.
    const ready = state.apply(state.tr.setMeta('addToHistory', false));
    const positioned = ready.apply(richModeSelectionTransaction(ready, raw, rawOffset));
    ctx.set(editorStateCtx, positioned);

    if (positioned.selection instanceof NodeSelection) {
      // Crepe's list views reconstruct captured ranges as TextSelections in
      // their mount frame. Restore atom selection after they have done so.
      allowMount();
      await ctx.wait(EditorViewReady);
      const view = ctx.get(editorViewCtx);
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (!view.isDestroyed && !view.state.selection.eq(positioned.selection)) {
        applyRichSelectionFromRaw(view, raw, rawOffset);
      }
    }
  }, editorViewTimerCtx, 'CroquillInitialModePosition');
}

/** Applies Rich selection on a reused view without mutating undo history or scrolling. */
export function applyRichSelectionFromRaw(richView: PMView, raw: string, rawOffset: number): void {
  richView.dispatch(richModeSelectionTransaction(richView.state, raw, rawOffset));
}

/**
 * Protects a NodeSelection restored by Source -> Rich mode switching against
 * spurious Blink DOM selectionchange resets on uneditable atom blocks until
 * genuine pointer or editing input occurs.
 */
export function modeNodeSelectionGuardPlugin(): Plugin {
  const key = new PluginKey<{ guarded: boolean }>('croquill-mode-node-selection-guard');
  return new Plugin({
    key,
    state: {
      init: () => ({ guarded: false }),
      apply(tr, value) {
        if (tr.getMeta(MODE_POSITION_META) === true) {
          return { guarded: tr.selection instanceof NodeSelection };
        }
        if (
          value.guarded &&
          (tr.docChanged ||
            tr.selectionSet ||
            tr.getMeta('pointer') ||
            tr.getMeta('croquill-user-key'))
        ) {
          return { guarded: false };
        }
        return value;
      },
    },
    props: {
      createSelectionBetween(view, $anchor, $head) {
        const { state } = view;
        // Keep the node selected when the browser reads back a caret. Native
        // edits and drops resolve selection against their changed document.
        return key.getState(state)?.guarded && state.selection instanceof NodeSelection &&
          $anchor.doc === state.doc && $head.doc === state.doc ? state.selection : null;
      },
      handleDOMEvents: {
        pointerdown(view) {
          if (key.getState(view.state)?.guarded) {
            view.dispatch(view.state.tr.setMeta('pointer', true).setMeta('addToHistory', false));
          }
          return false;
        },
        keydown(view, event) {
          if (event.isComposing || view.composing || event.keyCode === 229) return false;
          const isModifier =
            event.key === 'Control' || event.key === 'Shift' || event.key === 'Alt' || event.key === 'Meta';
          const isModeShortcut =
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            (event.key === '/' || event.code === 'Slash' || (event.shiftKey && event.code === 'KeyM'));
          if (!isModifier && !isModeShortcut && key.getState(view.state)?.guarded) {
            view.dispatch(view.state.tr.setMeta('croquill-user-key', true).setMeta('addToHistory', false));
          }
          return false;
        },
      },
    },
  });
}

/** Restores the caret's window position or the first exposed block after layout. */
export function scheduleModeScrollRestore(options: {
  targetMode: 'rich' | 'source';
  raw: string;
  anchor: ModeScrollAnchor;
  richView: PMView | null;
  sourceView: CMView | null;
  scrollContainer: HTMLElement;
}): () => void {
  const { targetMode, raw, anchor, richView, sourceView, scrollContainer } = options;
  let cancelled = false;
  let rafId = 0;
  let frame = 0;
  let stableFrames = 0;
  let previousAnchorOffset: number | null = null;
  let resized = true;
  const resizeObserver = new ResizeObserver(() => { resized = true; });
  const content = targetMode === 'rich' ? richView?.dom : sourceView?.dom;
  resizeObserver.observe(scrollContainer);
  if (content) resizeObserver.observe(content);
  const userInput = new AbortController();

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (rafId) cancelAnimationFrame(rafId);
    resizeObserver.disconnect();
    userInput.abort();
  };

  const document = scrollContainer.ownerDocument;
  const inputOptions = { capture: true, passive: true, signal: userInput.signal };
  for (const event of ['wheel', 'touchstart', 'pointerdown', 'compositionstart']) {
    document.addEventListener(event, cancel, inputOptions);
  }
  document.addEventListener('keydown', event => {
    const composing = targetMode === 'rich' ? richView?.composing : sourceView?.composing;
    if (event.isComposing || event.keyCode === 229 || composing) return;
    cancel();
  }, inputOptions);

  let richTargetBlock: AlignedBlock | null = null;
  if (targetMode === 'rich' && anchor.kind === 'block' && richView) {
    const alignment = buildDocumentAlignment(raw, richView.state.doc);
    richTargetBlock =
      alignment.blocks.find(b => b.rawStart === anchor.rawStart) ??
      alignment.blocks.find(b => b.rawEnd >= anchor.rawStart) ??
      alignment.blocks[alignment.blocks.length - 1] ??
      null;
  }

  const measureCurrentTop = (): number | null => {
    if (targetMode === 'source') {
      if (!sourceView) return null;
      if (anchor.kind === 'caret') {
        const rect = measureSourcePosRect(sourceView, sourceView.state.selection.main.head);
        return rect?.top ?? null;
      }
      return measureSourceBlockBox(sourceView, raw, anchor)?.top ?? null;
    }

    if (!richView) return null;
    if (anchor.kind === 'caret') {
      return measureRichSelectionRect(richView, richView.state.selection)?.top ?? null;
    }
    return richTargetBlock ? measureRichBlockBox(richView, richTargetBlock)?.top ?? null : null;
  };

  const step = () => {
    if (cancelled) return;
    if (targetMode === 'source') sourceView?.requestMeasure();

    const actualTop = measureCurrentTop();
    let settled = false;
    if (actualTop !== null) {
      const viewport = scrollContainer.getBoundingClientRect();
      const desiredTop = anchor.kind === 'caret' ? Math.max(viewport.top, anchor.top) : viewport.top + anchor.offsetFromVpTop;
      const currentScroll = scrollContainer.scrollTop;
      const maxScroll = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
      const targetScroll = Math.max(0, Math.min(maxScroll, currentScroll + actualTop - desiredTop));
      const anchorOffset = actualTop + currentScroll - viewport.top;
      if (Math.abs(targetScroll - currentScroll) > 0.5) {
        scrollContainer.scrollTop = targetScroll;
      } else if (!resized && previousAnchorOffset !== null && Math.abs(anchorOffset - previousAnchorOffset) <= 0.5) {
        // Crepe mounts visible code blocks via IntersectionObserver. An
        // unchanged height can still be the placeholder's height for a frame.
        const placeholders = targetMode === 'rich' ? content?.querySelectorAll('.milkdown-code-block-placeholder') : undefined;
        settled = !Array.from(placeholders ?? []).some(placeholder => {
          const bounds = placeholder.getBoundingClientRect();
          return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
        });
      }
      previousAnchorOffset = anchorOffset;
    }
    resized = false;
    stableFrames = settled ? stableFrames + 1 : 0;

    frame += 1;
    if (frame < MAX_SCROLL_RESTORE_FRAMES && stableFrames < STABLE_SCROLL_RESTORE_FRAMES) {
      rafId = requestAnimationFrame(step);
    } else {
      cancel();
    }
  };

  if (targetMode === 'source') sourceView?.requestMeasure();
  rafId = requestAnimationFrame(step);
  return cancel;
}
