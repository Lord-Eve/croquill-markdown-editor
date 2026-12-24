import type { NodeSchema } from '@milkdown/kit/transformer';
import { Crepe } from '@milkdown/crepe';
import { uploadConfig } from '@milkdown/kit/plugin/upload';
import { dropIndicatorPlugin } from '@milkdown/kit/plugin/cursor';
import { trailingConfig } from '@milkdown/kit/plugin/trailing';
import { isImageFile } from './images';
import { hasFileTransfer } from './file-drop';
import { commandsCtx, editorViewCtx, editorViewOptionsCtx, nodesCtx, parserCtx, serializerCtx, remarkPluginsCtx, remarkStringifyOptionsCtx } from '@milkdown/kit/core';
import { docSchema, emphasisKeymap, emphasisStarInputRule, emphasisUnderscoreInputRule, headingKeymap, wrapInHeadingInputRule, inlineCodeInputRule, inlineCodeKeymap, strongInputRule, strongKeymap, syncListOrderPlugin } from '@milkdown/kit/preset/commonmark';
import { insertTableCommand, strikethroughInputRule, strikethroughKeymap } from '@milkdown/kit/preset/gfm';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { $inputRule, $prose } from '@milkdown/kit/utils';
import { InputRule } from '@milkdown/kit/prose/inputrules';
import { Typewriter, writingDecorations } from './writing-modes';
import { handleBlockBoundary } from './block-boundary';
import { NodeSelection, Plugin, Selection, TextSelection, type Command, type Transaction as ProseTransaction } from '@milkdown/kit/prose/state';
import type { EditorView as RichView } from '@milkdown/kit/prose/view';
import { setBlockType, wrapIn } from '@milkdown/kit/prose/commands';
import { wrapInList, liftListItem, sinkListItem } from '@milkdown/kit/prose/schema-list';
import { closeHistory, isHistoryTransaction, undo as richUndo, redo as richRedo } from '@milkdown/kit/prose/history';
import { Fragment, type Node as RichNode, type Slice } from '@milkdown/kit/prose/model';
import { Prec, EditorState, EditorSelection, Transaction } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory, undo, redo } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { defaultHighlightStyle, syntaxHighlighting, bracketMatching } from '@codemirror/language';
import { classHighlighter, tagHighlighter, tags } from '@lezer/highlight';
import { highlightSelectionMatches } from '@codemirror/search';
import { astHeadings, countTopLevelAstHeadings, detectUnsafeMarkdown, hasEquivalentMarkdownStructure, markdownAllHeadings, markdownOutline, type MarkdownOutlineItem, preservedMarkdownBlocks, splitFrontmatter } from './fidelity';
import { orderedVisibleHeading, pickVisibleHeadingIndex } from './outline-tree';
import { applyRichSelectionFromRaw, applySourceSelectionFromRaw, captureModePosition, createSourceSegmentLookup, initializeRichModePosition, modeNodeSelectionGuardPlugin, scheduleModeScrollRestore } from './mode-position';
import { handleHtmlBlockKey, htmlBlockPlugin, isFocusedHtmlSource, isHtmlSourceComposing, rawMarkdownBlock } from './raw-markdown';
import { configureHtmlBreaks, handleHtmlBreakKey } from './html-break';
import { handleShiftEnterSplit, splitAtLineBreak } from './line-break-split';
import { parseMarkdownAst, retainMarkdown, sharedRichParser } from './markdown-ast';
import { deferredLayout } from './deferred-layout';
import { blocksChanged, changedBlocks, compareBlocks, copyIndex, fragment, indexBlocks, indexMarkdown, localMarkdown, oldBlock, type BlockIndex, type BlockPlaces, type BlockWriter } from './local-markdown';
import { markerCharacter, matchesRichDocument, preserveUntouchedSource, type PreserveOptions } from './untouched-source';
import { writeBlocks, type Reach } from './block-by-block';
import { haveSameLetters, withLineEnding } from './same-source';
import { EMPTY_PARAGRAPH_MARK } from './empty-paragraphs';
import { caretParagraph, isEmptyRichParagraph, lastContentIndex, settleEmptyParagraphs, settleWritten, withEmptyParagraphMarks, withoutCaretParagraph } from './empty-paragraph-writer';
import { RESERVED, unmarkSpaces, writeSpaces } from './draft-marks';
import { adoptMarks, markEdgeSpaces, publishDraft, referenceLeads, StandIns } from './draft-source';
import { sameDocument } from './rich-match';
import { isOrderedListEnter, splitOrderedListItem } from './list-enter';
import { listLabelPlugin } from './list-labels';
import { applyListOrders, listItemMarkers, planListMove, writeListMarkers, type ListMovePlan } from './list-markers';
import { preserveTableSource } from './table-source';
import { configureTables } from './table-repair';
import { configureEmptyListItems, preserveEmptyListSource } from './empty-list';
import { createInlineRawMarkdown, handleInlineRawKey, hasUnsafeInlineTableContent } from './inline-raw';
import { alertBlock, configureAlerts } from './alerts';
import { highlightMark } from './highlight';
import { configureInlineSource } from './inline-source-markdown';
import { blockSpans, deleteHeadingAttribute, handleSourceArrow, handleSourceEnter, inlineSourcePlugin, insertOrEditLink, linkAtCoords, toggleInlineSyntax, visibleText } from './inline-source-view';
import { customHeadingId, matchHeading } from './heading-anchors';
import { guardLineStart, INLINE_OBJECT, isOpenLinkClick } from './inline-source';
import { hasPlainExtension, preserveRenderedSource } from './rendered-source';
import { configureTocFootnotes, footnoteInputRule, handleTocFootnoteKey, tocBlock, tocFootnotePlugin } from './toc-footnotes';
import { richMarkdownTransforms } from './rich-markdown';
import { SearchPanel, type SearchReplaceResult } from './search-panel';
import { RichSearchPainter } from './rich-search';
import { applySourceChanges, normalizedOffset, normalizedSource, replacementProblem, sourceOffset, type SearchMatch, type SearchOptions, type SourceChange } from './search-core';
import { setSourceMatches, setSourceVersion, sourceSearchHighlights, sourceVersion, sourceVersionHistory } from './source-search-state';
import { nextHeadingLevel, sourceHeadingChange } from './heading-level';
import { CROQUILL_CLIPBOARD_MIME, handleRichCopyCut } from './rich-copy';
import { configureImageText, pasteLine } from './paste-text';
import './rendered-syntax.css';

function sourceCodeSchema(schema: NodeSchema): NodeSchema {
  return {
    ...schema,
    attrs: { ...schema.attrs, info: { default: '', validate: 'string' } },
    parseMarkdown: { match: schema.parseMarkdown.match, runner(state, node, type) {
      state.openNode(type, { language: node.lang ?? '', info: node.meta ?? '' });
      // The embedded CodeMirror uses a single position for each line break.
      if (node.value) state.addText(String(node.value).replace(/\r\n?/g, '\n'));
      state.closeNode();
    } },
    toMarkdown: { match: schema.toMarkdown.match, runner(state, node) {
      if (!node.attrs.info) return schema.toMarkdown.runner(state, node);
      state.addNode('code', undefined, node.textContent, { lang: node.attrs.language, meta: node.attrs.info });
    } },
  };
}

/** The stock writer drops an empty paragraph at the end. It is a blank line of the file here; the one
 * the editor adds for the caret is left out before writing (`withoutCaretParagraph`). */
function wholeDocSchema(schema: NodeSchema): NodeSchema {
  return {
    ...schema,
    attrs: { ...schema.attrs, croquillSourceVersion: { default: '', validate: 'string' } },
    toMarkdown: { match: schema.toMarkdown.match, runner(state, node) { state.openNode('root').next(node.content); } },
  };
}

function insertBlockAfterRawSelection(view: RichView, node: RichNode): ProseTransaction {
  const { state } = view;
  const { selection } = state;
  if (selection instanceof NodeSelection && selection.node.type.name === 'croquill_raw_block') {
    const insertPos = selection.to;
    let tr = state.tr.insert(insertPos, node);
    const afterPos = insertPos + node.nodeSize;
    const next = Selection.findFrom(tr.doc.resolve(afterPos), 1);
    if (next) return tr.setSelection(next);
    const paragraph = state.schema.nodes.paragraph;
    if (paragraph) {
      tr = tr.insert(afterPos, paragraph.create());
      return tr.setSelection(Selection.near(tr.doc.resolve(afterPos), 1));
    }
    return tr.setSelection(Selection.near(tr.doc.resolve(afterPos), -1));
  }
  return state.tr.replaceSelectionWith(node);
}

function moveCaretAfterRawSelection(view: RichView): void {
  const { state } = view;
  const { selection, schema } = state;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'croquill_raw_block') return;
  const insertPos = selection.to;
  const nextNode = state.doc.resolve(insertPos).nodeAfter;
  if (nextNode?.type === schema.nodes.paragraph && nextNode.content.size === 0) {
    view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, insertPos + 1)).scrollIntoView());
    return;
  }
  const paragraph = schema.nodes.paragraph;
  if (!paragraph) return;
  const tr = state.tr.insert(insertPos, paragraph.create());
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, insertPos + 1)).scrollIntoView());
}

/** Ctrl+0 / Ctrl+= / Ctrl+-; `code` covers layouts and IME states that change `key`. */
function headingLevelShortcut(event: KeyboardEvent): string | null {
  if (event.shiftKey) return null;
  if (event.key === '0' || event.code === 'Digit0') return 'paragraph';
  if (event.key === '=' || event.code === 'Equal') return 'heading-up';
  if (event.key === '-' || event.code === 'Minus') return 'heading-down';
  return null;
}

function handleListHeadingEnter(view: RichView, event: KeyboardEvent): boolean {
  if (event.key !== 'Enter' || event.isComposing || view.composing || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
  const { selection, schema, tr } = view.state, { $from } = selection;
  if (!selection.empty || $from.parent.type !== schema.nodes.heading || $from.parentOffset !== $from.parent.content.size ||
      $from.node(-1).type !== schema.nodes.list_item) return false;
  const pos = $from.after();
  tr.insert(pos, schema.nodes.paragraph.create());
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView());
  event.preventDefault();
  return true;
}

const isMarkdownBreak = (node: RichNode | null | undefined) => !!node && node.type.name === 'hardbreak' && !node.attrs.croquillHtmlBreak;

/** Eat a soft or hard Markdown line break right at the split point in the same undo step. */
function handleSplitLineBreakEnter(view: RichView, event: KeyboardEvent): boolean {
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || view.composing) return false;
  const { selection, schema } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type !== schema.nodes.paragraph) return false;
  for (let depth = $from.depth - 1; depth > 0; depth--) {
    if (['table_cell', 'table_header'].includes($from.node(depth).type.name)) return false;
  }
  const delFrom = isMarkdownBreak($from.nodeAfter) ? $from.pos : isMarkdownBreak($from.nodeBefore) ? $from.pos - 1 : -1;
  if (delFrom < 0) return false;
  if (!splitAtLineBreak(view, delFrom, delFrom + 1)) return false;
  event.preventDefault();
  return true;
}

/** Typora: Backspace at the very start of a heading turns it into a paragraph in one step. */
function handleHeadingStart(view: RichView, event: KeyboardEvent): boolean {
  if ((event.key !== 'Backspace' && event.key !== 'Delete') || event.isComposing || view.composing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  const { $from, empty } = view.state.selection, { heading, paragraph } = view.state.schema.nodes;
  if (!empty || $from.parent.type !== heading || $from.parentOffset !== 0) return false;
  // Let native forward deletion handle graphemes. Bypass Milkdown's
  // LiftFirstListItem binding when the heading is inside a list.
  if (event.key === 'Delete') return $from.parent.content.size > 0 && $from.node(-1).type.name === 'list_item';
  if (!setBlockType(paragraph)(view.state, view.dispatch, view)) return false;
  event.preventDefault();
  return true;
}

/** The ranges of the top-level blocks of a text. */
function blockRanges(text: string): { from: number; to: number }[] {
  const { prefix, body } = splitFrontmatter(text);
  return parseMarkdownAst(body).children.map(node => ({ from: prefix.length + node.position!.start.offset!, to: prefix.length + node.position!.end.offset! }));
}

/** Map pending text edits back to their original blocks, keeping list markers and whitespace. */
function preserveInlineEdit(raw: string, before: RichNode, after: RichNode, serialized: string, plainExtension = hasPlainExtension(raw)): string {
  if (!plainExtension && !/<[a-z]/i.test(raw)) return serialized;
  const { body, prefix } = splitFrontmatter(raw);
  const segmentsAt = createSourceSegmentLookup(body, prefix.length);
  const changes: SourceChange[] = [];
  function compare(block: RichNode, next: RichNode, pos: number): boolean {
    if (block.eq(next)) return true;
    if (block.type !== next.type) return false;
    if (!block.isTextblock) {
      if (block.childCount !== next.childCount) return false;
      let offset = block === before ? 0 : pos + 1;
      for (let i = 0; i < block.childCount; i++) {
        const child = block.child(i);
        if (!compare(child, next.child(i), offset)) return false;
        offset += child.nodeSize;
      }
      return true;
    }
    // At the start of a line, as with an underline below it, the text of a heading can start a block.
    if (block.type.name === 'heading' && guardLineStart(next.textContent, next.textContent, true) !== next.textContent) return false;
    // A heading's generated ID can change together with its text. Compare its inline content.
    const from = block.content.findDiffStart(next.content), end = block.content.findDiffEnd(next.content);
    if (from == null || !end) return true;
    const overlap = Math.max(0, from - Math.min(end.a, end.b));
    const to = end.a + overlap;
    if (!plainExtension && !blockSpans(block).some(span => span.html && span.from <= from && to <= span.to)) return false;
    const insert = next.textBetween(from, end.b + overlap, '\n', INLINE_OBJECT);
    if (/[\r\n]/.test(insert) || insert.includes(INLINE_OBJECT)) return false;
    const segments = segmentsAt(before.resolve(pos + 1));
    // A backslash that only protects a line may not be needed any more.
    if (segments?.some(segment => segment.pmFrom === segment.pmTo)) return false;
    const segment = segments?.find(segment => segment.kind === 'exact' && segment.pmFrom <= from && to <= segment.pmTo);
    if (!segment) return false;
    changes.push({ from: segment.rawFrom + from - segment.pmFrom, to: segment.rawFrom + to - segment.pmFrom, insert });
    return true;
  }
  if (!compare(before, after, 0) || !changes.length) return serialized;
  const candidate = applySourceChanges(raw, changes);
  return hasEquivalentMarkdownStructure(candidate, serialized) ? candidate : serialized;
}
import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/frame.css';

export type EditingMode = 'rich' | 'source';
/** The writer's draft, when it differs from the published source `raw` (src/draft-source.ts). */
interface Drafted { raw: string; draft: string }
/** A document that was published, and what its source was. */
interface KeptSource { doc: RichNode; text: string; drafted?: Drafted; index?: BlockIndex | null }
/** An edit of block number `at` alone: what it was and what it became, each with its source. `isLocal`: nothing else
 * in the file changed with it. */
interface BlockStep { at: number; before: { node: RichNode; text: string }; after: { node: RichNode; text: string }; isLocal: boolean }
const UNRELIABLE_ROUND_TRIP = '此文档的部分结构无法可靠往返转换，已保留原文并启用源码保护';
export interface MarkdownSurfaceOptions {
  richRoot: HTMLElement;
  sourceRoot: HTMLElement;
  scrollContainer?: HTMLElement;
  isUntitled?: () => boolean;
  onChange: (markdown: string) => void;
  onEdit?: () => void;
  onDirty?: () => void;
  onWarning?: (message: string) => void;
  resolveImage: (src: string) => Promise<string>;
  onImageFiles?: (files: File[], clipboard: boolean) => void;
  uploadImage?: (file: File) => Promise<string | null>;
  onOpenLink?: (href: string) => void;
  onLinkHint?: (message: string) => void;
}

/** Two mature editing surfaces, with the unmodified Markdown kept independently. */
export class MarkdownSurface {
  private crepe?: Crepe;
  private inlineRaw?: ReturnType<typeof createInlineRawMarkdown>;
  private source?: EditorView;
  private raw = '';
  private richNotice: string | null = null;
  private richInput?: string;
  private sourceInput?: string;
  private richSnapshot?: RichNode;
  private richOriginDocument?: RichNode;
  private drafted?: Drafted;
  private plainFile = false; // The opened text contains characters that the draft uses as marks.
  private plainDraft = false; // There is no draft: such characters are in the document now or were there before the last edit.
  private standIns = new StandIns(text => this.parseRich(text));
  private readonly settledLeads = new Map<string, string>();
  private readonly readBack = new WeakMap<RichNode, boolean>();
  /** The top-level blocks in the draft. */
  private blockIndex: BlockIndex | null = null;
  private originalRanges = new WeakMap<RichNode, string>();
  private releaseOrigin?: () => void;
  private forceFullSerialization = false; // Browser tests can compare the reference writer.
  private richOriginText = '';
  private finalLineEnding: boolean | undefined;
  private sourceOriginDocument = '';
  private sourceOriginText = '';
  private currentMode: EditingMode = 'rich';
  private safetyReason: string | null = null;
  private suppress = false;
  private richTimer: ReturnType<typeof setTimeout> | undefined;
  private destroyed = false;
  private deferredFocus?: () => void;
  private readonly find: SearchPanel;
  private readonly searchPainter: RichSearchPainter;
  private replacementVersion = 0;
  private sourceUpdating = false;
  private richExactSources = new Map<string, string>();
  private richExactDrafts = new Map<string, { doc: RichNode; drafted?: Drafted }>();
  private sourceExactSources = new Map<string, string>();
  private richContextVersion = '';
  private unreliableRich?: string;
  private richDefaultNewline = '\n';
  private richContexts = new Map<string, { base: string; origin: RichNode | undefined; originText: string; notice: string | null }>();
  /** Documents just before a step that changed blocks (Enter, a list Tab, a removed paragraph) or
   * wrote the whole document, and their published source, for an exact undo. The newest is first. */
  private richEnterSources: KeptSource[] = [];
  /** The last edits of single blocks. The newest is first, too. */
  private blockSteps: BlockStep[] = [];
  /** Whether steps were undone or redone since the last publish. */
  private hasTravelled = false;
  /** The document that is being written: that of the editor, with known blocks in the place of equal ones. */
  private toWrite: RichNode | undefined;
  /** Whether only the changed blocks were written the last time. */
  private wroteLocally = false;
  private numberListEnter = false;
  private listMovePlan: { doc: RichNode; block: number; blockPos: number; plan: ListMovePlan } | undefined;
  private linkHintShown = false;
  private outlineCache?: { raw: string; items: MarkdownOutlineItem[] };
  private cancelModeScrollRestore?: () => void;
  private readonly typewriter?: Typewriter;

  setWritingMode(name: 'focus-mode' | 'typewriter', enabled: boolean): void {
    if (name === 'focus-mode') this.options.richRoot.classList.toggle(name, enabled);
    else this.typewriter?.setEnabled(enabled);
  }

  constructor(private readonly options: MarkdownSurfaceOptions) {
    if (options.scrollContainer) this.typewriter = new Typewriter(options.richRoot, options.scrollContainer, () => this.richView());
    this.searchPainter = new RichSearchPainter(options.richRoot);
    this.find = new SearchPanel({
      text: () => this.getMarkdown(), focus: () => this.focus(),
      replace: (matches, replacement) => this.replaceSearchMatches(matches, replacement),
      paint: (text, matches, current, query, settings) => this.paintSearch(text, matches, current, query, settings),
      reveal: (index, match) => {
        this.typewriter?.cancel();
        if (this.currentMode === 'rich') this.searchPainter.reveal(index);
        else if (this.source) { const from = normalizedOffset(this.raw, match.from), to = normalizedOffset(this.raw, match.to); this.source.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: 'center' }) }); }
      },
      clear: () => { this.searchPainter.clear(); this.source?.dispatch({ effects: setSourceMatches.of({ matches: [], current: 0 }) }); },
    });
    this.find.mount(options.richRoot);
    options.richRoot.addEventListener('keydown', this.handleKeyAfterTravel, { capture: true });
    for (const root of [options.richRoot, options.sourceRoot]) {
      root.addEventListener('paste', this.handleImagePaste, { capture: true });
      root.addEventListener('drop', this.handleImageDrop, { capture: true });
      root.addEventListener('dragover', this.handleImageDragOver, { capture: true });
      root.addEventListener('keydown', this.handleSearchShortcut, { capture: true });
    }
  }

  /** What undo or redo brought back is published before the next edit, with the source it had. Written together
   * with that edit it would get the default spelling. */
  private settleTravel(): void {
    if (this.hasTravelled && !this.isComposing()) this.getMarkdown();
  }
  /** The first key of an input method comes before its composition, and there is no other chance until that ends.
   * All other edits are seen as transactions. The keys of undo and redo themselves can be held down. */
  private handleKeyAfterTravel = (event: KeyboardEvent): void => {
    if (!event.ctrlKey && !event.metaKey && !['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) this.settleTravel();
  };

  private handleSearchShortcut = (event: KeyboardEvent): void => {
    if (event.isComposing || this.isComposing() || event.altKey || !(event.ctrlKey || event.metaKey) || !['f', 'h'].includes(event.key.toLowerCase())) return;
    event.preventDefault(); event.stopPropagation(); this.toggleSearch(event.key.toLowerCase() === 'h');
  };
  openSearch(replace = false): void {
    if (this.hasFocusedComposition()) return;
    let selection = '';
    if (this.currentMode === 'source' && this.source) { const range = this.source.state.selection.main; selection = this.source.state.sliceDoc(range.from, range.to); }
    else if (this.crepe) { const view = this.richView(); selection = view.state.doc.textBetween(view.state.selection.from, view.state.selection.to, '\n'); }
    this.find.open(replace, selection);
  }
  toggleSearch(replace = false): void { if (!this.hasFocusedComposition()) this.find.toggle(replace); }
  private publishChange(text: string): void {
    this.options.onChange(text);
    if (this.sourceUpdating) queueMicrotask(() => { if (!this.destroyed) this.find.documentChanged(); });
    else this.find.documentChanged();
  }
  private paintSearch(text: string, matches: SearchMatch[], current: number, query: string, settings: SearchOptions): void {
    if (this.currentMode === 'rich' && this.crepe) this.searchPainter.paint(text, this.richView(), matches, current, query, settings);
    else {
      this.searchPainter.clear();
      this.source?.dispatch({ effects: setSourceMatches.of({ matches: matches.map(match => ({ from: normalizedOffset(text, match.from), to: normalizedOffset(text, match.to) })), current }) });
    }
  }

  private isEditingHtmlSource(target?: EventTarget | null): boolean {
    return this.currentMode === 'rich' && (
      isFocusedHtmlSource(this.options.richRoot) ||
      (target instanceof Element && !!target.closest('textarea.croquill-html-source'))
    );
  }

  private handleImagePaste = (event: ClipboardEvent): void => {
    if (this.isEditingHtmlSource(event.target)) {
      const files = Array.from(event.clipboardData?.files || []).filter(isImageFile);
      if (files.length) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    const html = event.clipboardData?.getData('text/html') || '';
    // A copied web image keeps its URL instead of uploading a browser-provided bitmap.
    if (/<img\b[^>]*\bsrc=["']https?:/i.test(html)) return;
    const files = Array.from(event.clipboardData?.files || []).filter(isImageFile);
    if (!files.length) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (!this.isComposing()) this.options.onImageFiles?.(files, true);
  };
  private handleImageDrop = (event: DragEvent): void => {
    if (!hasFileTransfer(event.dataTransfer)) return;
    // Ignore non-image files too: neither the browser nor an editor plugin may open them.
    event.preventDefault(); event.stopImmediatePropagation();
    const files = Array.from(event.dataTransfer?.files || []).filter(isImageFile);
    if (!files.length || this.isComposing() || this.isEditingHtmlSource(event.target)) return;
    this.placeImageCursor(event.clientX, event.clientY);
    this.options.onImageFiles?.(files, false);
  };
  private handleImageDragOver = (event: DragEvent): void => {
    if (hasFileTransfer(event.dataTransfer)) event.preventDefault();
  };

  placeImageCursor(x: number, y: number): void {
    if (this.isComposing() || this.isEditingHtmlSource()) return;
    if (this.currentMode === 'source' && this.source) {
      const pos = this.source.posAtCoords({ x, y });
      if (pos !== null) this.source.dispatch({ selection: { anchor: pos } });
    } else if (this.crepe) {
      const view = this.richView();
      const pos = view.posAtCoords({ left: x, top: y });
      if (pos) view.dispatch(view.state.tr
        .setSelection(TextSelection.near(view.state.doc.resolve(pos.pos)))
        .setMeta('pointer', true)
        .setMeta('addToHistory', false));
    }
  }

  insertImage(src: string): void {
    if (this.isComposing() || this.destroyed || this.isEditingHtmlSource()) return;
    if (this.currentMode === 'source' && this.source) {
      const { from, to } = this.source.state.selection.main;
      const text = `![](${src})`;
      this.source.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: 'input' });
    } else if (this.crepe) {
      const view = this.richView();
      const type = view.state.schema.nodes['image-block'];
      view.dispatch(insertBlockAfterRawSelection(view, type.create({ src, alt: '' })).scrollIntoView());
      this.notifyRichChange();
    }
  }

  get mode(): EditingMode { return this.currentMode; }
  getSafetyReason(): string | null { return this.safetyReason; }
  getRichNotice(): string | null { return this.currentMode === 'rich' ? this.richNotice : null; }

  async init(markdownText: string): Promise<void> { await this.load(markdownText); }

  async load(markdownText: string): Promise<void> {
    this.typewriter?.cancel();
    this.cancelModeScrollRestore?.();
    this.cancelModeScrollRestore = undefined;
    this.cancelRichTimer();
    this.suppress = true;
    this.raw = markdownText;
    this.richNotice = null;
    this.richInput = undefined;
    this.sourceInput = undefined;
    this.richSnapshot = undefined;
    this.blockIndex = null;
    this.releaseOrigin?.(); this.releaseOrigin = undefined;
    this.richExactSources.clear(); this.richExactDrafts.clear(); this.sourceExactSources.clear(); this.richContexts.clear(); this.richContextVersion = '';
    this.safetyReason = detectUnsafeMarkdown(markdownText);
    this.clearHeadingCache();
    this.source?.destroy();
    this.source = undefined;
    if (this.crepe) await this.crepe.destroy();
    this.crepe = undefined;
    this.options.richRoot.replaceChildren();
    this.options.sourceRoot.replaceChildren();
    try {
      if (this.safetyReason) {
        this.currentMode = 'source';
        this.ensureSource();
      } else {
        this.currentMode = 'rich';
        await this.ensureRich();
        if (this.safetyReason) {
          this.currentMode = 'source';
          this.ensureSource();
        }
      }
      this.applyVisibility();
    } finally { this.suppress = false; }
    this.find.mount(this.options.richRoot); this.find.documentChanged();
  }

  async setMode(mode: EditingMode): Promise<void> {
    if (this.hasFocusedComposition()) return;
    this.typewriter?.cancel();
    this.cancelModeScrollRestore?.();
    this.cancelModeScrollRestore = undefined;
    const fromMode = this.currentMode;
    this.getMarkdown();
    const shouldCapture = fromMode !== mode;
    const captured = shouldCapture
      ? captureModePosition({
          fromMode,
          raw: this.raw,
          richView: this.crepe ? this.richView() : null,
          sourceView: this.source ?? null,
          scrollContainer: this.options.scrollContainer,
        })
      : null;

    let rebuiltRich = false;
    if (mode === 'rich') {
      this.safetyReason = detectUnsafeMarkdown(this.raw);
      if (this.safetyReason) {
        this.currentMode = 'source';
        this.ensureSource();
      } else {
        rebuiltRich = await this.ensureRich(captured?.rawOffset);
        this.currentMode = this.safetyReason ? 'source' : 'rich';
        if (this.safetyReason) this.ensureSource();
      }
    } else {
      this.ensureSource();
      this.currentMode = 'source';
    }

    this.applyVisibility();
    this.focus();

    if (captured && fromMode !== this.currentMode) {
      if (fromMode === 'rich' && this.currentMode === 'source' && this.source) {
        applySourceSelectionFromRaw(this.source, this.raw, captured.rawOffset);
      } else if (fromMode === 'source' && this.currentMode === 'rich' && this.crepe && !rebuiltRich) {
        applyRichSelectionFromRaw(this.richView(), this.raw, captured.rawOffset);
      }
    }

    this.find.documentChanged();

    if (captured?.scrollAnchor && fromMode !== this.currentMode && this.options.scrollContainer) {
      this.cancelModeScrollRestore = scheduleModeScrollRestore({
        targetMode: this.currentMode,
        raw: this.raw,
        anchor: captured.scrollAnchor,
        richView: this.crepe ? this.richView() : null,
        sourceView: this.source ?? null,
        scrollContainer: this.options.scrollContainer,
      });
    }
  }

  /** Flush synchronously, so Ctrl+S immediately after a keystroke saves that keystroke. */
  getMarkdown(): string {
    if (!this.suppress && this.currentMode === 'rich' && this.crepe && this.richSnapshot) {
      const document = this.richView().state.doc;
      if (!document.eq(this.richSnapshot)) {
        const version = String(document.attrs.croquillSourceVersion || '');
        const changedContext = version !== this.richContextVersion;
        if (changedContext) {
          const context = this.richContexts.get(version);
          if (context) { this.richInput = context.base; this.richOriginDocument = context.origin; this.setOriginText(context.originText); this.richNotice = context.notice; }
          this.richContextVersion = version;
        }
        const key = this.richExactSources.size ? JSON.stringify(document.toJSON()) : '', exact = this.richExactSources.get(key);
        const original = exact === undefined && this.richOriginDocument && sameDocument(this.richOriginDocument, document) ? this.richOriginText : undefined;
        // Only the numbers shown in a list or the IDs of headings can have changed. The source has neither.
        const present: KeptSource = { doc: this.richSnapshot, text: this.raw, drafted: this.drafted, index: this.blockIndex };
        const known = exact === undefined && original === undefined ? [present, ...this.richEnterSources].find(({ doc }) => sameDocument(doc, document)) : undefined;
        const restored = exact ?? original ?? known?.text;
        // A step that is undone can be redone, and has to give the same source again.
        if (!changedContext && (blocksChanged(this.richSnapshot, document) || this.hasTravelled && !this.isOneStep(document))) this.keepSource();
        if (restored !== undefined) {
          this.returnTo(document, { text: restored, ...known ?? this.richExactDrafts.get(key) ?? { doc: this.richOriginDocument } });
        } else {
          if (changedContext) this.blockIndex = null;
          const next = this.hasTravelled && !changedContext ? this.startFromNearest(document) : document, step = this.singleStep(next);
          this.raw = this.writeRich(next);
          if (next !== document) {
            if (!this.plainDraft) this.adoptDocument(document, next);
            if (this.blockIndex?.caret) caretParagraph(document.lastChild!);
          }
          if (this.listMovePlan?.doc === document) this.writeListMovePlan(document, this.listMovePlan);
          if (step) this.rememberStep(step, document);
        }
        this.richSnapshot = document;
        this.richInput = this.raw;
        this.cancelRichTimer();
        this.publishChange(this.raw);
      }
      this.hasTravelled = false;
    }
    return this.raw;
  }

  focus(): void {
    if (this.deferredFocus) { this.deferredFocus(); return; }
    if (this.currentMode === 'source') this.source?.focus();
    else if (this.crepe) this.richView().focus();
  }

  /** An inert editor cannot focus. Replay focus only after the operation unlocks it. */
  deferFocus(): () => void {
    const previous = document.activeElement;
    const ownsFocus = (element: Element | null) => !!element &&
      (!!this.source?.contentDOM.contains(element) || !!this.crepe && this.richView().dom.contains(element));
    let requested = ownsFocus(previous);
    this.deferredFocus = () => { requested = true; };
    return () => {
      this.deferredFocus = undefined;
      const hasOpenOverlay = Array.from(document.querySelectorAll('dialog[open], [popover]:popover-open'))
        .some(element => !element.closest('[data-croquill-html]'));
      if (!requested || this.destroyed || hasOpenOverlay) return;
      const current = document.activeElement;
      // Respect a dialog/control the user moved to while native IO was pending.
      if (current && current !== document.body && current !== previous && !ownsFocus(current)) return;
      // Both editors keep their model selection through blur. focus() syncs it to
      // the DOM without adding a history step or overwriting an inserted image's caret.
      this.focus();
    };
  }

  isComposing(): boolean {
    return this.find.composing || (this.currentMode === 'source' ? !!this.source?.composing : !!this.crepe && (this.richView().composing || isHtmlSourceComposing(this.options.richRoot)));
  }

  /** A blurred editor may retain its IME flag until the platform sends end. */
  hasFocusedComposition(): boolean {
    const focused = document.activeElement;
    if (focused && this.find.root.contains(focused)) return this.find.composing;
    const root = this.currentMode === 'source' ? this.options.sourceRoot : this.options.richRoot;
    if (!focused || !root.contains(focused)) return false;
    if (this.currentMode === 'source') return !!this.source?.compositionStarted;
    return isFocusedHtmlSource(this.options.richRoot) ? isHtmlSourceComposing(this.options.richRoot) : !!this.crepe && this.richView().composing;
  }

  getOutline(): MarkdownOutlineItem[] {
    // Outline labels follow the last published source, including after idle serialization.
    const text = this.raw;
    if (this.outlineCache?.raw !== text) {
      this.outlineCache = { raw: text, items: markdownOutline(text) };
    }
    return this.outlineCache.items;
  }

  private headingCache?: { root: HTMLElement; observer: MutationObserver; targets?: (HTMLElement | null)[]; measured: { element: HTMLElement; index: number }[] };

  private clearHeadingCache(): void {
    this.headingCache?.observer.disconnect();
    this.headingCache = undefined;
  }

  private getRichOutlineTargets(): (HTMLElement | null)[] {
    if (!this.crepe) return [];
    const view = this.richView();
    const root = view.dom;
    if (this.headingCache?.root !== root) {
      this.clearHeadingCache();
      const observer = new MutationObserver(records => this.invalidateHeadingTargets(records));
      observer.observe(root, { childList: true, characterData: true, subtree: true });
      this.headingCache = { root, observer, measured: [] };
    }
    const cache = this.headingCache;
    this.invalidateHeadingTargets(cache.observer.takeRecords());
    if (cache.targets) return cache.targets;
    const targets: (HTMLElement | null)[] = [];
    view.state.doc.forEach((node, pos) => {
      if (node.type.name === 'heading') {
        const dom = view.nodeDOM(pos);
        targets.push(dom instanceof HTMLElement ? dom : null);
      } else if (node.type.name === 'croquill_raw_block' && node.attrs.kind !== 'html') {
        const count = countTopLevelAstHeadings(String(node.attrs.value ?? ''));
        const dom = view.nodeDOM(pos);
        const element = dom instanceof HTMLElement ? dom : null;
        for (let i = 0; i < count; i++) targets.push(element);
      }
    });
    cache.targets = targets;
    cache.measured = targets.flatMap((element, index) => element ? [{ element, index }] : []);
    return targets;
  }

  private invalidateHeadingTargets(records: MutationRecord[]): void {
    const cache = this.headingCache;
    if (!cache?.targets) return;
    const selector = 'h1,h2,h3,h4,h5,h6,[data-croquill-raw]';
    for (const record of records) {
      const element = record.target instanceof Element ? record.target : record.target.parentElement;
      if (element?.closest('pre[data-croquill-raw]') || (record.target === cache.root &&
          [...record.addedNodes, ...record.removedNodes].some(node => node instanceof Element && node.matches(selector)))) {
        cache.targets = undefined;
        break;
      }
    }
  }

  visibleHeading(count: number, top: number, bottom: number): number {
    if (this.currentMode === 'source' && this.source) {
      const cm = this.source;
      const lines = cm.state.doc.lines;
      const boxes = this.getOutline().map(heading => {
        const line = cm.state.doc.line(Math.max(1, Math.min(lines, heading.line)));
        const block = cm.lineBlockAt(line.from);
        return { top: cm.documentTop + block.top, bottom: cm.documentTop + block.bottom };
      });
      return boxes.length === count ? pickVisibleHeadingIndex(boxes, top, bottom) : -1;
    }
    const targets = this.getRichOutlineTargets();
    if (targets.length !== count) return -1;
    const measured = this.headingCache?.measured;
    if (!measured?.length) return -1;
    const index = orderedVisibleHeading(measured.length, i => measured[i].element.getBoundingClientRect(), top, bottom);
    return measured[index]?.index ?? -1;
  }

  jumpToFragment(fragment: string): boolean {
    if (this.currentMode === 'source' && this.source) {
      const headings = markdownAllHeadings(this.source.state.doc.toString());
      const heading = headings[matchHeading(headings, fragment)];
      if (!heading) return false;
      this.typewriter?.cancel();
      const position = this.source.state.doc.line(Math.min(heading.line, this.source.state.doc.lines)).from;
      this.source.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'start' }) });
      this.source.focus();
      return true;
    }
    const view = this.richView();
    const headings: { pos: number; raw: boolean; text: string; custom?: string }[] = [];
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'heading') {
        const run = node.textBetween(0, node.content.size, '', INLINE_OBJECT);
        headings.push({ pos, raw: false, text: visibleText(run, true), custom: customHeadingId(run) });
        return false;
      }
      if (node.type.name === 'croquill_raw_block' && node.attrs.kind !== 'html') {
        for (const item of astHeadings(String(node.attrs.value ?? ''))) {
          headings.push({ pos, raw: true, text: item.text, custom: item.custom });
        }
        return false;
      }
      return !node.isTextblock;
    });
    const heading = headings[matchHeading(headings, fragment)];
    if (!heading) return false;
    this.typewriter?.cancel();
    const targetSelection = heading.raw
      ? TextSelection.near(view.state.doc.resolve(Math.min(heading.pos + 1, view.state.doc.content.size)), 1)
      : TextSelection.create(view.state.doc, heading.pos + 1);
    view.dispatch(view.state.tr.setSelection(targetSelection).scrollIntoView());
    this.focus();
    (view.nodeDOM(heading.pos) as HTMLElement)?.scrollIntoView({ block: 'start' });
    return true;
  }

  scrollToHeading(index: number): void {
    this.typewriter?.cancel();
    if (this.currentMode === 'source' && this.source) {
      const heading = this.getOutline()[index];
      if (!heading) return;
      const position = this.source.state.doc.line(Math.min(heading.line, this.source.state.doc.lines)).from;
      this.source.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'start' }) });
      this.source.focus();
    } else {
      const heading = this.getRichOutlineTargets()[index];
      heading?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }
  }

  format(action: string): void {
    if (this.isComposing()) return;
    if (this.currentMode === 'source') { this.formatSource(action); return; }
    if (!this.crepe) return;
    const view = this.richView();
    if (action === 'undo' || action === 'redo') this.typewriter?.schedule(view.dom);
    if (isFocusedHtmlSource(this.options.richRoot)) {
      if (action === 'undo') { richUndo(view.state, view.dispatch, view); this.notifyRichChange(); }
      else if (action === 'redo') { richRedo(view.state, view.dispatch, view); this.notifyRichChange(); }
      return;
    }
    const { selection, schema } = view.state;
    const command = (fn: Command) => fn(view.state, view.dispatch, view);
    if (selection instanceof NodeSelection && selection.node.type.name === 'croquill_raw_block') {
      if (action === 'undo' || action === 'redo') {
        command(action === 'undo' ? richUndo : richRedo);
        view.focus();
        this.notifyRichChange();
        return;
      }
      if (action !== 'image' && action !== 'table' && action !== 'link') return;
      moveCaretAfterRawSelection(view);
    }
    const syntax = ({ bold: 'strong', italic: 'em', strike: 'strike', code: 'code', 'inline-code': 'code', highlight: 'highlight' } as const)[action];
    if (syntax) toggleInlineSyntax(view, syntax);
    else if (nextHeadingLevel(action, 0) !== null) {
      const block = view.state.selection.$from.parent;
      const level = nextHeadingLevel(action, block.type === schema.nodes.heading ? Number(block.attrs.level) : 0)!;
      command(level ? setBlockType(schema.nodes.heading, { level }) : setBlockType(schema.nodes.paragraph));
    }
    else if (action === 'undo') command(richUndo);
    else if (action === 'redo') command(richRedo);
    else if (action === 'quote') command(wrapIn(schema.nodes.blockquote));
    else if (action === 'bullet' || action === 'unordered-list') command(wrapInList(schema.nodes.bullet_list));
    else if (action === 'ordered' || action === 'ordered-list') command(wrapInList(schema.nodes.ordered_list));
    else if (action === 'task') {
      command(wrapInList(schema.nodes.bullet_list));
      const { $from } = view.state.selection;
      for (let depth = $from.depth; depth > 0; depth--) {
        const node = $from.node(depth);
        if (node.type.name === 'list_item') {
          view.dispatch(view.state.tr.setNodeMarkup($from.before(depth), undefined, { ...node.attrs, checked: node.attrs.checked == null ? false : null }));
          break;
        }
      }
    }
    else if (action === 'indent' || action === 'outdent') this.moveListItem(view, action === 'outdent');
    else if (action === 'code-block' || action === 'codeblock') command(setBlockType(schema.nodes.code_block, { language: '' }));
    else if (action === 'table') this.crepe.editor.action((ctx) => ctx.get(commandsCtx).call(insertTableCommand.key, { row: 3, col: 3 }));
    else if (action === 'image') {
      const type = schema.nodes['image-block'];
      if (type) view.dispatch(insertBlockAfterRawSelection(view, type.create({ src: '', alt: '' })).scrollIntoView());
    }
    else if (action === 'link') insertOrEditLink(view);
    view.focus();
    this.notifyRichChange();
  }

  async destroy(): Promise<void> {
    this.typewriter?.destroy();
    this.clearHeadingCache();
    this.releaseOrigin?.(); this.releaseOrigin = undefined;
    this.destroyed = true;
    this.cancelModeScrollRestore?.();
    this.cancelModeScrollRestore = undefined;
    this.cancelRichTimer();
    this.options.richRoot.removeEventListener('keydown', this.handleKeyAfterTravel, { capture: true });
    for (const root of [this.options.richRoot, this.options.sourceRoot]) {
      root.removeEventListener('paste', this.handleImagePaste, { capture: true });
      root.removeEventListener('drop', this.handleImageDrop, { capture: true });
      root.removeEventListener('dragover', this.handleImageDragOver, { capture: true });
      root.removeEventListener('keydown', this.handleSearchShortcut, { capture: true });
    }
    this.find.destroy(); this.searchPainter.destroy();
    this.source?.destroy();
    await this.crepe?.destroy();
  }

  private richView(): RichView { return this.crepe!.editor.action((ctx) => ctx.get(editorViewCtx)); }

  private handleBlockBoundaryKey(view: RichView, event: KeyboardEvent): boolean {
    // Raw HTML owns its trailing separator. After joining, inherit the one
    // following the removed paragraph (including a missing final newline).
    return handleBlockBoundary(view, event, paragraph => {
      this.getMarkdown();
      const { $from } = view.state.selection;
      const i = $from.index(0), ranges = this.blockIndex?.ranges, draft = this.draft;
      if ($from.depth === 1 && ranges?.[i]) {
        const { from, to } = ranges[i], text = unmarkSpaces(this.standIns.expand(draft.slice(from, to)));
        // The source of an empty paragraph can be a `<br />` line. That is its spelling, not text.
        return { text: isEmptyRichParagraph(paragraph) ? '' : text, tail: draft.slice(to, ranges[i + 1]?.from).match(/^[\r\n \t]*/)![0] };
      }
      const text = paragraph.content.content.every(child => child.isText && !child.marks.length) ? paragraph.textContent :
        this.writeRichBody(view.state.doc.type.create(null, paragraph)).replace(/\n$/, '');
      return { text };
    });
  }

  /** Enter that adds an ordered list item. The other handlers still run first (inline
   * markers, a line break at the split point); the stock item split is done here so the
   * labels change in the same undo step. The new number is written at once, by the
   * list's own numbering style, and the source before Enter is kept for an exact undo. */
  private handleOrderedListEnter(view: RichView, event: KeyboardEvent, next: () => boolean): boolean {
    if (!isOrderedListEnter(view, event)) return next();
    const before = view.state.doc, text = this.getMarkdown(), { drafted } = this, index = this.blockIndex && copyIndex(this.blockIndex);
    let handled = next();
    if (!handled && splitOrderedListItem(view)) {
      event.preventDefault();
      handled = true;
    }
    if (view.state.doc !== before) {
      this.keep({ doc: before, text, drafted, index });
      this.numberListEnter = true;
      try { this.getMarkdown(); } finally { this.numberListEnter = false; }
    }
    return handled;
  }

  /** Tab / Shift+Tab in a list item's text, as the stock list keymap does them, plus the
   * markers official Typora writes (work order 16 B, C). Inside a table cell or a code
   * block the key keeps its own meaning. */
  private handleListIndentKey(view: RichView, event: KeyboardEvent): boolean {
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || view.composing) return false;
    const { $from } = view.state.selection;
    if (!$from.parent.isTextblock || $from.parent.type.spec.code || $from.depth < 2 ||
        $from.node(-1).type !== view.state.schema.nodes.list_item) return false;
    if (!this.moveListItem(view, event.shiftKey)) return false;
    event.preventDefault();
    return true;
  }

  /** Sink or lift the selected list items in one undo step. The moved items and the lists
   * they leave or join get their markers by Typora's rules; the source before the move is
   * kept for an exact undo. Shift+Tab on a top-level item leaves the list as before. */
  private moveListItem(view: RichView, lift: boolean): boolean {
    const { state } = view, itemType = state.schema.nodes.list_item;
    const command = lift ? liftListItem(itemType) : sinkListItem(itemType);
    if (!command(state)) return false;
    const text = this.getMarkdown(), before = view.state.doc, { drafted } = this, index = this.blockIndex && copyIndex(this.blockIndex);
    let tr: ProseTransaction | undefined;
    command(view.state, transaction => { tr = transaction; });
    if (!tr) return false;
    const { $from, $to } = view.state.selection, block = $from.index(0), blockPos = $from.before(1);
    const range = $from.blockRange($to, node => node.childCount > 0 && node.firstChild!.type === itemType);
    // Only the caret's top-level block is read: its own slice of the source, by the block index.
    const source = this.richSnapshot === before ? this.blockSource(block) : null;
    let plan: ListMovePlan | null = null;
    if (range && (!lift || $from.node(range.depth - 1).type === itemType) && source) {
      plan = planListMove(before, tr.doc, tr.mapping, listItemMarkers(source.text, source.at, before.child(block), blockPos), lift ? 'lift' : 'sink', block);
      applyListOrders(tr, plan);
    }
    view.dispatch(tr);
    if (view.state.doc !== before) {
      this.keep({ doc: before, text, drafted, index });
      if (plan?.markers.size) this.listMovePlan = { doc: view.state.doc, block, blockPos, plan };
      try { this.getMarkdown(); } finally { this.listMovePlan = undefined; }
    }
    return true;
  }

  /** The draft of top-level block `block`, from the start of its first line. */
  private blockSource(block: number): { text: string; at: number } | null {
    const range = this.blockIndex?.ranges[block], { draft } = this;
    if (!range || range.blocked) return null;
    const at = Math.max(draft.lastIndexOf('\n', range.from - 1), draft.lastIndexOf('\r', range.from - 1)) + 1;
    if (!/^[ \t]*$/.test(draft.slice(at, range.from))) return null;
    return { text: draft.slice(at, range.to), at };
  }

  /** Write the planned list markers into the just published source of one block. Only that
   * block is parsed and checked, and only its range in the block index moves. */
  private writeListMovePlan(doc: RichNode, { block, blockPos, plan }: { block: number; blockPos: number; plan: ListMovePlan }): void {
    const source = this.blockSource(block), node = doc.child(block);
    if (!source || !this.blockIndex) return;
    const current = listItemMarkers(source.text, source.at, node, blockPos);
    // A top-level list keeps its first marker, so it stays apart from (or joined to) its neighbours.
    const first = node.type.name === 'bullet_list' || node.type.name === 'ordered_list' ? blockPos + 1 : -1;
    const kept = first < 0 || !plan.markers.has(first) || current.get(first)?.text === plan.markers.get(first);
    const candidate = writeListMarkers(source.text, source.at, current, plan);
    if (!kept || candidate === source.text) return;
    try {
      if (!matchesRichDocument(this.parseRich(candidate), doc.copy(Fragment.from(node)))) return;
    } catch { return; }
    const delta = candidate.length - source.text.length, index = copyIndex(this.blockIndex), { ranges } = this.blockIndex, { draft } = this;
    ranges[block].to += delta;
    for (let i = block + 1; i < ranges.length; i++) { ranges[i].from += delta; ranges[i].to += delta; }
    const text = this.publish(draft.slice(0, source.at) + candidate + draft.slice(source.at + source.text.length));
    if (text === null) this.blockIndex = index;
    else this.raw = text;
  }

  /** Take over the source that a document had before. `from` is that document, or none when it is not known.
   * `document` is equal to it. */
  private returnTo(document: RichNode, { doc: from, text, drafted, index }: Partial<KeptSource> & { text: string }): void {
    this.raw = text;
    this.drafted = drafted;
    this.plainDraft = !this.markedDocument(document);
    if (from && !this.plainDraft) this.adoptDocument(document, from);
    // The block index of a known source was kept with it: no reparse of a long document.
    this.blockIndex = index ? this.restoreIndex(index, document) : this.indexPublished(this.draft, document);
  }

  /** Several steps can be undone or redone before the next publish. Then the last published document does not
   * have what came back, but an older one that was kept does. Publish the one that is closest to `document`
   * once more, so that only the other differences have to be written, and then every step of a single block
   * that is known. Returns `document` with the blocks of the last one where they are equal. */
  private startFromNearest(document: RichNode): RichNode {
    let nearest = this.compareWith(document), kept: KeptSource | undefined;
    if (nearest.cost > 1) for (const entry of this.richEnterSources) {
      const other = entry.index && entry.doc.sameMarkup(document) ? this.compareWith(document, entry) : nearest;
      if (other.cost < nearest.cost) { nearest = other; kept = entry; }
    }
    const goTo = (doc: RichNode) => { this.richSnapshot = doc; this.richInput = this.raw; };
    if (kept) { this.returnTo(kept.doc, kept); goTo(kept.doc); }
    const next = nearest.reuse();
    let left = nearest.changed?.length ?? 0;
    for (const at of nearest.changed ?? []) {
      const doc = next.copy(this.richSnapshot!.content.replaceChild(at, next.child(at)));
      if (left < 2 || !this.isOneStep(doc)) continue;
      this.raw = this.writeRich(doc);
      goTo(doc);
      left--;
      if (!this.wroteLocally) break;
    }
    return next;
  }

  /** What lies between a published document and `document`. A block with a known way from one to the other costs
   * least. */
  private compareWith(document: RichNode, from?: KeptSource) {
    const way = compareBlocks(from?.doc ?? this.richSnapshot!, document), { changed } = way;
    const known = changed && changed.length < 9 ? changed.filter(at => {
      const source = this.sourceOf(at, from);
      return source !== undefined && this.recall(document.child(at), source, at, this.localSteps) !== undefined;
    }).length : 0;
    return { ...way, cost: way.distance + 100 * Math.ceil(way.distance - known) };
  }

  /** A kept block index for the restored draft; the restored document is equal to the one it was made for. */
  private restoreIndex(index: BlockIndex, doc: RichNode): BlockIndex {
    const copy = copyIndex(index), drafted = this.draftedDocument(doc);
    if (copy.caret) for (const { lastChild } of [doc, drafted]) caretParagraph(lastChild!);
    if (this.draft === this.richOriginText) drafted.forEach((node, _offset, i) => { if (copy.ranges[i].origin !== null) this.originalRanges.set(node, copy.ranges[i].origin!); });
    return copy;
  }

  private joinIndentedParagraph(view: RichView, event: KeyboardEvent): boolean {
    if (event.key !== 'Backspace' || view.composing || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
    const { $from, empty } = view.state.selection;
    if (!empty || $from.depth !== 1 || $from.parentOffset || $from.parent.type.name !== 'paragraph') return false;
    const i = $from.index(0);
    if (!i || view.state.doc.child(i - 1).type.name !== 'paragraph' || !view.state.doc.child(i - 1).childCount) return false;
    // Once joined, the second paragraph's source indentation is ordinary text.
    // Put it in the same undo step, so the editor and the saved file agree.
    this.getMarkdown();
    const range = this.blockIndex?.ranges[i];
    if (!range) return false;
    const indent = /(?:^|[\r\n])([ \t]+)$/.exec(this.draft.slice(Math.max(0, range.from - 4), range.from))?.[1];
    if (!indent) return false;
    const boundary = $from.before(1);
    view.dispatch(view.state.tr.join(boundary).insertText(indent, boundary - 1).scrollIntoView());
    event.preventDefault();
    return true;
  }

  /** Remember the source of the last published document for an exact undo. */
  private keepSource(index = this.blockIndex && copyIndex(this.blockIndex)): void {
    if (this.richSnapshot) this.keep({ doc: this.richSnapshot, text: this.raw, drafted: this.drafted, index });
  }

  /** Keep a published document. Undone steps bring equal ones back, which must not take the place of others.
   * There are 16 of a long document and more of a short one. */
  private keep(kept: KeptSource): void {
    let size = 0;
    this.richEnterSources = [kept, ...this.richEnterSources.filter(({ doc }) => !sameDocument(doc, kept.doc))]
      .filter(({ text }, i) => (size += text.length) < 5_000_000 && i < 200 || i < 16);
  }

  /** The source of block number `at` in the draft, or in that of a document that was kept. */
  private sourceOf(at: number, kept?: KeptSource): string | undefined {
    const range = this.plainDraft ? undefined : (kept ? kept.index : this.blockIndex)?.ranges[at];
    const draft = !kept ? this.draft : kept.drafted?.raw === kept.text ? kept.drafted.draft : kept.text;
    return range && this.standIns.expand(draft.slice(range.from, range.to));
  }

  /** The block that is the only one to change on the way to `document`, with the source it has before. */
  private singleStep(document: RichNode): Pick<BlockStep, 'at' | 'before'> | undefined {
    const { first: at, oldEnd, newEnd } = changedBlocks(this.richSnapshot!, document);
    const text = oldEnd - at === 1 && newEnd - at === 1 ? this.sourceOf(at) : undefined;
    return text === undefined ? undefined : { at, before: { node: this.richSnapshot!.child(at), text } };
  }

  /** Whether an edit of one block is all that lies between the last published document and this one, and the
   * sources on both sides are known. */
  private isOneStep(document: RichNode): boolean {
    const near = compareBlocks(this.richSnapshot!, document).reuse(), step = this.singleStep(near);
    return !!step && this.recall(near.child(step.at), step.before.text, step.at, this.localSteps) !== undefined;
  }

  private get localSteps(): BlockStep[] { return this.blockSteps.filter(({ isLocal }) => isLocal); }

  /** Remember what such a step made of the block. */
  private rememberStep({ at, before }: Pick<BlockStep, 'at' | 'before'>, document: RichNode): void {
    const text = this.sourceOf(at);
    if (text === undefined || text === before.text || text.length + before.text.length > 1_000_000) return;
    // As a part of the draft a text would keep all of that in memory. That before the edit is mostly there since the last one.
    const copy = (text: string) => JSON.parse(JSON.stringify(text)) as string, last = this.blockSteps[0]?.after.text;
    const step = { at, before: { ...before, text: last === before.text ? last : copy(before.text) }, after: { node: document.child(at), text: copy(text) }, isLocal: this.wroteLocally };
    let size = text.length;
    this.blockSteps = [step, ...this.blockSteps].filter(({ before }, i) => (size += before.text.length) < 1_000_000 && i < 500);
  }

  /** The source that block number `at` had when it was like `block` before. The document does not tell how a
   * line break is spelled, that a line has no backslash in front of it, or that code is indented. Another block
   * can read the same and be spelled differently, so this goes from the source `present`, which the block has
   * now, back or forward again step by step. */
  private recall(block: RichNode, present: string, at: number, all = this.blockSteps): string | undefined {
    if (isEmptyRichParagraph(block) || !all.some(({ before, after }) => sameDocument(before.node, block) || sameDocument(after.node, block))) return undefined;
    const search = (steps: BlockStep[]) => {
      const seen = new Set([present]);
      for (const source of seen) for (const { before, after } of steps) for (const [from, to] of [[after, before], [before, after]]) {
        if (from.text !== source) continue;
        if (sameDocument(to.node, block)) return to.text;
        seen.add(to.text);
      }
      return undefined;
    };
    // Two blocks can have the same source at present. The steps of the one in this place come first. That of an
    // empty paragraph is nothing but the lines between its neighbours, so it is only known by its place.
    return search(all.filter(step => step.at === at)) ?? (present ? search(all) : undefined);
  }

  private setOriginText(text: string): void {
    this.releaseOrigin?.();
    this.releaseOrigin = retainMarkdown(splitFrontmatter(text).body);
    this.richOriginText = text;
    this.plainFile = this.plainDraft = RESERVED.test(text);
    this.finalLineEnding = text ? /[\r\n][ \t]*$/.test(text) : undefined;
    this.originalRanges = new WeakMap();
  }

  private indexPublished(draft: string, doc: RichNode, places?: BlockPlaces) {
    const drafted = this.draftedDocument(doc), index = indexMarkdown(draft, drafted) ?? (places ? indexBlocks(draft, drafted, places) : null);
    if (!index) return null;
    if (index.caret) caretParagraph(doc.lastChild!);
    const original = draft === this.richOriginText;
    drafted.forEach((node, _offset, i) => {
      const range = index.ranges[i];
      if (original) this.originalRanges.set(node, range.origin!);
      else range.origin = this.originalRanges.get(node) ?? null;
    });
    return index;
  }

  private get draft(): string { return !this.plainDraft && this.drafted?.raw === this.raw ? this.drafted.draft : this.raw; }

  /** The document with marks for the draft, or null when it contains the characters used for them. */
  private markedDocument(doc: RichNode): RichNode | null { return this.plainFile ? null : markEdgeSpaces(doc, this.richOriginDocument); }

  /** The document as the draft has it. */
  private draftedDocument(doc: RichNode): RichNode {
    const marked = this.plainDraft ? null : this.markedDocument(doc);
    return marked ? this.standIns.apply(marked) : doc;
  }

  /** An undone step brought `document` back. What is known of the blocks of the equal document `from`
   * holds for its blocks, too. */
  private adoptDocument(document: RichNode, from: RichNode): void {
    adoptMarks(document, from, (block, same) => {
      this.standIns.adopt(block, same);
      const origin = this.originalRanges.get(same);
      if (origin !== undefined) this.originalRanges.set(block, origin);
    });
  }

  /** The text for the file from a draft, or null when a placeholder or a mark is left in it. The block
   * index belongs to that draft. */
  private publish(draft: string): string | null {
    const text = this.plainDraft ? draft : publishDraft(draft, this.standIns, this.settledLeads, () => this.blockIndex?.ranges ?? blockRanges(draft));
    if (text === null || text.includes(EMPTY_PARAGRAPH_MARK)) return null;
    this.drafted = text === draft ? undefined : { raw: text, draft };
    this.standIns.prune([draft, ...[...this.richEnterSources, ...this.richExactDrafts.values()].map(entry => entry.drafted?.draft ?? '')]);
    return text;
  }

  /** Milkdown's parser keeps the nodes it has open when it fails, e.g. at a reference link, and puts the
   * next document inside of them. Further runs close them one by one. */
  private parseRich(text: string): RichNode {
    return this.crepe!.editor.action(ctx => {
      const parse = ctx.get(parserCtx);
      try { return parse(text); } catch (error) {
        for (let depth = 0; depth < 100; depth++) try { parse(''); break; } catch { /* Not the last one. */ }
        throw error;
      }
    });
  }

  /** Whether a block comes back from its own fresh Markdown, with a paragraph after it. */
  private readsBack(block: RichNode): boolean {
    let result = this.readBack.get(block);
    if (result === undefined) {
      const { schema } = block.type, doc = schema.topNodeType.create(null, [block, schema.nodes.paragraph.create(null, schema.text('.'))]);
      try { result = matchesRichDocument(this.parseRich(this.writeRichBody(doc)), doc); } catch { result = false; }
      this.readBack.set(block, result);
    }
    return result;
  }

  /** The Markdown of the editor document. A mistake in the code that keeps its old spelling must not keep
   * the text out of the file: the document is written anew then. */
  private writeRich(doc: RichNode): string {
    this.toWrite = doc;
    this.wroteLocally = false;
    try { return this.serializeRich(); } catch (error) {
      console.error(error);
      this.plainDraft = true;
      this.drafted = undefined;
      this.blockIndex = null;
      const { prefix } = splitFrontmatter(this.raw);
      return settleWritten(this.serializeRichDocument(doc, prefix, prefix, this.writeWholeBody(doc, doc, prefix)), this.richDefaultNewline, () => true);
    } finally { this.toWrite = undefined; }
  }

  private serializeRich(withoutDraft = false): string {
    const doc = this.toWrite ?? this.richView().state.doc;
    // Characters used as marks in one of the two documents turn the draft off for both.
    const [marked, last] = [doc, this.richSnapshot].map(either => either && this.markedDocument(either));
    this.plainDraft = withoutDraft || !marked || last === null;
    const [after, before] = this.plainDraft ? [doc, this.richSnapshot] : [marked!, last!];
    // The sources of earlier blocks are parts of a draft.
    const recall = (block: RichNode, present?: string) => {
      const at = this.plainDraft || !before ? -1 : after.content.content.indexOf(block);
      if (at < 0) return undefined;
      if (present !== undefined) return this.recall(doc.child(at), this.standIns.expand(present), at);
      // One of several blocks that the edit made of one.
      const { first, oldEnd } = changedBlocks(before!, after), source = oldEnd - first === 1 ? this.sourceOf(first) : undefined;
      return source === undefined ? undefined : this.recall(doc.child(at), source, first);
    };
    const options: PreserveOptions = {
      numberInsertedListItems: this.numberListEnter, lineEnding: this.richDefaultNewline, finalLineEnding: this.finalLineEnding, file: this.raw, recall,
    };
    if (withoutDraft) this.blockIndex = null; // It belongs to the draft already that did not work out.
    const writer: BlockWriter = {
      parse: text => this.parseRich(text),
      readsBack: block => this.readsBack(block),
      whole: (text, block) => {
        const written = this.writeRichBody(doc.copy(Fragment.from(block)));
        return haveSameLetters(text, written) ? text : this.settled(written);
      },
      standIns: this.standIns,
      serialize: (before, after, old, origin, extensions) => {
        const block = after.firstChild, known = before.childCount === 1 && after.childCount === 1 ? recall(block!, old) : undefined;
        if (known !== undefined) return known;
        // For a single unadorned paragraph there are no container bytes to restore.
        // localMarkdown still reparses it and checks both boundaries before publishing.
        if (before.childCount === 1 && after.childCount === 1 && before.firstChild?.type.name === 'paragraph' &&
            block?.type.name === 'paragraph' && block.childCount === 1 && block.firstChild?.isText &&
            before.firstChild.textContent === old && /^[\p{L}\p{N} \uFDD0-\uFDD4，。！？、]+$/u.test(block.textContent)) return block.textContent;
        const written = this.serializeRichDocument(after, old, origin, this.writeRichBody(after));
        return preserveUntouchedSource(old, preserveInlineEdit(old, before, after, written, extensions), before, after, () => true, options) ??
          settleWritten(written, this.richDefaultNewline, () => true);
      },
    };
    if (before && this.blockIndex && !this.plainDraft && !this.forceFullSerialization) {
      // The way back from a change of a single block is known (`singleStep`).
      const { first, oldEnd } = changedBlocks(before, after), isOne = oldEnd - first === 1 && !isEmptyRichParagraph(before.child(first));
      const index = oldEnd > first && !isOne ? copyIndex(this.blockIndex) : null;
      const local = localMarkdown(this.blockIndex, this.draft, before, after, writer, options);
      if (local !== null) {
        if (index) this.keepSource(index);
        const published = this.publish(local);
        this.wroteLocally = published !== null;
        return published ?? this.serializeRich(true);
      }
    }
    if (!this.forceFullSerialization) this.keepSource();
    // Without any text the file is empty.
    const { text, places }: { text: string; places?: BlockPlaces } = lastContentIndex(doc) < 0 ? { text: splitFrontmatter(this.raw).prefix } :
      this.serializeWhole(before, after, writer, options);
    this.blockIndex = this.indexPublished(text, doc, places);
    const published = this.publish(text);
    if (published !== null) return published;
    if (!withoutDraft) return this.serializeRich(true);
    this.blockIndex = null; // It is for the text with the marks.
    return settleWritten(text, this.richDefaultNewline, () => true);
  }

  /** The draft of the whole document, for edits that cannot be checked in their own place. `places`: where
   * the blocks are, when a parser would not divide it into those of the editor. */
  private serializeWhole(before: RichNode | undefined, after: RichNode, writer: BlockWriter, options: PreserveOptions): { text: string; places?: BlockPlaces } {
    const { draft, standIns } = this, hide = (doc: RichNode) => this.plainDraft ? doc : standIns.apply(doc), eol = this.richDefaultNewline;
    // What the edit starts from. A broken block that was edited has its own source there. Such a source
    // can take in the blocks below it for the parser, so there is a second try with the stand-in.
    const bases = before && !this.plainDraft ? [standIns.reveal(draft, before, after)] : [];
    if (bases[0]?.draft !== draft) bases.push({ draft, doc: hide(before ?? after) });
    // The block in the place of a broken one is most likely still broken.
    if (bases.length > 1) this.addStandIns(before, after, writer);
    // Without a draft the source itself is what the blocks are in.
    const index = this.plainDraft ? before && indexMarkdown(draft, before, true) : this.blockIndex;
    if (before && index) this.hideProtectedLists({ before, draft, index }, after, writer);
    const read = new Map<string, RichNode | null>();
    let target = hide(after);
    const accepts = (candidate: string) => {
      if (!read.has(candidate)) {
        let parsed: RichNode | null = null;
        try { parsed = writer.parse(splitFrontmatter(candidate).body); } catch { /* Not a document. */ }
        read.set(candidate, parsed);
      }
      const parsed = read.get(candidate);
      return !!parsed && matchesRichDocument(parsed, target);
    };
    let written = '';
    const write = () => {
      written = this.writeWholeBody(target, this.richSnapshot ? this.draftedDocument(this.richSnapshot) : target, draft);
      return bases.map(base => this.serializeRichDocument(target, this.richInput === undefined || this.richInput === this.raw ? base.draft : this.richInput,
        this.richOriginText, written));
    };
    let serialized = write();
    // A brand-new untitled document has no opening bytes and uses the writer's default ending.
    const keeps = before && !!(this.raw || this.richOriginText || !this.options.isUntitled?.());
    const attempt = () => {
      if (!keeps) return settleEmptyParagraphs(serialized[0], serialized[0], eol, accepts);
      for (const [i, { draft, doc }] of bases.entries()) {
        const inline = preserveInlineEdit(draft, doc, target, serialized[i]);
        const result = inline !== serialized[i] && accepts(inline) ? inline : preserveUntouchedSource(draft, serialized[i], doc, target, accepts, options);
        if (result !== null) return result;
      }
      return null;
    };
    const texts = new Map<RichNode, string>();
    /** Block by block. Every changed block has to read back on its own, or it is written anew. */
    const byBlocks = (reach: Reach, accept: (markdown: string) => boolean) => {
      if (!keeps || !index) return null;
      const { text, find } = writeBlocks({ draft, index, before, after, reach, lineEnding: eol, finalLineEnding: options.finalLineEnding,
        count: withoutCaretParagraph(target, hide(before), draft).childCount, expand: text => standIns.expand(text), write: (i, isAnew) => {
          const block = after.child(i), known = standIns.textOf(block) ?? texts.get(block);
          if (known !== undefined) return known;
          // A list right below code can have a tag in its empty first item there.
          const doc = target.child(i) === block ? after : target;
          const kept = isAnew ? null : this.writeBlock(doc, i, writer, { before, draft, index });
          const text = kept !== null && this.reads(kept, doc.child(i)) ? kept : this.writeBlock(doc, i, writer);
          texts.set(block, text);
          return text;
        } });
      const settled = settleEmptyParagraphs(text, text, eol, accept);
      return settled === null ? null : { text: settled, places: find(settled) };
    };
    let result = attempt();
    for (const adapt of [() => this.addStandIns(before, after, writer), () => !this.plainDraft && standIns.tagItemsBelowCode(after, before)]) {
      if (result !== null || !adapt()) continue;
      target = hide(after);
      serialized = write();
      result = attempt();
    }
    for (const reach of [[0, 0], [0, 1], [1, 0], [1, 1], [2, 2]] as const) result ??= byBlocks(reach, accepts)?.text ?? null;
    return result !== null ? { text: result } : this.serializeAnew(serialized.at(-1)!, written, accepts, () => byBlocks([0, 0], () => true));
  }

  /** The last resort: a freshly written document, if that at least reads back as the editor shows it. If not
   * even that does, the untouched blocks keep their source. `written` is what the stock writer makes of the
   * document. A text that has not all of its letters, or more of them, is never used. */
  private serializeAnew(serialized: string, written: string, accepts: (markdown: string) => boolean,
    byBlocks: () => { text: string; places: BlockPlaces } | null): { text: string; places?: BlockPlaces } {
    const eol = this.richDefaultNewline;
    const [anew, plain] = [serialized, this.behindMetadata(splitFrontmatter(serialized).prefix, written)].map(text => withLineEnding(text, eol, this.raw));
    const checked = settleEmptyParagraphs(anew, anew, eol, accepts);
    if (checked !== null) return { text: checked };
    const blocks = byBlocks(), isWhole = (text: string) => haveSameLetters(this.standIns.expand(text), this.standIns.expand(plain));
    return blocks && isWhole(blocks.text) ? blocks : { text: settleWritten(isWhole(anew) ? anew : plain, eol, () => true) };
  }

  /** Freshly written Markdown of a block, as it goes into the draft. */
  private settled(written: string): string {
    const eol = this.richDefaultNewline;
    return withLineEnding(settleWritten(written, eol, () => true), eol, this.raw).replace(/[ \t\r\n]+$/, '');
  }

  /** The Markdown of block `i`. What an edit left as it was in it keeps the spelling it has in `from`. */
  private writeBlock(after: RichNode, i: number, writer: BlockWriter, from?: { before?: RichNode; draft: string; index?: BlockIndex | null }): string {
    const block = after.child(i), at = from?.before && from.index && block.type.name !== 'croquill_raw_block' ? oldBlock(from.before, after, i) : undefined;
    if (at === undefined) return this.settled(this.writeRichBody(fragment(after, i, i + 1)));
    const { from: start, to, origin } = from!.index!.ranges[at];
    return writer.whole(writer.serialize(fragment(from!.before!, at, at + 1), fragment(after, i, i + 1), this.standIns.expand(from!.draft.slice(start, to)), origin ?? '', true)
      .replace(/[ \t\r\n]+$/, ''), block);
  }

  /** Whether this Markdown reads back as the block, with a paragraph after it. */
  private reads(text: string, block: RichNode): boolean {
    const { schema } = block.type, doc = schema.topNodeType.create(null, [block, schema.nodes.paragraph.create(null, schema.text('.'))]);
    try { return matchesRichDocument(this.parseRich(text + '\n\n.\n'), doc); } catch { return false; }
  }

  /** Give the new blocks that cannot be read back a stand-in. Whether there are any. */
  private addStandIns(before: RichNode | undefined, after: RichNode, writer: BlockWriter): boolean {
    if (this.plainDraft) return false;
    const known = new Set(before?.content.content), { draft, blockIndex: index } = this;
    let added = false;
    after.forEach((block, _offset, i) => {
      if (known.has(block) || this.standIns.has(block) || writer.readsBack(block)) return;
      this.standIns.add(block, this.writeBlock(after, i, writer, { before, draft, index }));
      added = true;
    });
    return added;
  }

  /** Give a new protected list a stand-in when an untouched list right next to it has the same marker. Both
   * have to keep it, so they are one list in the file. All other blocks can still be checked. */
  private hideProtectedLists({ before, draft, index }: { before: RichNode; draft: string; index: BlockIndex }, after: RichNode, writer: BlockWriter): void {
    if (this.plainDraft) return;
    const known = new Map(before.content.content.map((block, i) => [block, index.ranges[i]]));
    const markerOf = (block: RichNode | null) => {
      if (!block || !/^(?:bullet_list|ordered_list|croquill_raw_block)$/.test(block.type.name)) return null;
      const range = known.get(block);
      return range ? markerCharacter(this.standIns.expand(draft.slice(range.from, range.to))) : block.type.name === 'croquill_raw_block' ? markerCharacter(String(block.attrs.value)) : null;
    };
    after.forEach((block, _offset, i) => {
      if (known.has(block) || block.type.name !== 'croquill_raw_block' || this.standIns.has(block)) return;
      const marker = markerOf(block);
      if (marker && [i - 1, i + 1].some(at => at >= 0 && markerOf(after.maybeChild(at)) === marker)) this.standIns.add(block, this.writeBlock(after, i, writer));
    });
  }

  /** Empty paragraphs are written as marks (src/empty-paragraphs.ts), which parse as such but never reach a file. */
  private writeRichBody(document: RichNode): string {
    return withEmptyParagraphMarks(() => this.inlineRaw!.serialize(() => this.crepe!.editor.action(ctx => ctx.get(serializerCtx)(document))));
  }

  /** The plain text of a copy with spaces at the edges of its lines: Markdown by the same rules as the
   * file. Empty for any other copy. Those are left to the clipboard plugin, and so is a text on its own. */
  private writeCopiedText({ content }: Slice): string {
    const isText = ({ childCount, firstChild }: Fragment): boolean => childCount === 1 && (firstChild!.isText || isText(firstChild!.content));
    const doc = content.childCount && !isText(content) ? this.richView().state.doc.type.createAndFill(null, content) : null;
    const marked = doc && markEdgeSpaces(doc, undefined);
    if (!marked || marked === doc) return '';
    const draft = this.crepe!.editor.action(ctx => ctx.get(serializerCtx)(marked));
    return publishDraft(draft, this.standIns, new Map(this.settledLeads), () => blockRanges(draft)) ?? '';
  }

  /** Markdown that is rendered as HTML for the clipboard. */
  private writeCopiedBody(document: RichNode): string {
    return RESERVED.test(document.textContent) ? this.writeRichBody(document) : writeSpaces(this.writeRichBody(referenceLeads(document)));
  }

  /** The whole editor document, without what the editor adds to the file's own blocks. `before` was published as `source`. */
  private writeWholeBody(document: RichNode, before: RichNode, source: string): string {
    return lastContentIndex(document) < 0 ? '' : this.writeRichBody(withoutCaretParagraph(document, before, source));
  }

  private serializeRichDocument(document: RichNode, input: string, origin: string,
    written = this.writeWholeBody(document, this.richSnapshot ? this.draftedDocument(this.richSnapshot) : document, this.draft)): string {
    // The previous save also covers removal of the last newly inserted <br>.
    const { body: previousBody, prefix } = splitFrontmatter(input);
    const serialized = preserveRenderedSource(previousBody, preserveTableSource(previousBody, written), true);
    const originBody = splitFrontmatter(origin).body;
    const body = preserveRenderedSource(originBody, preserveEmptyListSource(originBody, preserveTableSource(originBody, serialized)), true);
    return this.behindMetadata(prefix, body);
  }

  private behindMetadata(prefix: string, body: string): string {
    return prefix + (prefix && prefix !== '\uFEFF' && !/[\r\n]$/.test(prefix) && body ? '\n\n' : '') + body;
  }

  private replaceSearchMatches(matches: SearchMatch[], replacement: string): SearchReplaceResult {
    if (this.isComposing()) return { ok: false, message: '请先完成输入法组词。' };
    const before = this.getMarkdown(), changes = matches.map(match => ({ ...match, insert: replacement }));
    let next: string;
    try { next = applySourceChanges(before, changes); } catch (error) { return { ok: false, message: String(error) }; }
    if (next === before) return { ok: true };
    const problem = replacementProblem(before, next, changes); if (problem) return { ok: false, message: problem };
    const version = `replace-${++this.replacementVersion}`;
    if (this.currentMode === 'source' && this.source) {
      const state = this.source.state;
      if (!this.sourceExactSources.size) this.sourceExactSources.set(JSON.stringify(['', this.sourceOriginDocument]), this.sourceOriginText);
      this.sourceExactSources.set(JSON.stringify([state.field(sourceVersion), state.doc.toString()]), before);
      this.sourceExactSources.set(JSON.stringify([version, normalizedSource(next)]), next);
      this.source.dispatch({
        changes: changes.map(change => ({ from: normalizedOffset(before, change.from), to: normalizedOffset(before, change.to), insert: normalizedSource(change.insert) })),
        effects: setSourceVersion.of(version), annotations: [isolateHistory.of('full'), Transaction.userEvent.of('input.replace')],
      });
      return { ok: true };
    }
    if (!this.crepe) return { ok: false, message: '编辑器尚未就绪。' };
    const reason = detectUnsafeMarkdown(next); if (reason) return { ok: false, message: `${reason}。请在源码模式进行这次替换。` };
    const parts = splitFrontmatter(next);
    let parsed: RichNode;
    try {
      parsed = this.parseRich(parts.body);
      if (!hasEquivalentMarkdownStructure(next, this.serializeRichDocument(parsed, next, next, this.writeWholeBody(parsed, parsed, next)))) return { ok: false, message: '替换后的结构无法可靠显示，未执行。请在源码模式进行这次替换。' };
    } catch { return { ok: false, message: '替换后的结构无法可靠显示，未执行。' }; }
    const view = this.richView(), old = view.state.doc, oldVersion = String(old.attrs.croquillSourceVersion || '');
    if (!this.richExactSources.size && this.richOriginDocument) this.richExactSources.set(JSON.stringify(this.richOriginDocument.toJSON()), this.richOriginText);
    this.richExactSources.set(JSON.stringify(old.toJSON()), before);
    this.richExactDrafts.set(JSON.stringify(old.toJSON()), { doc: old, drafted: this.drafted });
    this.richContexts.set(oldVersion, { base: before, origin: this.richOriginDocument, originText: this.richOriginText, notice: this.richNotice });
    const suppressed = this.suppress; this.suppress = true; this.cancelRichTimer();
    try {
      view.dispatch(closeHistory(view.state.tr.replaceWith(0, old.content.size, parsed.content).setDocAttribute('croquillSourceVersion', version)));
      if (view.state.doc.attrs.croquillSourceVersion !== version) return { ok: false, message: '替换会破坏编辑结构，未执行。请检查替换内容。' };
      view.dispatch(closeHistory(view.state.tr));
      const document = view.state.doc;
      this.drafted = undefined;
      this.raw = next; this.richInput = next; this.richSnapshot = document; this.richOriginDocument = document; this.setOriginText(next); this.blockIndex = this.indexPublished(next, document); this.richContextVersion = version;
      this.richDefaultNewline = /\r\n|\r|\n/.exec(next)?.[0] || '\n';
      this.richNotice = [parts.frontmatter ? '本文含元数据，可在源码模式中编辑' : '', preservedMarkdownBlocks(parts.body).length ? '部分语法以原文块保留，可在源码模式中编辑这些块' : ''].filter(Boolean).join('；') || null;
      this.richExactSources.set(JSON.stringify(document.toJSON()), next);
      this.richContexts.set(version, { base: next, origin: document, originText: next, notice: this.richNotice });
    } finally { this.suppress = suppressed; }
    this.options.onEdit?.();
    this.publishChange(next); return { ok: true };
  }

  private async ensureRich(rawOffset?: number): Promise<boolean> {
    if (this.crepe && this.richInput === this.raw) {
      // Leaving and re-entering rich mode must not forget a failed round trip.
      if (this.unreliableRich === this.raw) this.safetyReason = UNRELIABLE_ROUND_TRIP;
      return false;
    }
    this.unreliableRich = undefined;
    this.drafted = undefined; // The new document has only what the file has, also when the same text comes back.
    this.standIns = new StandIns(text => this.parseRich(text));
    const oldSuppress = this.suppress;
    this.suppress = true;
    try {
      if (this.crepe) await this.crepe.destroy();
      this.options.richRoot.replaceChildren();
      this.richExactSources.clear(); this.richExactDrafts.clear(); this.richContexts.clear(); this.richContextVersion = ''; this.richEnterSources = []; this.blockSteps = []; this.hasTravelled = false;
      const parts = splitFrontmatter(this.raw);
      this.richDefaultNewline = /\r\n|\r|\n/.exec(this.raw)?.[0] || '\n';
      this.setOriginText(this.raw);
      const blocks = preservedMarkdownBlocks(parts.body);
      this.richNotice = [parts.frontmatter ? '本文含元数据，可在源码模式中编辑' : '', blocks.length ? '部分语法以原文块保留，可在源码模式中编辑这些块' : ''].filter(Boolean).join('；') || null;
      const crepe = new Crepe({
        root: this.options.richRoot,
        defaultValue: parts.body,
        features: {
          [Crepe.Feature.BlockEdit]: false,
          [Crepe.Feature.Toolbar]: false,
          [Crepe.Feature.TopBar]: false,
          [Crepe.Feature.AI]: false,
          [Crepe.Feature.LinkTooltip]: false,
          [Crepe.Feature.Latex]: true,
        },
        featureConfigs: {
          [Crepe.Feature.Cursor]: { virtual: false },
          [Crepe.Feature.Placeholder]: { text: '从这里开始写作…', mode: 'doc' },
          [Crepe.Feature.ImageBlock]: {
            inlineUploadButton: '选择图片', inlineConfirmButton: '确定',
            inlineUploadPlaceholderText: '输入图片地址或相对路径',
            blockUploadButton: '选择图片', blockConfirmButton: '确定',
            blockCaptionPlaceholderText: '图片说明', blockUploadPlaceholderText: '输入图片地址或相对路径',
            proxyDomURL: async (url: string) => this.options.resolveImage(url),
            onUpload: async (file: File) => (await this.options.uploadImage?.(file)) || '',
          },
          [Crepe.Feature.CodeMirror]: {
            extensions: [Prec.highest(EditorView.domEventHandlers({
              keydown: (event, cm) => {
                if (event.isComposing || cm.composing) return false;
                if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'z') {
                  const view = this.richView();
                  (event.shiftKey ? richRedo : richUndo)(view.state, view.dispatch);
                  if (view.state.selection.$from.parent.type.name !== 'code_block') view.focus();
                  event.preventDefault(); return true;
                }
                if (event.key !== 'Backspace' || !cm.state.selection.main.empty || cm.state.selection.main.head !== 0) return false;
                const view = this.richView();
                const block = cm.dom.closest('.milkdown-code-block');
                if (!block || view.state.selection.$from.parent.attrs.language !== 'LaTeX') return false;
                event.preventDefault(); return true;
              },
            }))],
            theme: [syntaxHighlighting(classHighlighter), syntaxHighlighting(tagHighlighter([
              { tag: tags.bracket, class: 'tok-bracket' },
              { tag: tags.tagName, class: 'tok-tagName' },
              { tag: tags.attributeName, class: 'tok-attributeName' },
              { tag: [tags.standard(tags.variableName), tags.standard(tags.typeName)], class: 'tok-builtin' },
            ]))],
            searchPlaceholder: '搜索语言', noResultText: '未找到语言',
            copyText: '复制', previewLabel: '预览',
            previewLoading: '正在渲染…', previewOnlyByDefault: true,
            previewToggleText: (previewOnly) => previewOnly ? '编辑' : '收起源码',
          },
          [Crepe.Feature.Latex]: { inlineEditConfirm: '确定' },
        },
      });
      this.crepe = crepe;
      this.inlineRaw = createInlineRawMarkdown();
      crepe.editor.use(rawMarkdownBlock).use(htmlBlockPlugin({
        resolveImage: this.options.resolveImage,
        defaultLineEnding: () => this.richDefaultNewline,
        onOpenLink: this.options.onOpenLink,
      })).use(this.inlineRaw.node).use(this.inlineRaw.commentNode).use(alertBlock).use(highlightMark).use($prose(() => inlineSourcePlugin(this.options.resolveImage))).use($prose(() => modeNodeSelectionGuardPlugin())).use(tocBlock).use(tocFootnotePlugin).use(footnoteInputRule);
      crepe.editor.config(ctx => {
        ctx.update(headingKeymap.key, keys => ({ ...keys, DowngradeHeading: { shortcuts: [] } }));
        ctx.update(trailingConfig.key, config => ({ ...config, getNode: state => caretParagraph(config.getNode(state)) }));
        ctx.update(editorViewOptionsCtx, options => ({ ...options, clipboardTextSerializer: slice => this.writeCopiedText(slice) }));
        configureHtmlBreaks(ctx);
        configureEmptyListItems(ctx);
        configureInlineSource(ctx);
        configureAlerts(ctx);
        configureTocFootnotes(ctx);
        configureTables(ctx);
        configureImageText(ctx);
        ctx.update(remarkPluginsCtx, plugins => [
          ...richMarkdownTransforms.map(plugin => ({ plugin, options: {} })), ...plugins, { plugin: sharedRichParser, options: {} },
        ]);
      });
      // Crepe's block-only drop indicator also handles text selections, snapping
      // them to block boundaries. Keep ProseMirror's native inline/block drops.
      await crepe.editor.remove(dropIndicatorPlugin);
      crepe.editor.use($prose(deferredLayout));
      await crepe.editor.remove(syncListOrderPlugin);
      crepe.editor.use($prose(listLabelPlugin));
      await crepe.editor.remove(wrapInHeadingInputRule);
      crepe.editor.use($inputRule(() => new InputRule(/^(#{1,6})\s$/, (state, match, from, to) => {
        const pos = state.doc.resolve(from), heading = state.schema.nodes.heading;
        if (pos.parent.type.name !== 'paragraph' || !pos.node(-1).canReplaceWith(pos.index(-1), pos.indexAfter(-1), heading)) return null;
        return state.tr.delete(from, to).setBlockType(from, from, heading, { level: match[1].length });
      })));
      // Inline formatting is source text here (src/inline-source.ts). The stock rules and
      // shortcuts would turn it back into marks.
      await crepe.editor.remove([strongInputRule, emphasisStarInputRule, emphasisUnderscoreInputRule, inlineCodeInputRule, strikethroughInputRule, strongKeymap, emphasisKeymap, inlineCodeKeymap, strikethroughKeymap].flat());
      // A source-only replacement (e.g. YAML or Markdown spelling) can leave
      // the rendered content identical. Keep its revision in native history.
      await crepe.editor.remove(docSchema);
      crepe.editor.use(ctx => {
        const run = docSchema(ctx);
        return async () => {
          const ready = run(); // $node registers its spec synchronously.
          ctx.update(nodesCtx, nodes => nodes.map(([name, spec]) => [name, name === 'code_block' ? sourceCodeSchema(spec) : name === 'doc' ? wholeDocSchema(spec) : spec]));
          const cleanup = await ready;
          return async () => { await cleanup?.(); };
        };
      });
      // Root capture handlers own binary paste/drop, including cancellation. Disable
      // Crepe's fallback uploader so it cannot leave an upload placeholder behind.
      crepe.editor.config((ctx) => ctx.update(uploadConfig.key, (options) => ({ ...options, uploader: async () => [] })));
      crepe.editor.config((ctx) => ctx.update(remarkStringifyOptionsCtx, (options) => ({
        ...options, bullet: '-' as const,
        join: [...(options.join || []), (left) => {
          if (left.type === 'html' && left.data && 'croquillRaw' in left.data && left.data.croquillRaw) {
            const tail = /[ \t\r\n]*$/.exec(left.value)![0];
            const newlines = (tail.match(/\r\n|\n|\r/g) || []).length;
            return Math.max(-1, 1 - newlines);
          }
        }],
      })));
      // Crepe encodes image-block resize ratios in Markdown alt text by default.
      // Ordinary .md files need their real alternative text retained instead.
      crepe.editor.config((ctx) => ctx.update(imageBlockSchema.key, (previous) => (innerCtx) => {
        const schema = previous(innerCtx);
        return {
          ...schema,
          attrs: { ...schema.attrs, alt: { default: '', validate: 'string' } },
          parseDOM: schema.parseDOM!.map(rule => ({ ...rule, getAttrs: (dom: HTMLElement) =>
            ({ ...(rule.getAttrs as (dom: HTMLElement) => object)(dom), alt: dom.getAttribute('alt') ?? '' }) }) as typeof rule),
          parseMarkdown: {
            ...schema.parseMarkdown,
            runner: (state, node, type) => {
              state.addNode(type, { src: String(node.url || ''), caption: String(node.title || ''), alt: String(node.alt || ''), ratio: 1 });
            },
          },
          toMarkdown: {
            ...schema.toMarkdown,
            runner: (state, node) => {
              state.openNode('paragraph');
              state.addNode('image', undefined, undefined, { title: node.attrs.caption || null, url: node.attrs.src, alt: node.attrs.alt });
              state.closeNode();
            },
          },
        };
      }));
      crepe.editor.use($prose(() => new Plugin({
        filterTransaction: transaction => {
          // The document does not have the edit yet. A change that is not in the history comes from a plugin.
          if (this.hasTravelled && !this.suppress && transaction.docChanged && transaction.before === this.richView().state.doc &&
              !isHistoryTransaction(transaction) && transaction.getMeta('addToHistory') !== false) this.settleTravel();
          if (!transaction.docChanged || !hasUnsafeInlineTableContent(transaction.doc)) return true;
          this.options.onWarning?.('多行或含未转义竖线的原文片段不能放入表格，请在表格外粘贴。');
          return false;
        },
        appendTransaction: transactions => {
          this.hasTravelled ||= transactions.some(isHistoryTransaction);
          return null;
        },
        props: {
          handleDOMEvents: {
            keydown: (view, event) => this.handleOrderedListEnter(view, event, () => this.handleListIndentKey(view, event) || this.handleBlockBoundaryKey(view, event) || handleHtmlBlockKey(view, event) || handleTocFootnoteKey(view, event) || handleInlineRawKey(view, event) || handleShiftEnterSplit(view, event) || handleHtmlBreakKey(view, event) || handleListHeadingEnter(view, event) || deleteHeadingAttribute(view, event) || handleHeadingStart(view, event) || this.joinIndentedParagraph(view, event) || handleSplitLineBreakEnter(view, event) || handleSourceEnter(view, event) || handleSourceArrow(view, event)),
            copy: (view, event) => handleRichCopyCut(view, event, doc => this.writeCopiedBody(doc), this.raw),
            cut: (view, event) => handleRichCopyCut(view, event, doc => this.writeCopiedBody(doc), this.raw),
            paste: (view, event) => {
              if (view.composing || !view.editable || !event.clipboardData) return false;
              if (event.target instanceof Element && event.target.closest('textarea, input, .cm-editor, .croquill-html-source')) return false;
              if (view.state.selection.$from.parent.type.spec.code) return false;
              const input = (view as unknown as { input?: { shiftKey?: boolean; lastKeyCode?: number } }).input;
              const isPlain = input?.shiftKey && input.lastKeyCode !== 45;
              const internal = isPlain ? '' : event.clipboardData.getData(CROQUILL_CLIPBOARD_MIME);
              if (!internal) return pasteLine(view, event, text => this.parseRich(text));
              if (view.pasteHTML(internal)) {
                event.preventDefault();
                return true;
              }
              return false;
            },
            mousedown: (view, event) => {
              if (view.composing || event.button !== 0 || !isOpenLinkClick(event)) return false;
              if (!linkAtCoords(view, event.clientX, event.clientY, event.target)) return false;
              event.preventDefault();
              return true;
            },
            click: (view, event) => {
              if (view.composing || event.button !== 0) return false;
              if (isOpenLinkClick(event)) {
                const hit = linkAtCoords(view, event.clientX, event.clientY, event.target);
                if (!hit) return false;
                event.preventDefault();
                const href = hit.href ?? '';
                this.options.onOpenLink?.(href);
                return true;
              }
              if (!event.ctrlKey && !event.metaKey && !event.altKey && !this.linkHintShown && view.state.selection.empty) {
                const hit = linkAtCoords(view, event.clientX, event.clientY, event.target);
                if (hit) {
                  this.linkHintShown = true;
                  this.options.onLinkHint?.('按 Ctrl + 点击以打开此链接');
                }
              }
              return false;
            },
          },
          handleKeyDown: (view, event) => {
            if (event.isComposing || view.composing || !(event.ctrlKey || event.metaKey) || event.altKey) return false;
            const key = event.key.toLowerCase();
            const action = /^[1-6]$/.test(key) ? `heading${key}` : headingLevelShortcut(event) ?? (key === 'b' ? 'bold' : key === 'i' ? 'italic' : key === 'k' ? 'link' : key === 'x' && event.shiftKey ? 'strike' : null);
            if (!action) return false;
            event.preventDefault();
            this.format(action);
            return true;
          },
          decorations: writingDecorations,
        },
        view: view => {
          const reset = () => view.dom.classList.remove('ctrl-links');
          const modifier = (event: KeyboardEvent) => {
            if (!event.isComposing && !view.composing) view.dom.classList.toggle('ctrl-links', event.ctrlKey);
          };
          window.addEventListener('keydown', modifier, true);
          window.addEventListener('keyup', modifier, true);
          window.addEventListener('blur', reset);
          view.dom.addEventListener('compositionstart', reset);
          return { destroy() {
            window.removeEventListener('keydown', modifier, true);
            window.removeEventListener('keyup', modifier, true);
            window.removeEventListener('blur', reset);
            view.dom.removeEventListener('compositionstart', reset);
          }, update: (view, previous) => {
            if (this.suppress || this.destroyed || this.currentMode !== 'rich' || view.state.doc.eq(previous.doc)) return;
            this.options.onEdit?.();
            this.notifyRichChange();
          } };
        },
      })));
      if (rawOffset !== undefined) crepe.editor.use(initializeRichModePosition(this.raw, rawOffset));
      await crepe.create();
      // Let the kernel initialize its trailing caret paragraph before recording
      // the origin, including after editable lists and tables. Otherwise undo
      // retains that later-added paragraph and cannot restore the original bytes.
      const readyView = this.richView();
      if (rawOffset === undefined) readyView.dispatch(readyView.state.tr.setMeta('addToHistory', false));
      this.richInput = this.raw;
      this.richSnapshot = this.richView().state.doc;
      this.richOriginDocument = this.richSnapshot;
      const written = this.writeWholeBody(this.richSnapshot, this.richSnapshot, this.raw);
      // The spelling restorers accept only equivalent trees. For ordinary
      // bodies that already match, their work cannot change the verdict.
      // Metadata boundaries and dollar delimiters also depend on literal source.
      const plainBoundary = !parts.frontmatter && !/^(?:\uFEFF)?---[ \t]*(?:\r|\n|$)/.test(written) &&
        !parts.body.includes('$') && !written.includes('$');
      const equivalent = plainBoundary && hasEquivalentMarkdownStructure(this.raw, parts.prefix + written) ||
        hasEquivalentMarkdownStructure(this.raw, this.serializeRichDocument(this.richSnapshot, this.raw, this.raw, written));
      if (!equivalent) {
        this.safetyReason = UNRELIABLE_ROUND_TRIP; this.unreliableRich = this.raw;
        this.blockIndex = null;
      } else this.blockIndex = this.indexPublished(this.raw, this.richSnapshot);
      return true;
    } finally { this.suppress = oldSuppress; }
  }

  private cancelRichTimer(): void {
    if (this.richTimer !== undefined) clearTimeout(this.richTimer);
    this.richTimer = undefined;
  }

  private scheduleRichSerialization(): void {
    this.cancelRichTimer();
    this.richTimer = setTimeout(() => {
      this.richTimer = undefined;
      if (this.suppress || this.destroyed || this.currentMode !== 'rich') return;
      if (this.isComposing()) { this.scheduleRichSerialization(); return; }
      this.getMarkdown();
    }, 300);
  }

  /** Keep pending full-document work off an active wheel/scroll sequence. */
  deferPendingSerialization(): void {
    if (this.richTimer !== undefined) this.scheduleRichSerialization();
  }

  private notifyRichChange(): void {
    if (this.suppress || this.destroyed || this.currentMode !== 'rich') return;
    if (this.richSnapshot?.eq(this.richView().state.doc)) {
      if (this.richTimer !== undefined) {
        this.cancelRichTimer();
        this.publishChange(this.raw);
      }
      return;
    }
    const firstPendingChange = this.richTimer === undefined;
    this.scheduleRichSerialization();
    if (firstPendingChange) this.options.onDirty?.();
  }

  private ensureSource(): void {
    if (this.source && this.sourceInput === this.raw) return;
    this.sourceExactSources.clear();
    const extensions = [
      history(), lineNumbers(), highlightActiveLine(), drawSelection(),
      sourceVersion, sourceVersionHistory, sourceSearchHighlights,
      markdown(), syntaxHighlighting(defaultHighlightStyle), bracketMatching(), highlightSelectionMatches(),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': 'Markdown 源码编辑器', spellcheck: 'false' }),
      EditorState.phrases.of({
        'Find': '查找', 'Replace': '替换', 'next': '下一个', 'previous': '上一个', 'all': '全部',
        'match case': '区分大小写', 'by word': '全词', 'regexp': '正则表达式',
        'replace': '替换', 'replace all': '全部替换', 'close': '关闭', 'No matches': '没有匹配结果',
        'Go to line': '跳转到行', 'go': '跳转',
      }),
      keymap.of([
        { key: 'Mod-b', run: () => { this.formatSource('bold'); return true; } },
        { key: 'Mod-i', run: () => { this.formatSource('italic'); return true; } },
        { key: 'Mod-k', run: () => { this.formatSource('link'); return true; } },
        { key: 'Mod-Shift-x', run: () => { this.formatSource('strike'); return true; } },
        ...[1, 2, 3, 4, 5, 6].map((level) => ({ key: `Mod-${level}`, run: () => { this.formatSource(`heading${level}`); return true; } })),
        { key: 'Mod-0', run: () => { this.formatSource('paragraph'); return true; } },
        { key: 'Mod-=', run: () => { this.formatSource('heading-up'); return true; } },
        { key: 'Mod--', run: () => { this.formatSource('heading-down'); return true; } },
        ...defaultKeymap, ...historyKeymap, indentWithTab,
      ]),
      EditorView.updateListener.of((update) => {
        const versionChanged = update.transactions.some(transaction => transaction.effects.some(effect => effect.is(setSourceVersion)));
        if ((!update.docChanged && !versionChanged) || this.suppress || this.currentMode !== 'source') return;
        const text = update.state.doc.toString();
        const exact = this.sourceExactSources.get(JSON.stringify([update.state.field(sourceVersion), text]));
        if (exact !== undefined) this.raw = exact;
        else if (text === this.sourceOriginDocument) this.raw = this.sourceOriginText;
        else {
          const changes: SourceChange[] = [], previous = this.raw, newline = /\r\n|\r|\n/.exec(previous)?.[0] || '\n';
          update.changes.iterChanges((from, to, _fromB, _toB, inserted) => changes.push({ from: sourceOffset(previous, from), to: sourceOffset(previous, to), insert: inserted.toString().replace(/\n/g, newline) }));
          this.raw = applySourceChanges(previous, changes);
        }
        this.sourceInput = this.raw;
        this.safetyReason = detectUnsafeMarkdown(this.raw);
        this.options.onEdit?.();
        this.sourceUpdating = true;
        try { this.publishChange(this.raw); } finally { this.sourceUpdating = false; }
      }),
    ];
    const state = EditorState.create({ doc: this.raw, extensions });
    if (this.source) this.source.setState(state);
    else this.source = new EditorView({ state, parent: this.options.sourceRoot });
    this.sourceInput = this.raw;
    this.sourceOriginDocument = state.doc.toString();
    this.sourceOriginText = this.raw;
  }

  private formatSource(action: string): void {
    const view = this.source;
    if (!view || view.composing) return;
    if (action === 'undo') { undo(view); return; }
    if (action === 'redo') { redo(view); return; }
    const range = view.state.selection.main;
    const selected = view.state.sliceDoc(range.from, range.to);
    const wrappers: Record<string, [string, string, string]> = {
      bold: ['**', '**', '加粗文字'], italic: ['*', '*', '斜体文字'], strike: ['~~', '~~', '删除线文字'],
      code: ['`', '`', '代码'], 'inline-code': ['`', '`', '代码'],
      link: ['[', '](https://example.com)', '链接文字'],
      image: ['![', '](图片.png)', '图片说明'],
      'code-block': ['\n```text\n', '\n```\n', '代码'], codeblock: ['\n```text\n', '\n```\n', '代码'],
    };
    if (wrappers[action]) {
      const [prefix, suffix, fallback] = wrappers[action];
      const content = selected || fallback;
      view.dispatch({ changes: { from: range.from, to: range.to, insert: prefix + content + suffix }, selection: EditorSelection.range(range.from + prefix.length, range.from + prefix.length + content.length), userEvent: 'input' });
    } else if (action === 'table') {
      view.dispatch({ changes: { from: range.from, to: range.to, insert: '\n| 标题一 | 标题二 | 标题三 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |\n' }, userEvent: 'input' });
    } else if (nextHeadingLevel(action, 0) !== null) {
      // Rewrite only each line's ATX prefix, so the rest of the line keeps its bytes.
      const changes: { from: number; to: number; insert: string }[] = [];
      const first = view.state.doc.lineAt(range.from).number, last = view.state.doc.lineAt(range.to).number;
      for (let number = first; number <= last; number++) {
        const line = view.state.doc.line(number), change = sourceHeadingChange(line.text, action);
        if (change) changes.push({ from: line.from + change.from, to: line.from + change.to, insert: change.insert });
      }
      if (changes.length) view.dispatch({ changes, userEvent: 'input' });
    } else {
      const prefix =
        action === 'quote' ? '> ' : action === 'bullet' || action === 'unordered-list' ? '- ' :
        action === 'ordered' || action === 'ordered-list' ? '1. ' : action === 'task' ? '- [ ] ' : null;
      if (prefix !== null) {
        const from = view.state.doc.lineAt(range.from).from;
        const to = view.state.doc.lineAt(range.to).to;
        const insert = view.state.sliceDoc(from, to).split('\n').map((line) => prefix + line).join('\n');
        view.dispatch({ changes: { from, to, insert }, userEvent: 'input' });
      }
    }
    view.focus();
  }

  private applyVisibility(): void {
    this.options.richRoot.hidden = this.currentMode !== 'rich';
    this.options.sourceRoot.hidden = this.currentMode !== 'source';
  }
}
