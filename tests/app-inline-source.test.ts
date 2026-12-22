import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Browser, Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { readFileSync } from 'node:fs';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';
import { currentFile, focusApp, openFileApp } from './app-files-fixture';

// Inline Markdown is source text in the rich document (src/inline-source.ts). Expected
// caret and marker behaviour is the official Typora record in docs/typora-acceptance.md.
describe('inline Markdown as source text through the real app', () => {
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

  const markdown = () => page.evaluate(() => (window as any).fileApp.surface.getMarkdown());
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  async function open(source: string, config: Record<string, unknown> = {}) {
    await openFileApp(page, baseURL, { files: { [currentFile]: source }, ...config });
    // focusApp would re-enter rich mode by itself; the document must open there on its own.
    expect(await page.evaluate(() => { const s = (window as any).fileApp.surface; return { mode: s.mode, reason: s.getSafetyReason() }; })).toEqual({ mode: 'rich', reason: null });
    await focusApp(page, 'rich');
    // ProseMirror undoes a jump to the document start for 200ms after focus (see
    // app-heading-keys.test.ts); none of these tests should race that window.
    await page.waitForFunction(() => Date.now() - (window as any).fileApp.surface.richView().input.lastFocus > 200);
  }
  /** Put the caret `offset` characters into the first occurrence of `text`. */
  const caret = (text: string, offset = 0, length = 0) => page.evaluate(({ text, offset, length }) => {
    const view = (window as any).fileApp.surface.richView(); let position: number | undefined;
    view.state.doc.descendants((node: any, pos: number) => { if (position === undefined && node.isText && node.text.includes(text)) position = pos + node.text.indexOf(text) + offset; });
    if (position === undefined) throw Error('Text not found: ' + text);
    const Selection = view.state.selection.constructor;
    view.dispatch(view.state.tr.setSelection(Selection.create(view.state.doc, position, position + length))); view.focus();
  }, { text, offset, length });
  /** The caret's block as source with `|` at the caret, the markers on screen, and the text on screen. */
  const look = () => page.evaluate(() => {
    const view = (window as any).fileApp.surface.richView(), $head = view.state.selection.$head, source = $head.parent.textContent;
    const block = view.domAtPos($head.start()).node as HTMLElement, element = (block.nodeType === 1 ? block : block.parentElement)!.closest('p,h1,h2,h3,h4,h5,h6') as HTMLElement;
    return {
      caret: source.slice(0, $head.parentOffset) + '|' + source.slice($head.parentOffset),
      shown: [...element.querySelectorAll('.md-marker:not(.md-hidden)')].map(node => node.textContent).join(' '),
      hidden: element.querySelectorAll('.md-marker.md-hidden').length,
      text: element.innerText,
    };
  });
  const model = (predicate: string) => page.waitForFunction(`(() => { const s = window.fileApp.surface.richView().state.selection; return ${predicate}; })()`);
  async function press(key: string, times = 1) {
    for (let index = 0; index < times; index++) {
      const before = await page.evaluate(() => (window as any).fileApp.surface.richView().state.selection.head);
      await page.keyboard.press(key);
      // The DOM caret moves first; wait for the editor model to follow it.
      await page.waitForFunction(before => (window as any).fileApp.surface.richView().state.selection.head !== before, before, { timeout: 3000 }).catch(() => {});
    }
    await settle();
  }
  const sample = '前文 **加粗文字** 中间 *斜体文字* 以及 `行内代码` 和 ~~删除线~~ 与 ==高亮== 结尾\n\n普通段落\n';

  it('shows formatted text with every marker hidden, without touching the document', async () => {
    await open(sample); await caret('普通段落');
    const result = await page.evaluate(() => {
      const h = (window as any).fileApp, root = document.querySelector('#rich-root')!, first = root.querySelector('p') as HTMLElement;
      const tags = ['strong', 'em', 'code', 'del', 'mark'].map(tag => first.querySelector(tag)?.textContent);
      return { tags, text: first.innerText, shown: first.querySelectorAll('.md-marker:not(.md-hidden)').length, hidden: first.querySelectorAll('.md-marker.md-hidden').length,
        weight: getComputedStyle(first.querySelector('strong')!).fontWeight, style: getComputedStyle(first.querySelector('em')!).fontStyle,
        dirty: h.session.dirty, markdown: h.surface.getMarkdown() };
    });
    expect(result).toMatchObject({ tags: ['加粗文字', '斜体文字', '行内代码', '删除线', '高亮'], shown: 0, hidden: 10, style: 'italic', dirty: false, markdown: sample });
    expect(result.text).toBe('前文 加粗文字 中间 斜体文字 以及 行内代码 和 删除线 与 高亮 结尾');
    expect(Number(result.weight)).toBeGreaterThanOrEqual(600);
  }, 30000);

  it('shows only the markers of the span the caret is in, and clicking never marks the document changed', async () => {
    await open(sample); await caret('普通段落');
    const point = await page.evaluate(() => { const rect = document.querySelector('#rich-root strong')!.getBoundingClientRect(); return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }; });
    await page.mouse.click(point.x, point.y); await model('s.$head.parent.textContent.startsWith("前文")'); await settle();
    const clicked = await look();
    expect(clicked.shown).toBe('** **'); expect(clicked.hidden).toBe(8); expect(clicked.caret).toMatch(/^前文 \*\*加粗?\|/);
    for (const [text, markers] of [['斜体文字', '* *'], ['行内代码', '` `'], ['删除线', '~~ ~~'], ['高亮', '== ==']] as const) {
      await caret(text, 1); await settle(); expect((await look()).shown).toBe(markers);
    }
    await caret('普通段落'); await settle();
    const state = await page.evaluate(() => { const h = (window as any).fileApp; return { dirty: h.session.dirty, writes: h.writes.length, title: document.title }; });
    expect(state).toMatchObject({ dirty: false, writes: 0 }); expect(state.title.startsWith('● ')).toBe(false);
    expect(await markdown()).toBe(sample);
  }, 30000);

  it('walks the caret through the markers exactly as Typora does', async () => {
    await open(sample); await caret('加粗文字', 2); await settle();
    const steps: string[] = [];
    for (let index = 0; index < 5; index++) { await press('ArrowRight'); const now = await look(); steps.push(now.caret.replace(/(中间).*$/, '$1') + ' / ' + (now.shown || '无')); }
    expect(steps).toEqual([
      '前文 **加粗文|字** 中间 / ** **',
      '前文 **加粗文字|** 中间 / ** **',
      '前文 **加粗文字*|* 中间 / ** **',
      '前文 **加粗文字**| 中间 / ** **',
      '前文 **加粗文字** |中间 / 无',
    ]);
  }, 30000);

  it.each([['ArrowRight', '前文', 0, 12], ['ArrowLeft', '中间', 2, 12], ['ArrowLeft', '结尾', 2, 10]] as const)('never swallows a %s press around hidden markers (from %s)', async (key, text, offset, count) => {
    await open(sample); await caret(text, offset); await settle();
    let previous = (await look()).caret; const stuck: string[] = [];
    for (let index = 0; index < count; index++) { await press(key); const now = (await look()).caret; if (now === previous) stuck.push(now); previous = now; }
    expect(stuck).toEqual([]);
  }, 30000);

  // Keys sent back to back, faster than key repeat: each press must still see the
  // markers the previous one brought on screen, or the caret jumps over them.
  it.each([[0, 'ArrowLeft'], [30, 'ArrowLeft'], [0, 'ArrowRight'], [30, 'ArrowRight']] as const)('does not skip markers when arrow keys arrive %ims apart (%s)', async (gap, key) => {
    await open(sample); await caret(key === 'ArrowLeft' ? ' 中间' : '前文', key === 'ArrowLeft' ? 1 : 2); await settle();
    const expected = key === 'ArrowLeft'
      ? ['前文 **加粗文字**| 中间', '前文 **加粗文字*|* 中间', '前文 **加粗文字|** 中间', '前文 **加粗文|字** 中间']
      : ['前文 |**加粗文字** 中间', '前文 *|*加粗文字** 中间', '前文 **|加粗文字** 中间', '前文 **加|粗文字** 中间'];
    for (let count = 1; count <= expected.length; count++) {
      await caret(key === 'ArrowLeft' ? ' 中间' : '前文', key === 'ArrowLeft' ? 1 : 2); await settle();
      for (let index = 0; index < count; index++) { await page.keyboard.down(key); await page.keyboard.up(key); if (gap) await page.waitForTimeout(gap); }
      await page.waitForTimeout(150); await settle();
      expect((await look()).caret.replace(/(中间).*$/, '$1'), `${count} presses`).toBe(expected[count - 1]);
    }
  }, 30000);

  it('re-renders at once when a marker is edited, and undo restores it after the caret has left', async () => {
    await open(sample); await caret('加粗文字**', 5); await settle();
    expect((await look()).caret).toContain('加粗文字*|*');
    await page.keyboard.press('Backspace'); await page.waitForFunction(() => (window as any).fileApp.surface.getMarkdown().includes('**加粗文字* 中间'));
    await settle();
    const edited = await page.evaluate(() => { const first = document.querySelector('#rich-root p')!; return { strong: first.querySelectorAll('strong').length, em: first.querySelector('em')?.textContent }; });
    expect(edited).toEqual({ strong: 0, em: '加粗文字' });
    await caret('普通段落', 2); await settle();
    expect(await page.evaluate(() => (document.querySelector('#rich-root p') as HTMLElement).innerText)).toContain('前文 *加粗文字 中间');
    await page.keyboard.press('Control+z'); await page.waitForFunction(sample => (window as any).fileApp.surface.getMarkdown() === sample, sample); await settle();
    const restored = await look();
    expect(restored.caret).toContain('加粗文字*|*'); expect(restored.shown).toBe('** **');
    expect(await page.evaluate(() => document.querySelector('#rich-root p strong')?.textContent)).toBe('加粗文字');
  }, 30000);

  it('turns typed markers into formatting as the closing one arrives', async () => {
    await open('普通文字\n'); await caret('普通文字', 2);
    for (const [typed, strong] of [['*', 0], ['*', 0], ['粗', 0], ['*', 0], ['*', 1]] as const) {
      await page.keyboard.insertText(typed); await settle();
      expect(await page.locator('#rich-root p strong').count()).toBe(strong);
    }
    expect(await markdown()).toBe('普通**粗**文字\n');
    expect(await page.locator('#rich-root p strong').textContent()).toBe('粗');
    await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
    await page.waitForFunction(() => !(window as any).fileApp.surface.getMarkdown().includes('**粗**'));
  }, 30000);

  it('types and deletes inside a span as plain text, undoable after leaving', async () => {
    await open(sample); await caret('加粗文字', 2);
    await page.keyboard.insertText('新'); await settle();
    expect(await markdown()).toBe(sample.replace('加粗文字', '加粗新文字'));
    expect(await page.locator('#rich-root p strong').first().textContent()).toBe('加粗新文字');
    await caret('普通段落'); await page.keyboard.press('Control+z');
    await page.waitForFunction(sample => (window as any).fileApp.surface.getMarkdown() === sample, sample);
  }, 30000);

  for (const eol of ['\n', '\r\n']) for (const bom of [false, true]) {
    it(`keeps every original spelling byte for byte while another paragraph is edited (${JSON.stringify(eol)}, BOM=${bom})`, async () => {
      const lines = [
        '待改正文', '',
        '__下划线加粗__ 和 _下划线斜体_ 与 ~单波浪~', '',
        '转义 \\*不是斜体\\*、\\_、\\[括号\\] 和 \\\\ 反斜杠', '',
        '``含`反引号`` 与 `` ` `` 及 实体 &amp; &lt; &copy; &#x4E2D;', '',
        'a*b 与 2*3*4，未闭合 **加粗 和 孤立 * 星号', '',
        '**跨行', '加粗** 之后', '',
        '> *引用里', '> 跨行斜体* 结束', '',
        '- 项目 **粗**', '  续行 ~~删~~ 与 `码`', '',
        '## 标题 **粗** 与 `码` \\#', '',
        '[**粗链接**](https://example.com "标题") 与 <https://example.org>', '',
        '| 列 | 值 |', '| --- | --- |', '| ==亮== a \\| b | `x\\|y` 与 **粗** |', '',
        '尾段 ==高亮 **内粗**== 结束', '',
      ];
      const original = lines.join(eol);
      await open(original, { bom }); await caret('待改正文');
      await page.keyboard.insertText('新'); await settle();
      await page.keyboard.press('Control+s'); await page.waitForFunction(() => (window as any).fileApp.writes.length === 1);
      const write = await page.evaluate(() => (window as any).fileApp.writes[0]);
      // Rich mode hands the native writer LF text plus the file's newline kind.
      expect(write.text.replace(/\r\n/g, '\n')).toBe(('新' + original).replace(/\r\n/g, '\n'));
      expect(write.bom).toBe(bom); expect(write.newline).toBe(eol === '\r\n' ? 'crlf' : 'lf');
      // And nothing about the untouched document is lost on the way back in.
      await page.keyboard.press('Control+z'); await page.waitForFunction(original => (window as any).fileApp.surface.getMarkdown() === original, original);
    }, 30000);
  }

  it.each(['\n', '\r\n'])('opens the manual acceptance sample, saves it unchanged, and keeps the rest exact after an edit (%j)', async eol => {
    const original = readFileSync(new URL('../examples/inline-source.md', import.meta.url), 'utf8').replace(/\r?\n/g, eol);
    await open(original);
    expect(await page.evaluate(() => { const s = (window as any).fileApp.surface; return { mode: s.mode, reason: s.getSafetyReason(), notice: s.getRichNotice() }; })).toEqual({ mode: 'rich', reason: null, notice: null });
    await page.keyboard.press('Control+s'); await page.waitForFunction(() => (window as any).fileApp.writes.length === 1);
    expect(await page.evaluate(() => (window as any).fileApp.writes[0].text)).toBe(original);
    await caret('前文'); await page.keyboard.insertText('新'); await settle();
    await page.keyboard.press('Control+s'); await page.waitForFunction(() => (window as any).fileApp.writes.length === 2);
    expect((await page.evaluate(() => (window as any).fileApp.writes[1].text)).replace(/\r\n/g, '\n')).toBe(original.replace('前文 **加粗文字**', '新前文 **加粗文字**').replace(/\r\n/g, '\n'));
  }, 30000);

  // Found while accepting this work in the real window; both were already wrong in 0.4.0.
  it('opens a CRLF document with soft line breaks in rich mode and saves the edit with its newline kind', async () => {
    const original = '第一行\r\n第二行 **加粗\r\n跨行** 后\r\n\r\n> 引用\r\n> 续行\r\n';
    await open(original); await caret('第一行'); await page.keyboard.insertText('新'); await settle();
    await page.keyboard.press('Control+s'); await page.waitForFunction(() => (window as any).fileApp.writes.length === 1);
    const write = await page.evaluate(() => (window as any).fileApp.writes[0]);
    expect(write.newline).toBe('crlf'); expect(write.text.replace(/\r\n/g, '\n')).toBe(('新' + original).replace(/\r\n/g, '\n'));
  }, 30000);

  it('keeps a document that cannot round-trip in source protection when the mode is toggled', async () => {
    await openFileApp(page, baseURL, { files: { [currentFile]: '[文字][引用]\n\n[引用]: https://example.com\n' } });
    const state = () => page.evaluate(() => { const s = (window as any).fileApp.surface; return { mode: s.mode, protected: !!s.getSafetyReason() }; });
    expect(await state()).toEqual({ mode: 'source', protected: true });
    await page.evaluate(async () => { const s = (window as any).fileApp.surface; await s.setMode('rich'); });
    expect(await state()).toEqual({ mode: 'source', protected: true });
    await page.evaluate(async () => { const s = (window as any).fileApp.surface; await s.setMode('source'); await s.setMode('rich'); });
    expect(await state()).toEqual({ mode: 'source', protected: true });
  }, 30000);

  it('renders escapes and entities as the characters they stand for, and their source at the caret', async () => {
    await open('转义 \\*星号\\* 与 实体 &amp; 和 &lt;标签&gt; 尾\n\n普通段落\n'); await caret('普通段落'); await settle();
    const first = () => page.evaluate(() => (document.querySelector('#rich-root p') as HTMLElement).innerText);
    expect(await first()).toBe('转义 *星号* 与 实体 & 和 <标签> 尾');
    await caret('&amp;', 2); await settle(); expect(await first()).toBe('转义 *星号* 与 实体 &amp; 和 <标签> 尾');
    await caret('\\*星号', 1); await settle(); expect(await first()).toBe('转义 \\*星号* 与 实体 & 和 <标签> 尾');
    expect(await page.evaluate(() => (window as any).fileApp.session.dirty)).toBe(false);
  }, 30000);

  it('escapes typed text only where it would otherwise start another block', async () => {
    await open('第一行\n第二行\n\n段落\n'); await caret('第二行');
    await page.keyboard.insertText('# 不是标题 '); await caret('段落');
    await page.evaluate(() => { const view = (window as any).fileApp.surface.richView(); view.dispatch(view.state.tr.insertText('1. 不是列表 ')); });
    const saved = await markdown();
    expect(saved).toBe('第一行\n\\# 不是标题 第二行\n\n1\\. 不是列表 段落\n');
    // Reopening gives the same two paragraphs, with the escapes out of sight.
    await page.evaluate(async saved => { await (window as any).fileApp.surface.load(saved); }, saved);
    const reopened = await page.evaluate(() => ({ blocks: [...document.querySelectorAll('#rich-root .ProseMirror > :not(.prosemirror-virtual-cursor):not(.ProseMirror-widget)')].map(node => node.tagName), text: [...document.querySelectorAll('#rich-root p')].map(node => (node as HTMLElement).innerText) }));
    expect(reopened.blocks.filter(tag => tag !== 'P')).toEqual([]);
    expect(reopened.text.slice(0, 2)).toEqual(['第一行\n# 不是标题 第二行', '1. 不是列表 段落']);
  }, 30000);

  it('keeps a pipe typed in a table cell inside that cell', async () => {
    const table = '| 甲 | 乙 |\n| --- | --- |\n| 一 | 二 |\n';
    await open(table); await caret('一', 1);
    await page.keyboard.insertText('|竖线'); await settle();
    const saved = await markdown();
    expect(saved).toContain('一\\|竖线');
    await page.evaluate(async saved => { await (window as any).fileApp.surface.load(saved); }, saved);
    expect(await page.evaluate(() => [...document.querySelectorAll('#rich-root tr')].map(row => row.querySelectorAll('th,td').length))).toEqual([2, 2]);
  }, 30000);

  it('writes pasted rich text as Markdown source', async () => {
    await open('开头\n'); await caret('开头', 2);
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/html', '<p>甲<b>粗</b>乙<i>斜</i>丙<code>码</code>丁<del>删</del></p>'); data.setData('text/plain', '甲粗乙斜丙码丁删');
      document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.waitForFunction(() => (window as any).fileApp.surface.getMarkdown().includes('甲'));
    expect(await markdown()).toBe('开头甲**粗**乙*斜*丙`码`丁~~删~~\n');
    expect(await page.evaluate(() => JSON.stringify((window as any).fileApp.surface.richView().state.doc.toJSON()).includes('"marks"'))).toBe(false);
    await page.keyboard.press('Control+z'); await page.waitForFunction(() => (window as any).fileApp.surface.getMarkdown() === '开头\n');
  }, 30000);

  it('adds and removes markers around the selection with the formatting shortcuts', async () => {
    await open('甲乙丙丁\n'); await caret('乙丙', 0, 2);
    const selected = () => page.evaluate(() => { const s = (window as any).fileApp.surface.richView().state; return s.doc.textBetween(s.selection.from, s.selection.to); });
    const step = async (key: string, expected: string) => { await page.keyboard.press(key); await page.waitForFunction(expected => (window as any).fileApp.surface.getMarkdown() === expected, expected, { timeout: 3000 }).catch(() => {}); expect(await markdown()).toBe(expected); };
    await step('Control+b', '甲**乙丙**丁\n'); expect(await selected()).toBe('乙丙');
    expect(await page.locator('#rich-root p strong').textContent()).toBe('乙丙');
    await step('Control+i', '甲***乙丙***丁\n'); expect(await selected()).toBe('乙丙');
    await step('Control+b', '甲*乙丙*丁\n'); await step('Control+i', '甲乙丙丁\n'); expect(await selected()).toBe('乙丙');
    await step('Control+Shift+x', '甲~~乙丙~~丁\n'); await step('Control+Shift+x', '甲乙丙丁\n');
    for (const [action, expected] of [['code', '甲`乙丙`丁\n'], ['code', '甲乙丙丁\n'], ['highlight', '甲==乙丙==丁\n'], ['highlight', '甲乙丙丁\n']] as const) {
      await page.evaluate(action => (window as any).fileApp.surface.format(action), action); expect(await markdown()).toBe(expected);
    }
    // One undo step per command.
    await page.keyboard.press('Control+z'); await page.waitForFunction(() => (window as any).fileApp.surface.getMarkdown() === '甲==乙丙==丁\n');
  }, 30000);

  it('opens an empty pair at the caret, keeps markers tight to the words, and unwraps from inside', async () => {
    await open('甲 乙丙 丁\n'); await caret('丁', 1);
    await page.keyboard.press('Control+b'); await page.waitForFunction(() => (window as any).fileApp.surface.getMarkdown() === '甲 乙丙 丁****\n');
    expect((await look()).caret).toBe('甲 乙丙 丁**|**');
    await page.keyboard.insertText('粗'); await settle();
    expect(await markdown()).toBe('甲 乙丙 丁**粗**\n'); expect(await page.locator('#rich-root p strong').textContent()).toBe('粗');
    await page.keyboard.press('Control+b'); await page.waitForFunction(() => (window as any).fileApp.surface.getMarkdown() === '甲 乙丙 丁粗\n');
    await caret(' 乙丙 ', 0, 4); await page.keyboard.press('Control+i');
    await page.waitForFunction(() => (window as any).fileApp.surface.getMarkdown() === '甲 *乙丙* 丁粗\n');
    expect(await page.locator('#rich-root p em').textContent()).toBe('乙丙');
  }, 30000);

  it('ignores a formatting shortcut while an IME composition is open', async () => {
    await open('甲乙丙\n'); await caret('乙', 0, 1);
    const prevented = await page.evaluate(() => {
      document.activeElement!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const event = new KeyboardEvent('keydown', { key: 'b', code: 'KeyB', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(event); return event.defaultPrevented;
    });
    expect(prevented).toBe(false); expect(await markdown()).toBe('甲乙丙\n');
  }, 30000);

  it('keeps both halves formatted when Enter splits formatted text', async () => {
    await open('前 **加粗*斜体*文字** 后\n'); await caret('斜体', 1);
    await page.keyboard.press('Enter'); await page.waitForFunction(() => (window as any).fileApp.surface.getMarkdown().includes('\n\n'));
    expect(await markdown()).toBe('前 **加粗*斜***\n\n***体*文字** 后\n');
    const rendered = await page.evaluate(() => [...document.querySelectorAll('#rich-root p')].map(node => [...node.querySelectorAll('strong')].map(strong => strong.textContent).join('')));
    expect(rendered.slice(0, 2)).toEqual(['加粗*斜*', '*体*文字']);
    // Enter at the edge of a span, or in plain text, adds nothing but the blank line of the new
    // empty paragraph (work order 17).
    await caret('后', 1); await page.keyboard.press('Enter'); await settle();
    expect(await markdown()).toBe('前 **加粗*斜***\n\n***体*文字** 后\n\n');
  }, 30000);

  it('turns typed link syntax into a link, but not inside code or after a backslash', async () => {
    await open('见\n'); await caret('见', 1);
    await page.keyboard.type('[文档](https://example.com "标题")'); await settle();
    expect(await markdown()).toBe('见[文档](https://example.com "标题")\n');
    expect(await page.evaluate(() => { const link = document.querySelector('#rich-root p a') as HTMLAnchorElement | null; return link && { text: link.textContent, href: link.getAttribute('href'), title: link.getAttribute('title') }; })).toEqual({ text: '文档', href: 'https://example.com', title: '标题' });
    await page.keyboard.type(' <https://example.org>'); await settle();
    expect(await markdown()).toBe('见[文档](https://example.com "标题") <https://example.org>\n');
    expect(await page.locator('#rich-root p a').count()).toBe(2);
    await page.evaluate(async () => { await (window as any).fileApp.surface.load('`码`\n'); }); await caret('码', 1);
    await page.keyboard.type('[a](b)'); await settle();
    expect(await markdown()).toBe('`码[a](b)`\n'); expect(await page.locator('#rich-root p a').count()).toBe(0);
  }, 30000);

  // Chromium's own IME pipeline, driven through the debugging protocol. It produces real
  // composition events and DOM edits, but it is not a real input method.
  it.each([['inside a span', '加粗文字', 2, '前文 **加粗中文文字**'], ['right after the opening marker', '加粗文字', 0, '前文 **中文加粗文字**'], ['right after the closing marker', ' 中间', 0, '前文 **加粗文字**中文 中间']] as const)('composes %s without disturbing markers or text', async (_name, text, offset, expected) => {
    await open(sample); await caret(text, offset); await settle();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 }); await settle();
    await cdp.send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 }); await settle();
    const during = await page.evaluate(() => {
      const view = (window as any).fileApp.surface.richView(), selection = document.getSelection()!;
      return { composing: view.composing, text: view.state.selection.$head.parent.textContent, anchor: !!selection.anchorNode };
    });
    // The composing letters are in the document at the caret and nowhere else. (Right
    // after a marker they are drawn grey until committed; that is a known cosmetic gap.)
    expect(during.composing).toBe(true); expect(during.text).toContain(expected.replace('中文', 'zhongwen'));
    await cdp.send('Input.insertText', { text: '中文' });
    await page.waitForFunction(expected => (window as any).fileApp.surface.getMarkdown().startsWith(expected), expected);
    await page.waitForFunction(() => !(window as any).fileApp.surface.richView().composing); await page.waitForTimeout(120); await settle();
    const after = await look();
    expect(after.caret.replace(/\|/, '')).toContain(expected);
    expect(await page.evaluate(() => document.querySelector('#rich-root p strong')?.textContent)).toBe(expected.includes('加粗中文文字') ? '加粗中文文字' : expected.includes('中文加粗文字') ? '中文加粗文字' : '加粗文字');
    // One undo removes the composed word.
    await page.keyboard.press('Control+z'); await page.waitForFunction(sample => (window as any).fileApp.surface.getMarkdown() === sample, sample);
  }, 30000);

  it.each(['\n', '\r\n'])('edits plain extensions and retains the rest of the file byte for byte (%j)', async eol => {
    const spellings = '[[a]]、![[a]]、[[a|b]]、{.note}、{#para} ^abc123';
    const original = ['开头', '', '段落' + spellings, '', '> 引用' + spellings, '', '* 列项' + spellings,
      '', '| 表头 |', '| :------ |', '|  单元格' + spellings.replace('|', '\\|') + '  |',
      '', '::: warning', '容器甲', ':::', '', '::: note', '', '容器乙', '', ':::'].join(eol);
    await open(original);
    expect(await page.locator('pre[data-croquill-raw]').count()).toBe(0);
    expect(await markdown()).toBe(original);
    let expected = original;
    for (const word of ['段落', '引用', '列项', '单元格', '容器甲', '容器乙']) {
      await caret(word, 1); await page.keyboard.insertText('改');
      expected = expected.replace(word, word[0] + '改' + word.slice(1));
      expect(await markdown()).toBe(expected);
    }
  });

  it('shows attributes in the active heading, excludes them from navigation and counts, and deletes a whole boundary', async () => {
    const original = '正文 {.note}\n\n[TOC]\n\n## 甲 {#mid} 乙 {#a .b}\n\n丙 {.cls}\n---\n\n- # 列内 {#id}\n\n末尾 {key=value}\n';
    await open(original);
    const root = page.locator('#rich-root');
    const headings = root.locator('h2');
    expect(await headings.allInnerTexts()).toEqual(['甲  乙', '丙']);
    expect(await root.locator('li h1').innerText()).toBe('列内');
    expect(await root.locator('p .md-hidden').count()).toBe(0);
    expect(await root.locator('[data-croquill-toc] button').allTextContents()).toEqual(['甲  乙', '丙']);
    await page.evaluate(() => { const h = (window as any).fileApp; h.updateStats(); h.setSidebarTab('outline'); });
    expect(await page.locator('#outline button').allTextContents()).toEqual(['甲  乙', '丙']);
    const count = await page.locator('#word-count').innerText();
    await caret('乙'); expect(await headings.allInnerTexts()).toEqual(['甲 {#mid} 乙 {#a .b}', '丙']);
    await caret('{#mid}', 0); await page.keyboard.press('Delete');
    expect(await markdown()).toBe(original.replace('{#mid}', ''));
    await caret('{#a .b}', 7); await page.keyboard.press('Backspace');
    expect(await markdown()).toBe(original.replace('{#mid}', '').replace(' {#a .b}', ''));
    await caret('丙', 1); await page.keyboard.type(' {#x}'); await settle();
    expect(await headings.nth(1).locator('.md-marker:not(.md-hidden)').allTextContents()).toEqual(['{#x}', ' {.cls}']);
    await caret('正文');
    expect(await headings.nth(1).locator('.md-hidden').count()).toBe(2);
    await page.evaluate(() => (window as any).fileApp.updateStats());
    expect(await page.locator('#word-count').innerText()).toBe(count);
  });

  it('keeps heading attributes stable during composition and leaves other braces visible', async () => {
    await open('# 甲 {key=value} {#中文}\n\n正文\n');
    await caret('甲', 1);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    expect(await look()).toMatchObject({ shown: ' {#中文}', hidden: 0 });
    await cdp.send('Input.insertText', { text: '中' });
    await caret('正文'); expect(await page.locator('#rich-root h1').innerText()).toBe('甲中 {key=value}');
    expect(await markdown()).toBe('# 甲中 {key=value} {#中文}\n\n正文\n');
  });

  it.each(['- # 标题甲\n- 第二项', '3. ## 标题甲\n\n4. 第二项', '* ### 标题甲\n  下方正文', '+ # 标题甲',
    '- 父项\n  - ## 标题甲'])('edits a list heading in its original item: %s', async source => {
    const original = source.replaceAll('\n', '\r\n');
    await open(original);
    expect(await markdown()).toBe(original);
    const level = /#+/.exec(source)![0].length;
    expect(await page.locator('#rich-root li h' + level).innerText()).toBe('标题甲');
    await caret('标题甲', 2); await page.keyboard.insertText('中');
    expect(await markdown()).toBe(original.replace('标题甲', '标题中甲'));
  });

  it('retains both edits made before the next save in a loose, nonsequential ordered list', async () => {
    const original = '8) # 甲乙\r\n\r\n13) ## 丙丁';
    await open(original); await caret('甲乙', 1); await page.keyboard.insertText('一');
    await caret('丙丁', 1); await page.keyboard.insertText('二');
    expect(await markdown()).toBe('8) # 甲一乙\r\n\r\n13) ## 丙二丁');
  });

  it('keeps paragraph list-item indent, outdent, split and empty-item exit', async () => {
    await open('- 第一项\n- 第二项\n'); await caret('第二项', 3);
    await page.keyboard.press('Tab');
    expect(await page.locator('#rich-root li li p').innerText()).toBe('第二项');
    await page.keyboard.press('Shift+Tab');
    expect(await page.locator('#rich-root li li').count()).toBe(0);
    await page.keyboard.press('Enter'); expect(await page.locator('#rich-root li').count()).toBe(3);
    await page.keyboard.press('Enter'); await page.keyboard.insertText('列表外');
    expect(await page.locator('#rich-root li').count()).toBe(2);
    expect(await page.locator('.ProseMirror > ul + p').innerText()).toBe('列表外');
    expect(await markdown()).toMatch(/^- 第一项\n- 第二项\n\n列表外\n/);
  });

  it('moves through expanded attribute text with arrows, Home and End', async () => {
    await open('开头\n\n## 标题 {#id}\n\n结尾\n');
    await caret('标题'); await press('End'); expect((await look()).caret).toBe('标题 {#id}|');
    await press('ArrowLeft'); expect((await look()).caret).toBe('标题 {#id|}');
    await press('ArrowRight'); expect((await look()).caret).toBe('标题 {#id}|');
    await press('Home'); expect((await look()).caret).toBe('|标题 {#id}');
    await caret('结尾'); expect(await page.locator('#rich-root h2').innerText()).toBe('标题');
  });

  it('keeps list heading commands and Enter inside the same item', async () => {
    await open('* # 标题甲\n'); await caret('标题甲', 3);
    await page.keyboard.press('Control+2'); expect(await page.locator('#rich-root li h2').innerText()).toBe('标题甲');
    expect(await markdown()).toBe('* ## 标题甲\n');
    await page.keyboard.press('Control+0'); expect(await page.locator('#rich-root li p').innerText()).toBe('标题甲');
    expect(await markdown()).toBe('* 标题甲\n');
    await caret('标题甲'); await page.keyboard.type('# '); expect(await page.locator('#rich-root li h1').innerText()).toBe('标题甲');
    await page.keyboard.press('Backspace'); expect(await page.locator('#rich-root li p').innerText()).toBe('标题甲');
    await page.keyboard.press('Control+='); expect(await page.locator('#rich-root li h6').innerText()).toBe('标题甲');
    await caret('标题甲', 3); await page.keyboard.press('Enter'); await page.keyboard.insertText('同项正文');
    expect(await page.locator('#rich-root li').count()).toBe(1);
    expect(await page.locator('#rich-root li p').innerText()).toBe('同项正文');
    expect(await markdown()).not.toContain('<br');
  });

  it('keeps the table of contents and outline free of marker characters', async () => {
    await open('[TOC]\n\n## 标题 **粗** 与 `码` \\*\n\n正文\n'); await caret('正文'); await settle();
    expect(await page.locator('[data-croquill-toc] button').allTextContents()).toEqual(['标题 粗 与 码 *']);
    await page.evaluate(() => { const h = (window as any).fileApp; h.updateStats(); h.setSidebarTab('outline'); });
    expect(await page.locator('#outline button').allTextContents()).toEqual(['标题 粗 与 码 *']);
  }, 30000);
});
