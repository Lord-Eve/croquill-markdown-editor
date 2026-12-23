import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';
import { currentFile, focusApp, openFileApp } from './app-files-fixture';

// Work order 18: an edit never rewrites the blocks it did not touch, whatever it does to its own block.
// Expected values come from official Typora 1.14.15 (docs/typora-acceptance.md, 2026-12-22).
// Every case has a page of its own, so they run side by side.
describe('untouched source through the real app', () => {
  let server: ViteDevServer, browser: Browser, baseURL: string;
  beforeAll(async () => {
    server = await createTestServer(); await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw Error('No server');
    baseURL = 'http://127.0.0.1:' + address.port; browser = await launchTestBrowser();
  }, 60000);
  afterAll(async () => { await browser?.close(); await server?.close(); });

  /** A caret position: after or before a text, or in the n-th empty paragraph. */
  type Place = { after: string } | { before: string } | { empty: number };

  /** The app in a page of its own. */
  class App {
    constructor(readonly page: Page) {}
    async open(source: string) {
      const { page } = this;
      await openFileApp(page, baseURL, { files: { [currentFile]: source } });
      await page.evaluate(() => {
        const h = (window as any).fileApp, view = () => h.surface.richView();
        h.select = (pos: number) => {
          const v = view(), base = Object.getPrototypeOf(v.state.selection.constructor);
          const TextSelection = base.fromJSON ? base : v.state.selection.constructor;
          v.dispatch(v.state.tr.setSelection(TextSelection.fromJSON(v.state.doc, { type: 'text', anchor: pos, head: pos })).setMeta('closeHistory$', true));
          v.focus();
        };
        // The blocks as a reader sees them, for a comparison that shares no code with the writer.
        // Spaces at the edges of a line do not count, and in a cell a `<br />` is a line break.
        const shown = (node: any, cell = false, unguard = false): any => {
          const { name } = node.type, { attrs } = node;
          if (name === 'croquill_raw_block' || name === 'croquill_html_comment') return [name, String(attrs.value).replace(/[ \t\r\n]+$/, '')];
          if (node.type.spec.code) return [name, attrs.language, node.textContent];
          if (node.isTextblock) {
            let text = '';
            node.forEach((child: any) => {
              text += child.isText ? child.text : child.type.name !== 'hardbreak' ? JSON.stringify([child.type.name, child.attrs]) :
                cell || !child.attrs.croquillHtmlBreak ? '\n' : child.attrs.croquillHtmlBreak;
            });
            const lines = text.replaceAll('&#x20;', ' ').split('\n').map(line => line.replace(/^[ \t]+|[ \t]+$/g, ''))
              .map(line => unguard ? line.replace(/^\\(?=[-#>*+<=`~$|[_])/, '').replace(/^(\d+)\\(?=[.)])/, '$1') : line);
            // Where a blank line cannot stand for an empty paragraph, a line with a break does.
            return [name, attrs.level ?? '', lines.join('\n') === '<br />' ? '' : lines.join('\n')];
          }
          const children = node.content.content.map((child: any) => shown(child, cell || /^table/.test(name), unguard));
          return [name, attrs.order ?? attrs.checked ?? attrs.alertType ?? '', ...children];
        };
        h.shown = (markdown?: string) => {
          if (markdown === undefined) return shown(view().state.doc).slice(2);
          const body = markdown.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n(?:[ \t]*\r?\n)*/, '');
          return shown(h.surface.crepe.editor.action((ctx: any) => ctx.get('parser')(body)), false, true).slice(2);
        };
      });
      await focusApp(page, 'rich');
      await page.waitForFunction(() => Date.now() - (window as any).fileApp.surface.richView().input.lastFocus > 200);
    }
    text(): Promise<string> { return this.page.evaluate(() => (window as any).fileApp.surface.getMarkdown()); }
    /** The text and the caret, once the idle writer has run. */
    async state(): Promise<{ text: string; pos: number }> {
      await this.idle();
      return this.page.evaluate(() => {
        const { surface } = (window as any).fileApp;
        return { text: surface.raw, pos: surface.richView().state.selection.$from.pos };
      });
    }
    idle() {
      return this.page.waitForFunction(() => {
        const s = (window as any).fileApp.surface;
        return s.richTimer === undefined && !!s.richSnapshot?.eq(s.richView().state.doc);
      }, undefined, { timeout: 10000 });
    }
    place(where: Place) {
      return this.page.evaluate(where => {
        const h = (window as any).fileApp, empty: number[] = [];
        let pos: number | undefined;
        h.surface.richView().state.doc.descendants((node: any, at: number) => {
          if (node.type.name === 'paragraph' && !node.childCount) empty.push(at + 1);
          if (pos !== undefined || !node.isText || 'empty' in where) return;
          const needle = 'after' in where ? where.after : where.before, hit = node.text.indexOf(needle);
          if (hit >= 0) pos = at + hit + ('after' in where ? needle.length : 0);
        });
        if ('empty' in where) pos = empty.at(where.empty);
        if (pos === undefined) throw Error('Missing place: ' + JSON.stringify(where));
        h.select(pos);
      }, where);
    }
    /** Each key and each typed text is an undo step of its own. */
    async press(key: string) {
      await this.page.evaluate(() => {
        const view = (window as any).fileApp.surface.richView();
        view.dispatch(view.state.tr.setMeta('closeHistory$', true));
      });
      if (/^[^\x00-\x7f]+$/.test(key)) await this.page.keyboard.insertText(key);
      else await this.page.keyboard.press(key);
    }
    async undo() { await this.page.keyboard.press('Control+z'); return this.state(); }
    /** The published Markdown opens as the document in the editor. */
    async reopens(markdown: string) {
      const { editor, file } = await this.page.evaluate(markdown => {
        const h = (window as any).fileApp, editor = h.shown(), file = h.shown(markdown);
        // The editor's own last paragraph for the caret is not in the file.
        if (editor.length === file.length + 1 && editor.at(-1)[0] === 'paragraph' && !editor.at(-1)[2]) editor.pop();
        return { editor, file };
      }, markdown);
      expect(file).toEqual(editor);
    }
  }
  async function withApp(run: (app: App) => Promise<void>) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    try { await run(new App(page)); } finally {
      await page.evaluate(() => (window as any).fileApp?.surface.destroy()).catch(() => {});
      await page.close();
    }
  }

  // Sentinels: every one of these spellings differs from the default one.
  const above = '* 首\n\n中  \n行\n\n', below = '\n|左|右|\n|-|-|\n|一|二|\n\n+ 尾\n';
  const between = (source: string) => source.includes('\r\n')
    ? above.replaceAll('\n', '\r\n') + source + below.replaceAll('\n', '\r\n') : above + source + below;

  // Section 4: [original, caret, keys, after the keys, typed, after typing]. Without keys the third text is unused.
  type Row = [original: string, where: Place, keys: string[], afterKeys: string, typed: string, afterTyping: string];
  const tables: Record<string, Row[]> = {
    // A block that is hard to write back does not take the others along.
    A: [
      ['甲 <kbd>K</kbd> 乙\n', { after: '<kb' }, ['x'], '甲 <kbxd>K</kbd> 乙\n', 'y', '甲 <kbxyd>K</kbd> 乙\n'],
      ['* 甲\n* 乙\n', { before: '乙' }, ['*', 'Enter'], '* 甲\n* \\*\n* 乙\n', '丙', '* 甲\n* \\*\n* 丙乙\n'],
      ['甲\n\n乙\n', { after: '甲' }, ['Enter', '-'], '甲\n\n\\-\n\n乙\n', '丙', '甲\n\n-丙\n\n乙\n'],
      ['甲\n\n乙\n', { after: '甲' }, ['Enter', '<', 'd', 'i', 'v', '>'], '甲\n\n\\<div>\n\n乙\n', '丙', '甲\n\n\\<div>丙\n\n乙\n'],
      ['**粗 体** 后\n', { after: '体*' }, ['Enter'], '**粗 体*\n\n\\* 后\n', '丙', '**粗 体*\n\n丙* 后\n'],
      ['- 甲\n  1. 子\n  2. 女\n- 乙\n', { after: '女' }, ['Shift+Tab'], '- 甲\n  1. 子\n- 女\n- 乙\n', '丙', '- 甲\n  1. 子\n- 女丙\n- 乙\n'],
    ],
    // Spaces at the start and at the end of a line.
    B: [
      ['甲 乙\n', { after: '甲 ' }, ['Enter'], '甲 \n\n乙\n', '丙', '甲 \n\n丙乙\n'],
      ['甲 乙\n', { after: '甲' }, ['Enter'], '甲\n\n 乙\n', '丙', '甲\n\n丙 乙\n'],
      ['甲\n', { after: '甲' }, [' '], '甲 \n', '乙', '甲 乙\n'],
      ['甲\n', { before: '甲' }, [' '], ' 甲\n', '乙', ' 乙甲\n'],
      ['甲\n', { before: '甲' }, [' ', ' ', ' ', ' '], '&#x20;   甲\n', '乙', '&#x20;   乙甲\n'],
      ['甲 乙\n', { after: '乙' }, ['Backspace'], '甲 \n', '丙', '甲 丙\n'],
      ['甲 乙 丙\n', { after: '丙' }, ['Backspace', 'Backspace'], '甲 乙\n', '丁', '甲 乙丁\n'],
      ['# 甲 乙\n', { after: '乙' }, ['Backspace'], '# 甲 \n', '丙', '# 甲 丙\n'],
      ['# 甲 乙 ##\n', { after: '乙' }, ['Backspace'], '# 甲  ##\n', '丙', '# 甲 丙 ##\n'],
      ['# 甲 乙\n', { after: '甲' }, ['Enter'], '# 甲\n\n#  乙\n', '丙', '# 甲\n\n# 丙 乙\n'],
      ['# 甲 乙\n', { after: '甲 ' }, ['Enter'], '# 甲 \n\n# 乙\n', '丙', '# 甲 \n\n# 丙乙\n'],
      ['甲 乙\n==\n', { after: '乙' }, ['Backspace'], '甲 \n==\n', '丙', '甲 丙\n==\n'],
      ['- 甲 乙\n- 丁\n', { after: '甲 ' }, ['Enter'], '- 甲 \n- 乙\n- 丁\n', '丙', '- 甲 \n- 丙乙\n- 丁\n'],
      ['- 甲 乙\n- 丁\n', { after: '甲' }, ['Enter'], '- 甲\n-  乙\n- 丁\n', '丙', '- 甲\n- 丙 乙\n- 丁\n'],
      ['- 甲 乙\n  - 子\n', { after: '甲' }, ['Enter'], '- 甲\n- &#x20;乙\n  - 子\n', '丙', '- 甲\n- 丙 乙\n  - 子\n'],
      ['* 甲\n* 乙\n', { after: '甲' }, [' '], '* 甲 \n* 乙\n', '丙', '* 甲 丙\n* 乙\n'],
      ['* 甲\n* 乙\n', { before: '甲' }, ['Tab'], '* &#x20;   甲\n* 乙\n', '丙', '* &#x20;   丙甲\n* 乙\n'],
      ['- [ ] 甲 乙\n- [x] 丁\n', { after: '甲' }, ['Enter'], '- [ ] 甲\n- [ ]  乙\n- [x] 丁\n', '丙', '- [ ] 甲\n- [ ] 丙 乙\n- [x] 丁\n'],
      ['> 甲 乙\n', { after: '甲' }, ['Enter'], '> 甲\n>\n>  乙\n', '丙', '> 甲\n>\n> 丙 乙\n'],
      ['>甲 乙\n', { after: '甲 ' }, ['Enter'], '>甲 \n>\n>乙\n', '丙', '>甲 \n>\n>丙乙\n'],
      ['甲乙\n丙 丁\n', { after: '丙' }, ['Shift+Enter'], '甲乙\n丙\n 丁\n', '戊', '甲乙\n丙\n戊 丁\n'],
      ['甲乙\n丙\n', { after: '乙' }, [' ', ' '], '甲乙 &#x20;\n丙\n', '戊', '甲乙  戊\n丙\n'],
      ['|甲 乙|丙|\n|-|-|\n|丁|戊|\n', { after: '乙' }, [' '], '|甲 乙 |丙|\n|-|-|\n|丁|戊|\n', '己', '|甲 乙 己|丙|\n|-|-|\n|丁|戊|\n'],
      ['|甲 乙|丙|\n|-|-|\n|丁|戊|\n', { before: '丁' }, [' '], '|甲 乙|丙|\n|-|-|\n| 丁|戊|\n', '己', '|甲 乙|丙|\n|-|-|\n| 己丁|戊|\n'],
      ['甲\n\n乙\n', { after: '甲' }, ['Enter', ' '], '甲\n\n\n\n乙\n', '丙', '甲\n\n 丙\n\n乙\n'],
      ['- 甲\n- 乙\n', { after: '甲' }, ['Enter', ' '], '- 甲\n- \n- 乙\n', '丙', '- 甲\n-  丙\n- 乙\n'],
      // A full-width space is text.
      ['甲\n\n乙\n', { after: '甲' }, ['Enter', '　', '　'], '甲\n\n　　\n\n乙\n', '丙', '甲\n\n　　丙\n\n乙\n'],
      ['甲\r\n\r\n乙 丙\r\n', { after: '乙' }, ['Enter'], '甲\r\n\r\n乙\r\n\r\n 丙\r\n', '丁', '甲\r\n\r\n乙\r\n\r\n丁 丙\r\n'],
      ['甲 **粗**\n', { after: '甲 ' }, ['Enter'], '甲 \n\n**粗**\n', '丙', '甲 \n\n丙**粗**\n'],
      ['甲\n', { before: '甲' }, [' ', '#', ' '], ' \\# 甲\n', '乙', ' \\# 乙甲\n'],
      // Spaces the file already had after a paragraph are not in the editor. They stay.
      ['甲  \n\n乙\n', { after: '甲' }, [], '', '丙', '甲丙  \n\n乙\n'],
    ],
    // List items that start with an empty paragraph.
    C: [
      ['* 甲\n  * 子\n', { after: '甲' }, ['Enter'], '* 甲\n* \n  * 子\n', '丁', '* 甲\n* 丁\n  * 子\n'],
      ['1. 甲\n   - 子\n2. 乙\n', { after: '甲' }, ['Enter'], '1. 甲\n2. \n   - 子\n3. 乙\n', '丁', '1. 甲\n2. 丁\n   - 子\n3. 乙\n'],
      ['- 甲\n  > 引\n- 乙\n', { after: '甲' }, ['Enter'], '- 甲\n- \n  > 引\n- 乙\n', '丁', '- 甲\n- 丁\n  > 引\n- 乙\n'],
      ['- 甲\n  ```\n  码\n  ```\n', { after: '甲' }, ['Enter'], '- 甲\n- \n  ```\n  码\n  ```\n', '丁', '- 甲\n- 丁\n  ```\n  码\n  ```\n'],
      ['- 甲\n\n  - 子\n\n- 乙\n', { after: '甲' }, ['Enter'], '- 甲\n\n- \n  - 子\n\n- 乙\n', '丁', '- 甲\n\n- 丁\n\n  - 子\n\n- 乙\n'],
      ['- 甲\n\n  续\n- 乙\n', { after: '甲' }, ['Enter'], '- 甲\n- <br />\n\n  续\n- 乙\n', '丁', '- 甲\n- 丁\n\n  续\n- 乙\n'],
      ['* 甲\n  * 子\n', { after: '甲' }, ['Backspace'], '* \n  * 子\n', '丁', '* 丁\n  * 子\n'],
      ['- [ ] 甲\n  - 子\n', { after: '甲' }, ['Enter'], '- [ ] 甲\n- [ ] <br />\n  - 子\n', '丁', '- [ ] 甲\n- [ ] 丁\n  - 子\n'],
      ['> - 甲\n>   - 子\n', { after: '甲' }, ['Enter'], '> - 甲\n> - \n>   - 子\n', '丁', '> - 甲\n> - 丁\n>   - 子\n'],
      ['- 外\n  - 甲\n    - 子\n', { after: '甲' }, ['Enter'], '- 外\n  - 甲\n  - \n    - 子\n', '丁', '- 外\n  - 甲\n  - 丁\n    - 子\n'],
      ['- 外\n  - 甲\n    - 子\n', { after: '甲' }, ['Backspace'], '- 外\n\n  - \n    - 子\n', '丁', '- 外\n  - 丁\n    - 子\n'],
      ['- 甲\n  - 子\n', { after: '甲' }, ['Enter', 'Enter'], '- 甲\n- \n- \n  - 子\n', '丁', '- 甲\n- \n- 丁\n  - 子\n'],
      ['- 甲\n  - 子\n\n\n\n乙\n', { after: '甲' }, ['Enter'], '- 甲\n- \n  - 子\n\n\n\n乙\n', '丁', '- 甲\n- 丁\n  - 子\n\n\n\n乙\n'],
      ['- > 引\n- 乙\n', { empty: 0 }, [], '', '丙', '- 丙\n  > 引\n- 乙\n'],
      ['1. ```bash\n   npm i\n   ```\n2. 乙\n', { empty: 0 }, [], '', '丙', '1. 丙\n   ```bash\n   npm i\n   ```\n2. 乙\n'],
      ['- - 子\n- 乙\n', { after: '子' }, [], '', '丙', '- - 子丙\n- 乙\n'],
    ],
    // Line breaks inside a table cell.
    D: [
      ['| a | b |\n| - | - |\n| 一 | 二 |\n\n丙\n丁\n', { before: '丙' }, ['Backspace'], '| a | b |\n| - | - |\n| 一 | 二丙<br />丁 |\n',
        '戊', '| a | b |\n| - | - |\n| 一 | 二戊丙<br />丁 |\n'],
      ['|a|b|\n|:-|-:|\n|一|二|\n\n丙\n丁  \n戊\n', { before: '丙' }, ['Backspace'], '|a|b|\n|:-|-:|\n|一|二丙<br />丁<br />戊|\n',
        '己', '|a|b|\n|:-|-:|\n|一|二己丙<br />丁<br />戊|\n'],
      ['> | a |\n> | - |\n> | 一 |\n>\n> 丙\n> 丁\n', { before: '丙' }, ['Backspace'], '> | a |\n> | - |\n> | 一丙<br />丁 |\n',
        '戊', '> | a |\n> | - |\n> | 一戊丙<br />丁 |\n'],
    ],
  };
  const rows = Object.entries(tables).flatMap(([table, list]) => list.map(row => [table, ...row] as const));

  /** The idle writer after every key, before and after typing, then undo step by step. Afterwards the
   * same keys in one go, saved at once. */
  it.concurrent.each(rows)('table %s: %j at %j with %j', (table, original, where, keys, afterKeys, typed, afterTyping) => withApp(async app => {
    const source = between(original);
    await app.open(source);
    await app.place(where);
    const steps = [await app.state()];
    expect(steps[0].text).toBe(source);
    // The first row of table A reads back as a protected block while its tag is broken.
    const broken = original.includes('<kbd>');
    for (const key of keys) { await app.press(key); steps.push(await app.state()); }
    if (keys.length) {
      expect(steps.at(-1)!.text).toBe(between(afterKeys));
      if (!broken) await app.reopens(between(afterKeys));
    }
    await app.press(typed);
    expect((await app.state()).text).toBe(between(afterTyping));
    if (!broken) await app.reopens(between(afterTyping));
    for (const step of steps.reverse()) expect(await app.undo()).toEqual(step);
    if (!keys.length) return;
    for (const key of keys) await app.press(key);
    await app.page.keyboard.press('Control+s');
    await app.page.waitForFunction(() => (window as any).fileApp.writes.length === 1);
    expect(await app.page.evaluate(() => (window as any).fileApp.writes[0].text)).toBe(between(afterKeys));
  }), 60000);

  // Section 5, 2: every key at every caret position of a small document, between sentinels.
  const HEAD = '* 首\n* 次\n\n中  \n行\n\n', TABLE = '|左|右|\n|:-|-:|\n|一|二|', TAIL = '\n\n' + TABLE + '\n\n+ 尾\n';
  const KEYS = ['Enter', 'Shift+Enter', 'Backspace', 'Delete', 'Tab', ' ', '*', '<', '字'];
  const small: [middle: string, positions: number][] = [
    ['甲 乙', 4],
    ['**粗 体** 后', 10],
    ['甲\\\n乙 丙', 6],
    ['- 甲\n  - 子', 4],
    ['- 甲 乙\n  - 子\n- 丙', 8],
    ['1. 甲\n   - 子\n2. 乙', 6],
    ['- 甲\n\n  续 段\n- 乙', 8],
    ['- [ ] 甲 乙\n- [x] 丙', 6],
    ['> 甲 乙\n>\n>\n>\n> 丙', 7],
    ['> - 甲\n>   - 子', 4],
    ['> [!NOTE]\n> 甲 乙\n>\n> - 丙\n>   - 丁', 8],
    ['| 甲 乙 | b |\n| - | - |\n| 丙 丁 | c |', 12],
    ['# 甲 乙', 4],
    ['甲 `码 字` 乙', 10],
    ['[链 接](http://a.b) 乙', 20],
    ['甲 <kbd>K</kbd> 乙', 17],
    ['- 甲\n  > 引 文\n- 乙', 8],
    ['<details>\n\n里 面\n\n</details>\n\n甲 乙\n\n\n\n丙', 7],
  ];
  it.concurrent.each(small)('keeps the sentinels around every key at every position of %j', (middle, count) => withApp(async app => {
    const source = HEAD + middle + TAIL, { page } = app;
    await app.open(source);
    const positions = await page.evaluate(() => {
      const h = (window as any).fileApp, view = h.surface.richView(), { doc } = view.state;
      // An item's number is only its place in the list (`label`).
      const plain = (node: any) => JSON.stringify(node.toJSON(), (key, value) => key === 'label' ? undefined : value);
      const opened = plain(doc);
      h.isOpened = () => plain(view.state.doc) === opened;
      const found: number[] = [];
      let from = 0, to = 0;
      doc.forEach((block: any, offset: number, index: number) => {
        // The middle part is between the second block and the last table.
        if (index === 1) from = offset + block.nodeSize;
        if (block.type.name === 'table') to = offset;
      });
      doc.nodesBetween(from, to, (node: any, pos: number) => {
        if (pos < from || !node.isTextblock) return true;
        for (let at = pos + 1; at <= pos + 1 + node.content.size; at++) found.push(at);
        return false;
      });
      return found;
    });
    expect(positions).toHaveLength(count);
    const failures: string[] = [];
    for (const pos of positions) for (const key of KEYS) {
      await page.evaluate(pos => (window as any).fileApp.select(pos), pos);
      if (key === '字') await page.keyboard.insertText(key);
      else await page.keyboard.press(key);
      const { text, undone, back } = await page.evaluate(async () => {
        const h = (window as any).fileApp, { surface } = h, text = surface.getMarkdown();
        // A new list item puts the caret where it was once more, in its first frame.
        const frame = () => new Promise(done => requestAnimationFrame(done));
        await frame();
        for (let step = 0; step < 4 && !h.isOpened(); step++) surface.format('undo');
        const undone = surface.getMarkdown();
        await frame();
        return { text, undone, back: h.isOpened() };
      });
      const kept = text.startsWith('* 首\n* 次\n\n') && text.endsWith('\n\n+ 尾\n') && text.includes(TABLE);
      if (!kept || undone !== source) failures.push(`${key} at ${pos}: ${JSON.stringify(kept ? undone : text)}`);
      if (!back) throw Error(`Undo did not reach the opened document: ${key} at ${pos}`);
    }
    expect(failures).toEqual([]);
  }), 120000);
});
