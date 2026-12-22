import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Browser, Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';
import { currentFile, focusApp, openFileApp } from './app-files-fixture';

// Work order 17: empty paragraphs are blank lines in the file, and extra blank lines in a file are
// empty paragraphs in the editor. Expected values come from official Typora 1.14.15
// (docs/typora-acceptance.md, 2026-12-22).
describe('empty paragraphs as blank lines through the real app', () => {
  let server: ViteDevServer, browser: Browser, page: Page, baseURL: string;
  beforeAll(async () => {
    server = await createTestServer(); await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw Error('No server');
    baseURL = 'http://127.0.0.1:' + address.port; browser = await launchTestBrowser();
  }, 60000);
  afterAll(async () => { await browser?.close(); await server?.close(); });
  beforeEach(async () => { page = await browser.newPage({ viewport: { width: 1200, height: 850 } }); });
  afterEach(async () => { await page?.evaluate(() => (window as any).fileApp?.surface.destroy()); await page?.close(); });

  /** A caret position: after or before a text, or in the n-th empty paragraph (from the end if negative). */
  type Place = { after: string } | { before: string } | { empty: number };

  const text = () => page.evaluate(() => (window as any).fileApp.surface.getMarkdown());
  const caretPos = () => page.evaluate(() => (window as any).fileApp.surface.richView().state.selection.$from.pos);
  const caretBlock = () => page.evaluate(() => {
    const { $from } = (window as any).fileApp.surface.richView().state.selection;
    return { type: $from.parent.type.name, text: $from.parent.textContent, pos: $from.pos };
  });
  const waitAutoSerialize = () => page.waitForFunction(() => {
    const s = (window as any).fileApp.surface;
    return s.richTimer === undefined && !!s.richSnapshot?.eq(s.richView().state.doc);
  }, undefined, { timeout: 5000 });
  const closeHistory = () => page.evaluate(() => {
    const view = (window as any).fileApp.surface.richView();
    view.dispatch(view.state.tr.setMeta('closeHistory$', true));
  });
  /** The structure check the writer uses: reopened Markdown against the editor document. */
  const reopensAsEditor = (markdown: string) => page.evaluate(markdown => {
    const surface = (window as any).fileApp.surface, { matchesRichDocument, splitFrontmatter } = (window as any).checks;
    const parsed = surface.crepe.editor.action((ctx: any) => ctx.get('parser')(splitFrontmatter(markdown).body));
    return matchesRichDocument(parsed, surface.richView().state.doc);
  }, markdown);
  /** Blocks from top to bottom; `空` is an empty paragraph. The editor's own last paragraph for the
   * caret after a list, table or quote is left out. */
  const shape = () => page.evaluate(() => {
    const doc = (window as any).fileApp.surface.richView().state.doc;
    const blocks = (node: any): any[] => node.content.content.map((child: any) => {
      switch (child.type.name) {
        case 'paragraph': return child.childCount === 1 && child.firstChild.type.name === 'hardbreak' ? '<br>' : child.textContent || '空';
        case 'heading': return '#' + child.textContent;
        case 'blockquote': return ['引用', ...blocks(child)];
        case 'croquill_alert': return ['提示', ...blocks(child)];
        case 'bullet_list': case 'ordered_list': return ['列表', ...child.content.content.map((item: any) => blocks(item).join('+'))];
        case 'hr': return '---';
        case 'croquill_raw_block': return '原文块';
        default: return child.type.name + ':' + child.textContent;
      }
    });
    const all = blocks(doc);
    let last = doc.childCount - 1;
    while (last >= 0 && doc.child(last).type.name === 'paragraph' && !doc.child(last).childCount) last--;
    if (last >= 0 && last < doc.childCount - 1 && !['paragraph', 'heading'].includes(doc.child(last).type.name)) all.pop();
    return all;
  });

  async function open(source: string) {
    await openFileApp(page, baseURL, { files: { [currentFile]: source } });
    await page.addScriptTag({ type: 'module', content: `
      import { matchesRichDocument } from '/src/untouched-source.ts';
      import { splitFrontmatter } from '/src/fidelity.ts';
      window.checks = { matchesRichDocument, splitFrontmatter };` });
    await page.waitForFunction(() => 'checks' in window);
    await focusApp(page, 'rich');
    await page.waitForFunction(() => Date.now() - (window as any).fileApp.surface.richView().input.lastFocus > 200);
  }
  function place(where: Place): Promise<number> {
    return page.evaluate(where => {
      const v = (window as any).fileApp.surface.richView();
      const empty: number[] = [];
      let pos: number | undefined;
      v.state.doc.descendants((node: any, at: number) => {
        if (node.type.name === 'paragraph' && !node.childCount) empty.push(at + 1);
        if (pos !== undefined || !node.isText || 'empty' in where) return;
        const needle = 'after' in where ? where.after : where.before, hit = node.text.indexOf(needle);
        if (hit >= 0) pos = at + hit + ('after' in where ? needle.length : 0);
      });
      if ('empty' in where) pos = empty.at(where.empty);
      if (pos === undefined) throw Error('Missing place: ' + JSON.stringify(where));
      const TextSelection = Object.getPrototypeOf(v.state.selection.constructor);
      v.dispatch(v.state.tr.setSelection(TextSelection.fromJSON(v.state.doc, { type: 'text', anchor: pos, head: pos })));
      v.focus();
      return pos;
    }, where);
  }
  async function openAt(source: string, where: Place): Promise<number> {
    await open(source);
    return place(where);
  }

  // Section 4 A: [original, blocks in the editor].
  const quote3 = '\n\n\n\n乙\n';
  const shown: [string, unknown[]][] = [
    ['甲\n\n乙\n', ['甲', '乙']],
    ['甲\n\n\n乙\n', ['甲', '乙']],
    ['甲\n\n\n\n乙\n', ['甲', '空', '乙']],
    ['甲\n\n\n\n\n乙\n', ['甲', '空', '乙']],
    ['甲\n\n  \n\n乙\n', ['甲', '空', '乙']],
    ['甲\n\n\n\n\n\n乙\n', ['甲', '空', '空', '乙']],
    ['\n甲\n', ['甲']],
    ['\n\n甲\n', ['空', '甲']],
    ['\n\n\n甲\n', ['空', '甲']],
    ['甲\n\n', ['甲', '空']],
    ['甲\n\n\n', ['甲', '空']],
    ['甲\n\n\n\n\n', ['甲', '空', '空']],
    ['# 题\n\n\n\n乙\n', ['#题', '空', '乙']],
    ['甲\n\n\n\n# 题\n', ['甲', '空', '#题']],
    ['- 甲\n\n\n\n乙\n', [['列表', '甲'], '空', '乙']],
    ['乙\n\n\n\n- 甲\n', ['乙', '空', ['列表', '甲']]],
    ['```\n甲\n```' + quote3, ['code_block:甲', '空', '乙']],
    ['| 甲 |\n| --- |\n| 丙 |' + quote3, ['table:甲丙', '空', '乙']],
    ['甲\n\n---' + quote3, ['甲', '---', '空', '乙']],
    ['>甲' + quote3, [['引用', '甲'], '空', '乙']],
    ['>甲\n>\n>\n>\n>乙\n', [['引用', '甲', '空', '乙']]],
    ['>甲\n>\n>\n\n乙\n', [['引用', '甲', '空'], '乙']],
    ['>甲\n\n\n\n>乙\n', [['引用', '甲'], '空', ['引用', '乙']]],
    ['> [!NOTE]\n> 甲\n>\n>\n>\n> 乙\n', [['提示', '甲', '空', '乙']]],
    ['- 甲\n\n\n\n- 乙\n', [['列表', '甲', '乙']]],
    ['- 甲\n\n\n\n  乙\n', [['列表', '甲+乙']]],
    ['---\na: 1\n---\n\n\n\n甲\n', ['甲']],
    // The same rules in other places: CRLF, nested quotes, tabs, a list inside a quote, two kinds of list.
    ['甲\r\n\r\n\r\n\r\n乙\r\n', ['甲', '空', '乙']],
    ['>>甲\n>>\n>>\n>>\n>>乙\n', [['引用', ['引用', '甲', '空', '乙']]]],
    ['> 甲\n> \n>\t\n>\n> 乙\n', [['引用', '甲', '空', '乙']]],
    ['> - 甲\n>\n>\n>\n> 乙\n', [['引用', ['列表', '甲'], '空', '乙']]],
    ['- 甲\n\n\n\n* 乙\n', [['列表', '甲'], '空', ['列表', '乙']]],
    ['> [!NOTE]\n>\n>\n> 甲\n', [['提示', '空', '甲']]],
    // Out of scope: a protected block keeps the blank lines after it; a `<br />` line stays a break.
    ['<div>甲</div>\n\n\n\n乙\n', ['原文块', '乙']],
    ['甲\n\n<br />\n\n乙\n', ['甲', '<br>', '乙']],
    // Files without any text, and quotes without any, still open for editing.
    ['', ['空']], ['\n\n\n\n', ['空']], ['>\n', [['引用', '空']]], ['> [!NOTE]\n', [['提示', '空']]],
  ];

  it.each(shown)('shows the blank lines of %j', async (source, blocks) => {
    await open(source);
    expect(await shape()).toEqual(blocks);
    expect(await page.evaluate(() => {
      const s = (window as any).fileApp.surface;
      return { mode: s.mode, reason: s.getSafetyReason() };
    })).toEqual({ mode: 'rich', reason: null });
    expect(await text()).toBe(source);
    expect(await reopensAsEditor(source)).toBe(true);
    // The writer agrees with the reader: a rewrite of the whole document has the same structure.
    expect(await page.evaluate(() => (window as any).fileApp.surface.unreliableRich)).toBeUndefined();
  }, 30000);

  // Section 4 B: [original, caret, keys, after the keys, typed, after typing]. '' = not in the table.
  type Row = [original: string, where: Place, keys: string[], afterKey: string, typed: string, afterType: string];
  const table: Row[] = [
    ['甲\n\n乙\n', { after: '甲' }, ['Enter'], '甲\n\n\n\n乙\n', '丙', '甲\n\n丙\n\n乙\n'],
    ['甲\n\n乙\n', { after: '甲' }, ['Enter', 'Enter'], '甲\n\n\n\n\n\n乙\n', '丙', '甲\n\n\n\n丙\n\n乙\n'],
    ['甲\n\n\n乙\n', { after: '甲' }, ['Enter'], '甲\n\n\n\n\n乙\n', '丙', '甲\n\n丙\n\n\n乙\n'],
    ['甲\n\n\n\n乙\n', { after: '甲' }, ['Enter'], '甲\n\n\n\n\n\n乙\n', '', ''],
    ['甲\n\n\n\n乙\n', { empty: 0 }, [], '', '丙', '甲\n\n丙\n\n乙\n'],
    ['甲\n\n\n\n\n乙\n', { empty: 0 }, [], '', '丙', '甲\n\n丙\n\n\n乙\n'],
    ['甲\n\n\n\n乙\n', { empty: 0 }, ['Backspace'], '甲\n\n乙\n', '', ''],
    ['甲\n\n删\n\n乙\n', { after: '删' }, ['Backspace'], '甲\n\n\n\n乙\n', '', ''],
    ['甲\n\n乙\n', { before: '甲' }, ['Enter'], '\n\n甲\n\n乙\n', '丙', '\n\n丙甲\n\n乙\n'],
    ['\n\n甲\n', { empty: 0 }, [], '', '丙', '丙\n\n甲\n'],
    ['甲\n', { after: '甲' }, ['Enter'], '甲\n\n', '丙', '甲\n\n丙\n'],
    ['甲\n', { after: '甲' }, ['Enter', 'Enter'], '甲\n\n\n\n', '丙', '甲\n\n\n\n丙\n'],
    ['- 甲\n', { empty: -1 }, ['Enter'], '- 甲\n\n', '', ''],
    ['## 题\n\n乙\n', { after: '题' }, ['Enter'], '## 题\n\n\n\n乙\n', '丙', '## 题\n\n丙\n\n乙\n'],
    ['- 甲\n\n乙\n', { after: '甲' }, ['Enter', 'Enter'], '- 甲\n\n\n\n乙\n', '丙', '- 甲\n\n丙\n\n乙\n'],
    ['>甲\n', { after: '甲' }, ['Enter'], '>甲\n>\n>\n', '丙', '>甲\n>\n>丙\n'],
    ['>甲\n\n乙\n', { after: '甲' }, ['Enter'], '>甲\n>\n>\n\n乙\n', '丙', '>甲\n>\n>丙\n\n乙\n'],
    ['>甲\n>\n>乙\n', { after: '甲' }, ['Enter'], '>甲\n>\n>\n>\n>乙\n', '丙', '>甲\n>\n>丙\n>\n>乙\n'],
    ['> 甲\n>\n> 乙\n', { after: '甲' }, ['Enter'], '> 甲\n>\n>\n>\n> 乙\n', '丙', '> 甲\n>\n> 丙\n>\n> 乙\n'],
    ['>>甲\n', { after: '甲' }, ['Enter'], '>>甲\n>>\n>>\n', '丙', '>>甲\n>>\n>>丙\n'],
    ['> [!NOTE]\n> 甲\n\n乙\n', { after: '甲' }, ['Enter'], '> [!NOTE]\n> 甲\n>\n>\n\n乙\n', '丙', '> [!NOTE]\n> 甲\n>\n> 丙\n\n乙\n'],
    ['甲\r\n\r\n乙\r\n', { after: '甲' }, ['Enter'], '甲\r\n\r\n\r\n\r\n乙\r\n', '丙', '甲\r\n\r\n丙\r\n\r\n乙\r\n'],
    ['- 甲\n- 乙\n', { after: '甲' }, ['Enter', 'Enter'], '- 甲\n\n<br />\n\n- 乙\n', '', ''],
    ['1. 甲\n\n   删\n2. 乙\n', { after: '删' }, ['Backspace'], '1. 甲\n\n   <br />\n2. 乙\n', '', ''],
    ['甲\n\n<br />\n\n乙\n', { after: '甲' }, [], '', '丁', '甲丁\n\n<br />\n\n乙\n'],
    ['甲\n\n\n\n乙\n', { after: '乙' }, [], '', '丁', '甲\n\n\n\n乙丁\n'],
  ];
  // The same rules where the table is silent.
  const more: Row[] = [
    // Tight neighbours: a blank line on both sides, or the empty paragraph would not come back.
    ['# 题\n乙\n', { after: '题' }, ['Enter'], '# 题\n\n\n\n乙\n', '丙', '# 题\n\n丙\n\n乙\n'],
    // The caret paragraph at the end is already in the file: every further one is written.
    ['- 甲\n\n', { empty: -1 }, ['Enter'], '- 甲\n\n\n\n', '丙', '- 甲\n\n\n\n丙\n'],
    ['- 甲\n\n', { after: '甲' }, [], '', '丁', '- 甲丁\n\n'],
    // The editor's own last paragraph stays out of the file, also after text came in front of it.
    ['- 甲\n', { after: '甲' }, ['Enter', 'Enter'], '- 甲\n\n', '丙', '- 甲\n\n丙\n'],
    ['> 甲\n', { after: '甲' }, ['Enter', 'Enter'], '> 甲\n\n', '丙', '> 甲\n\n丙\n'],
    // Spaces on old blank lines stay; those of a filled line go.
    ['甲\n\n  \n\n乙\n', { after: '甲' }, ['Enter'], '甲\n\n\n\n  \n\n乙\n', '丙', '甲\n\n丙\n\n  \n\n乙\n'],
    ['甲\n\n  \n\n乙\n', { empty: 0 }, [], '', '丙', '甲\n\n丙\n\n乙\n'],
    // The first line of an alert's content, right below its title.
    ['> [!NOTE]\n> 甲\n', { before: '甲' }, ['Enter'], '> [!NOTE]\n>\n>\n> 甲\n', '丙', '> [!NOTE]\n>\n>\n> 丙甲\n'],
    ['> [!NOTE]\n>\n> # 题\n', { before: '题' }, ['Enter'], '> [!NOTE]\n>\n>\n>\n> # 题\n', '', ''],
    ['> [!NOTE]\n>\n>\n> 甲\n', { empty: 0 }, ['Delete'], '> [!NOTE]\n> 甲\n', '', ''],
    ['> - 甲\n', { after: '甲' }, ['Enter', 'Enter'], '> - 甲\n>\n>\n', '丙', '> - 甲\n>\n> 丙\n'],
    ['\n\n\n甲\n', { empty: 0 }, ['Delete'], '\n甲\n', '', ''],
    ['>\n>\n> 甲\n', { empty: 0 }, ['Delete'], '> 甲\n', '', ''],
    // No line ending at the end of the file: none is added.
    ['甲', { after: '甲' }, ['Enter'], '甲\n\n', '丙', '甲\n\n丙'],
    // A document without text is an empty file, and text gets its last line ending back.
    ['甲\n', { after: '甲' }, ['Backspace'], '', '丙', '丙\n'],
    // A blank line would not come back: between two lists, after metadata, after a protected block.
    ['* 甲\n* 乙\n', { after: '甲' }, ['Enter', 'Enter'], '* 甲\n\n<br />\n\n* 乙\n', '丙', '* 甲\n\n丙\n\n* 乙\n'],
    ['---\na: 1\n---\n\n甲\n', { before: '甲' }, ['Enter'], '---\na: 1\n---\n\n<br />\n\n甲\n', '', ''],
    ['首\n\n<div>子</div>\n\n甲\n', { before: '甲' }, ['Enter'], '首\n\n<div>子</div>\n\n<br />\n\n甲\n', '', ''],
    ['甲\n\n<div>子</div>\n\n\n\n', { empty: -1 }, [], '', '丙', '甲\n\n<div>子</div>\n\n\n\n丙\n'],
    // An old blank line needs the tag once its neighbours are two lists. All else stays as it was.
    ['* 甲\n\n\n\n丙\n\n* 乙\n', { before: '丙' }, ['Delete', 'Backspace'], '* 甲\n\n<br />\n\n* 乙\n', '', ''],
    // PR #21 review, round 1. Blocks pair up by their text alone here: an HTML block across blank lines
    // or an alert. A new empty paragraph must not pair with an old one further down.
    ['<details>\n\n里面\n\n</details>\n\n甲\n\n乙  \n丙\n\n* 项\n\n\n\n丁\n', { after: '甲' }, ['Enter'],
      '<details>\n\n里面\n\n</details>\n\n甲\n\n\n\n乙  \n丙\n\n* 项\n\n\n\n丁\n', '戊', '<details>\n\n里面\n\n</details>\n\n甲\n\n戊\n\n乙  \n丙\n\n* 项\n\n\n\n丁\n'],
    ['> [!NOTE]\n> 甲\n>\n> 乙  \n> 丙\n>\n>\n>\n> 丁\n', { after: '甲' }, ['Enter'],
      '> [!NOTE]\n> 甲\n>\n>\n>\n> 乙  \n> 丙\n>\n>\n>\n> 丁\n', '戊', '> [!NOTE]\n> 甲\n>\n> 戊\n>\n> 乙  \n> 丙\n>\n>\n>\n> 丁\n'],
    ['> [!NOTE]\n> 甲\n>\n> * 乙\n>\n>\n>\n> 丁\n', { after: '甲' }, ['Enter'],
      '> [!NOTE]\n> 甲\n>\n>\n>\n> * 乙\n>\n>\n>\n> 丁\n', '戊', '> [!NOTE]\n> 甲\n>\n> 戊\n>\n> * 乙\n>\n>\n>\n> 丁\n'],
    ['---\na: 1\n---\n\n甲\n\n* 项\n\n\n\n<details>\n\n里面\n\n</details>\n', { after: '甲' }, ['Enter'],
      '---\na: 1\n---\n\n甲\n\n\n\n* 项\n\n\n\n<details>\n\n里面\n\n</details>\n', '戊', '---\na: 1\n---\n\n甲\n\n戊\n\n* 项\n\n\n\n<details>\n\n里面\n\n</details>\n'],
    ['<details>\n\n里\n\n</details>\n\n甲\n\n| a | b |\n| - | - |\n| 一二三 | 二 |\n\n\n\n* 项\n', { after: '甲' }, ['Enter'],
      '<details>\n\n里\n\n</details>\n\n甲\n\n\n\n| a | b |\n| - | - |\n| 一二三 | 二 |\n\n\n\n* 项\n', '戊', '<details>\n\n里\n\n</details>\n\n甲\n\n戊\n\n| a | b |\n| - | - |\n| 一二三 | 二 |\n\n\n\n* 项\n'],
    // The `<br />` line of an empty paragraph does not pair with the text after it either.
    ['<details>\n\n里\n\n</details>\n\n甲  \n乙\n\n* 项\n', { before: '甲' }, ['Enter'],
      '<details>\n\n里\n\n</details>\n\n<br />\n\n甲  \n乙\n\n* 项\n', '戊', '<details>\n\n里\n\n</details>\n\n<br />\n\n戊甲  \n乙\n\n* 项\n'],
    // Backspace joins an empty paragraph to the HTML block above: its `<br />` line is not text.
    ['<div>子</div>\n\n甲\n\n乙\n', { after: '甲' }, ['Backspace', 'Backspace'], '<div>子</div>\n\n乙\n', '', ''],
    ['<details>\n\n里\n\n</details>\n\n甲\n\n* 项\n\n乙\n', { after: '甲' }, ['Backspace', 'Backspace'], '<details>\n\n里\n\n</details>\n\n* 项\n\n乙\n', '', ''],
    ['<details>\n\n里\n\n</details>\n\n甲\n\n\n\n* 项\n\n乙\n', { after: '甲' }, ['Backspace', 'Backspace'], '<details>\n\n里\n\n</details>\n\n<br />\n\n* 项\n\n乙\n', '', ''],
    // A new line in a CRLF file, published for the changed block alone.
    ['甲乙\r\n\r\n丁\r\n', { after: '甲' }, ['Enter'], '甲\r\n\r\n乙\r\n\r\n丁\r\n', '丙', '甲\r\n\r\n丙乙\r\n\r\n丁\r\n'],
  ];
  const rows = [...table, ...more];

  /** Every key, then idle serialization, before anything is typed. Undo goes back key by key to
   * the exact text and caret; the keys again, then typing. */
  it.each(rows)('writes blank lines for %j at %j with %j', async (original, where, keys, afterKey, typed, afterType) => {
    await openAt(original, where);
    const states: { text: string; pos: number }[] = [];
    for (const key of keys) {
      states.push({ text: await text(), pos: await caretPos() });
      await closeHistory();
      await page.keyboard.press(key);
      await waitAutoSerialize();
    }
    if (keys.length) {
      expect(states[0].text).toBe(original);
      expect(await text()).toBe(afterKey);
      expect(await reopensAsEditor(afterKey)).toBe(true);
      const pos = await caretPos();
      for (const state of states.reverse()) {
        await page.keyboard.press('Control+z');
        await waitAutoSerialize();
        expect({ text: await text(), pos: await caretPos() }).toEqual(state);
      }
      for (const key of keys) {
        await page.keyboard.press(key);
        await waitAutoSerialize();
      }
      expect({ text: await text(), pos: await caretPos() }).toEqual({ text: afterKey, pos });
    }
    if (typed) {
      const before = { text: await text(), pos: await caretPos() };
      await closeHistory();
      await page.keyboard.insertText(typed);
      await waitAutoSerialize();
      expect(await text()).toBe(afterType);
      expect(await reopensAsEditor(afterType)).toBe(true);
      await page.keyboard.press('Control+z');
      await waitAutoSerialize();
      expect({ text: await text(), pos: await caretPos() }).toEqual(before);
    }
    if (original.includes('\r\n')) expect(await text()).not.toMatch(/(^|[^\r])\n/);
  }, 40000);

  it.each(rows.filter(([, , keys]) => keys.length))('saves the after-key state right after the keys: %j at %j with %j', async (original, where, keys, afterKey) => {
    await openAt(original, where);
    for (const key of keys) await page.keyboard.press(key);
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => (window as any).fileApp.writes.length === 1);
    expect(await page.evaluate(() => (window as any).fileApp.writes[0].text)).toBe(afterKey);
  }, 30000);

  it.each([
    ['甲\n\n乙\n', '甲\n\n\n\n\n\n乙\n'], ['甲\n', '甲\n\n\n\n'], ['甲\n\n\n乙\n', '甲\n\n\n\n\n\n\n乙\n'],
  ])('writes the same for a second Enter before and after idle: %j', async (original, expected) => {
    for (const idle of [false, true]) {
      await openAt(original, { after: '甲' });
      await page.keyboard.press('Enter');
      if (idle) await waitAutoSerialize();
      await page.keyboard.press('Enter');
      await waitAutoSerialize();
      expect(await text()).toBe(expected);
    }
  }, 30000);

  it('keeps the tag only where a blank line does not come back', async () => {
    const original = '# 首\n\n甲\n\n乙\n\n- 丙\n- 丁\n\n尾\n';
    await openAt(original, { after: '甲' });
    await page.keyboard.press('Enter');
    await waitAutoSerialize();
    await place({ after: '丙' });
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await waitAutoSerialize();
    const both = '# 首\n\n甲\n\n\n\n乙\n\n- 丙\n\n<br />\n\n- 丁\n\n尾\n';
    expect(await text()).toBe(both);
    expect(await reopensAsEditor(both)).toBe(true);
    // A later empty paragraph is a blank line again and leaves the tag and all other lines alone.
    await place({ after: '丁' });
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await waitAutoSerialize();
    expect(await text()).toBe(both.replace('- 丁\n\n', '- 丁\n\n\n\n'));
  }, 30000);

  it.each([
    ['quote lines without indentation', '>甲\n>乙'], ['indented quote lines', '>甲\n>   乙'],
  ])('keeps all other lines and the last line ending next to a saved tag: %s', async (_name, quote) => {
    const head = '* 首\n\n<details>\n\n里\n\n</details>\n\n', tail = '\n>\n>尾  \n>巴\n\n<div>子</div>\n';
    await openAt(head + quote + tail, { empty: -1 });
    await page.keyboard.press('Enter');
    await waitAutoSerialize();
    expect(await text()).toBe(head + quote + tail + '\n<br />\n');
    await place({ after: '乙' });
    await page.keyboard.press('Enter');
    await waitAutoSerialize();
    expect(await text()).toBe(head + quote + '\n>\n>' + tail + '\n<br />\n');
    expect(await reopensAsEditor(await text())).toBe(true);
  }, 30000);

  it('keeps untouched spelling around a new empty paragraph', async () => {
    const head = '题\n==\n\n*   原样\n\n\n\n+ 另一种  \n续行\n\n', tail = '\n\n  \n\n>  懒\n引用\n\n## 后记 ##\n\n\n';
    await openAt(head + '甲' + tail, { after: '甲' });
    await page.keyboard.press('Enter');
    await waitAutoSerialize();
    expect(await text()).toBe(head + '甲\n\n' + tail);
    await page.keyboard.insertText('丙');
    await waitAutoSerialize();
    expect(await text()).toBe(head + '甲\n\n丙' + tail);
  }, 30000);

  // Section 4 C 1.
  const painted = () => page.evaluate(() => [...CSS.highlights.entries()].filter(([name]) => name.startsWith('croquill-search-') && !name.endsWith('current'))
    .flatMap(([, highlight]) => [...highlight].map((range: any) => ({ text: range.toString(), block: range.startContainer.parentElement.closest('p,h1,h2,li')?.textContent }))));
  const current = () => page.evaluate(() => {
    const entry = [...CSS.highlights.entries()].find(([name]) => name.startsWith('croquill-search-') && name.endsWith('current'))!;
    const range = [...entry[1]][0] as Range;
    return range.startContainer.parentElement!.closest('p,h1,h2,li')!.textContent;
  });
  it('paints, visits and replaces matches behind empty paragraphs', async () => {
    const original = '\n\n甲字\n\n\n\n>乙字\n>\n>\n>\n>丙字\n\n\n\n\n\n丁字\n\n<br />\n\n戊字\n';
    await open(original);
    await page.keyboard.press('Control+h');
    await page.getByLabel('查找内容').fill('字');
    const blocks = ['甲字', '乙字', '丙字', '丁字', '戊字'];
    expect(await painted()).toEqual(blocks.map(block => ({ text: '字', block })));
    for (const block of [...blocks.slice(1), blocks[0]]) {
      await page.getByRole('button', { name: '下一个' }).click();
      expect(await current()).toBe(block);
    }
    await page.getByLabel('替换为').fill('文');
    await page.getByRole('button', { name: '全部替换' }).click();
    expect(await text()).toBe(original.replaceAll('字', '文'));
  }, 30000);

  it('paints the right text while a new empty paragraph is not published yet', async () => {
    await openAt('甲字\n\n\n\n乙字\n\n丙字\n', { after: '甲字' });
    await page.evaluate(() => {
      const { surface } = (window as any).fileApp, source = surface.getMarkdown(), view = surface.richView();
      const at: number = view.state.selection.from, paragraph = view.state.schema.nodes.paragraph;
      // Two more empty paragraphs in the editor than in the source being searched.
      view.dispatch(view.state.tr.insert(at + 1, [paragraph.create(), paragraph.create()]));
      if (surface.richTimer === undefined) throw Error('Already published');
      const matches = [...source.matchAll(/字/g)].map((match: any) => ({ from: match.index, to: match.index + 1 }));
      surface.paintSearch(source, matches, 2, '字', { caseSensitive: false, wholeWord: false });
    });
    expect(await painted()).toEqual(['甲字', '乙字', '丙字'].map(block => ({ text: '字', block })));
    expect(await current()).toBe('丙字');
  }, 30000);

  // Section 4 C 2: [original, n-th empty paragraph, source offset of its line].
  const sourceCaret = () => page.evaluate(() => {
    const { surface } = (window as any).fileApp, { head } = surface.source.state.selection.main, line = surface.source.state.doc.lineAt(head);
    return { line: line.number, text: line.text, column: head - line.from };
  });
  const switchMode = (mode: string) => page.evaluate(mode => (window as any).fileApp.surface.setMode(mode), mode);
  const sourceTo = (line: number, column: number) => page.evaluate(([line, column]) => {
    const { source } = (window as any).fileApp.surface;
    source.dispatch({ selection: { anchor: source.state.doc.line(line).from + column } });
  }, [line, column]);
  it.each([
    ['甲\n\n\n\n乙\n', 0, { line: 3, text: '', column: 0 }],
    ['甲\n\n\n\n\n\n乙\n', 1, { line: 5, text: '', column: 0 }],
    ['\n\n甲\n', 0, { line: 1, text: '', column: 0 }],
    ['甲\n\n', 0, { line: 3, text: '', column: 0 }],
    ['>甲\n>\n>\n>\n>乙\n', 0, { line: 3, text: '>', column: 1 }],
    ['> [!NOTE]\n> 甲\n>\n>\n>\n> 乙\n', 0, { line: 4, text: '>', column: 1 }],
    ['---\na: 1\n---\n\n甲\r\n\r\n\r\n\r\n乙\r\n', 0, { line: 7, text: '', column: 0 }],
  ] as const)('keeps the caret in an empty paragraph across modes: %j #%i', async (original, empty, line) => {
    const pos = await openAt(original, { empty });
    await switchMode('source');
    expect(await sourceCaret()).toEqual(line);
    await switchMode('rich');
    expect(await caretBlock()).toEqual({ type: 'paragraph', text: '', pos });
    // Moved in the source first, so the way back is not just the kept selection.
    await switchMode('source');
    await sourceTo(1, 0);
    await sourceTo(line.line, line.column);
    await switchMode('rich');
    expect((await caretBlock()).pos).toBe(pos);
    expect(await text()).toBe(original);
  }, 30000);

  it('maps every blank line and the text around empty paragraphs', async () => {
    const original = '甲乙\n\n\n\n\n丙丁\n\n戊己\n';
    await openAt(original, { empty: 0 });
    const land = async (line: number, column: number) => {
      await switchMode('source'); await sourceTo(line, column); await switchMode('rich');
      const { text, pos } = await caretBlock();
      return { text, offset: pos - await page.evaluate(() => (window as any).fileApp.surface.richView().state.selection.$from.start()) };
    };
    for (const line of [2, 3, 4, 5]) expect(await land(line, 0)).toEqual({ text: '', offset: 0 });
    expect(await land(1, 1)).toEqual({ text: '甲乙', offset: 1 });
    expect(await land(6, 1)).toEqual({ text: '丙丁', offset: 1 });
    expect(await land(7, 0)).toEqual({ text: '戊己', offset: 0 });
    expect(await land(8, 1)).toEqual({ text: '戊己', offset: 1 });
    // The other way round.
    await place({ after: '丙' });
    await switchMode('source');
    expect(await sourceCaret()).toEqual({ line: 6, text: '丙丁', column: 1 });
  }, 30000);

  // Section 4 C 3.
  it('keeps the outline and its lines with empty paragraphs around headings', async () => {
    const filler = Array.from({ length: 40 }, (_, i) => '段' + i).join('\n\n');
    const original = '\n\n# 一\n\n\n\n' + filler + '\n\n\n\n## 二\n\n\n\n\n' + filler + '\n\n\n\n# 三\n\n\n\n' + filler + '\n';
    await open(original);
    const lines = original.split('\n');
    const outline = await page.evaluate(() => (window as any).fileApp.surface.getOutline());
    expect(outline).toEqual(['# 一', '## 二', '# 三'].map(heading => ({
      level: heading.indexOf(' '), text: heading.slice(-1), line: lines.indexOf(heading) + 1,
    })));
    const visible = () => page.evaluate(() => {
      const { surface } = (window as any).fileApp, box = surface.options.scrollContainer.getBoundingClientRect();
      return surface.visibleHeading(3, box.top, box.bottom);
    });
    await focusApp(page, 'outline');
    for (const index of [2, 1, 0]) {
      await page.locator('#outline button', { hasText: outline[index].text }).last().click();
      await page.waitForFunction(text => {
        const { surface } = (window as any).fileApp, top = surface.options.scrollContainer.getBoundingClientRect().top;
        const heading = [...document.querySelectorAll('#rich-root h1, #rich-root h2')].find(node => node.textContent === text)!;
        return Math.abs(heading.getBoundingClientRect().top - top) < 120;
      }, outline[index].text);
      expect(await visible()).toBe(index);
    }
  }, 40000);

  // Section 4 C 4.
  it('exports empty paragraphs one line high', async () => {
    await open('甲\n\n\n\n乙\n\n>丙\n>\n>\n>\n>丁\n');
    for (const format of ['html', 'pdf']) {
      const file = await page.evaluate(async format => {
        const { exportDocument } = await (new Function('p', 'return import(p)'))('/src/export-document.ts');
        return exportDocument((window as any).fileApp.surface.getMarkdown(), '导出', 'light', format, async () => '') as Promise<string>;
      }, format);
      const exported = await browser.newPage({ viewport: { width: 1200, height: 850 } });
      try {
        await exported.setContent(file);
        expect(await exported.evaluate(() => {
          const heights = [...document.querySelectorAll('#write p')].map(p => p.getBoundingClientRect().height);
          return { body: document.querySelector('#write')!.innerHTML, heights: new Set(heights).size, high: heights[0] > 10 };
        })).toEqual({
          body: '<p>甲</p><p><br></p><p>乙</p><blockquote><p>丙</p><p><br></p><p>丁</p></blockquote>', heights: 1, high: true,
        });
      } finally { await exported.close(); }
    }
  }, 30000);

  // Section 4 C 5.
  const clipboard = (type: 'copy' | 'cut') => page.evaluate(type => {
    const data = new DataTransfer();
    document.querySelector('#rich-root .ProseMirror')!.dispatchEvent(new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true }));
    return Object.fromEntries([...data.types].map(name => [name, data.getData(name)]));
  }, type);
  const paste = (content: Record<string, string>) => page.evaluate(content => {
    const data = new DataTransfer();
    for (const [name, value] of Object.entries(content)) data.setData(name, value);
    document.querySelector('#rich-root .ProseMirror')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, content);
  it('keeps the number of empty paragraphs when copying and pasting', async () => {
    const original = '甲\n\n\n\n\n\n乙\n\n>丙\n>\n>\n>\n>丁\n';
    await open(original);
    await page.keyboard.press('Control+a');
    const copied = await clipboard('copy');
    expect(copied['text/plain']).toBe('甲\n\n\n\n\n\n乙\n\n> 丙\n>\n>\n>\n> 丁\n');
    expect(copied['text/html'].match(/<p><br><\/p>/g)).toHaveLength(3);
    const blocks = await shape();
    // Inside Croquill, and as plain text alone.
    for (const content of [copied, { 'text/plain': copied['text/plain'] }]) {
      await open('');
      await paste(content);
      await waitAutoSerialize();
      expect(await shape()).toEqual(blocks);
      expect(await text()).not.toContain('<br');
      // Between other paragraphs, too.
      await openAt('前\n\n位\n\n后\n', { before: '位' });
      await paste(content);
      await waitAutoSerialize();
      expect((await shape()).flat().filter(block => block === '空')).toHaveLength(3);
    }
  }, 30000);

  // Section 4 C 6: the keys of work orders 12, 13 and 16 next to empty paragraphs.
  it('removes an empty paragraph before joining its neighbours with Backspace', async () => {
    await openAt('甲\n\n\n\n  乙\n', { before: '乙' });
    await page.keyboard.press('Backspace');
    await waitAutoSerialize();
    expect(await text()).toBe('甲\n\n  乙\n');
    await page.keyboard.press('Backspace');
    await waitAutoSerialize();
    expect(await text()).toBe('甲  乙\n');
  }, 30000);

  // Section 4 D: a real IME session in an empty paragraph.
  it.each([
    ['甲\n\n\n\n乙\n', 0, '甲\n\n丙\n\n乙\n'], ['>甲\n>\n>\n', 0, '>甲\n>\n>丙\n'], ['甲\n\n', 0, '甲\n\n丙\n'],
  ])('leaves a composition in an empty paragraph alone until it ends: %j', async (original, empty, expected) => {
    await openAt(original, { empty });
    // Nothing but ProseMirror's own line break is in the paragraph, before and during the session.
    const nodes = () => page.evaluate(() => {
      const view = (window as any).fileApp.surface.richView(), { $from } = view.state.selection;
      return [...view.nodeDOM($from.before()).childNodes].map((node: any) => node.nodeName + (node.className ? '.' + node.className : ''));
    });
    expect(await nodes()).toEqual(['BR.ProseMirror-trailingBreak']);
    await page.evaluate(() => { (window as any).fileApp.published = []; const { surface } = (window as any).fileApp, publish = surface.options.onChange;
      surface.options.onChange = (value: string) => { (window as any).fileApp.published.push(value); publish(value); }; });
    const cdp = await page.context().newCDPSession(page);
    for (const letters of ['b', 'bi', 'bing']) await cdp.send('Input.imeSetComposition', { text: letters, selectionStart: letters.length, selectionEnd: letters.length });
    expect(await nodes()).toEqual(['#text']);
    // The idle writer comes round more than once and waits each time.
    await page.evaluate(async () => {
      const { surface } = (window as any).fileApp;
      for (let round = 0, timer = surface.richTimer; round < 2;) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (surface.richTimer !== timer) { timer = surface.richTimer; round++; }
      }
    });
    expect(await page.evaluate(() => { const h = (window as any).fileApp; return { composing: h.surface.richView().composing, published: h.published, raw: h.surface.raw }; }))
      .toEqual({ composing: true, published: [], raw: original });
    await cdp.send('Input.insertText', { text: '丙' });
    await waitAutoSerialize();
    expect(await text()).toBe(expected);
  }, 30000);
});
