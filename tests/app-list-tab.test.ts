import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Browser, Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';
import { currentFile, focusApp, openFileApp } from './app-files-fixture';

// Work order 16: Shift+Enter that leaves an empty line splits the paragraph, unordered lists keep
// their bullets, and Tab / Shift+Tab renumber both list levels. Expected values come from
// official Typora 1.14.15 (docs/typora-acceptance.md, 2026-12-12).
describe('Shift+Enter blank lines, list markers and Tab numbering through the real app', () => {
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

  const text = () => page.evaluate(() => (window as any).fileApp.surface.getMarkdown());
  const caret = () => page.evaluate(() => {
    const { $from } = (window as any).fileApp.surface.richView().state.selection;
    return { block: $from.parent.type.name, text: $from.parent.textContent, offset: $from.parentOffset, pos: $from.pos };
  });
  const docJson = () => page.evaluate(() => JSON.stringify((window as any).fileApp.surface.richView().state.doc.toJSON()));
  const waitAutoSerialize = () => page.waitForFunction(() => {
    const s = (window as any).fileApp.surface;
    return s.richTimer === undefined && !!s.richSnapshot?.eq(s.richView().state.doc);
  }, undefined, { timeout: 5000 });
  /** The structure check the writer uses: reopened Markdown against the editor document. */
  const reopensAsEditor = (markdown: string) => page.evaluate(markdown => {
    const surface = (window as any).fileApp.surface;
    const parsed = surface.crepe.editor.action((ctx: any) => ctx.get('parser')(markdown.replace(/^﻿/, '')));
    return (window as any).matchesRichDocument(parsed, surface.richView().state.doc);
  }, markdown);
  /** End the current undo group, so keys pressed in quick succession undo one by one. */
  const closeHistory = () => page.evaluate(() => {
    const view = (window as any).fileApp.surface.richView();
    view.dispatch(view.state.tr.setMeta('closeHistory$', true));
  });

  async function openAt(source: string, needle: string, atStart = false): Promise<number> {
    await openFileApp(page, baseURL, { files: { [currentFile]: source } });
    await page.addScriptTag({ type: 'module', content: "import { matchesRichDocument } from '/src/untouched-source.ts'; window.matchesRichDocument = matchesRichDocument;" });
    await page.waitForFunction(() => 'matchesRichDocument' in window);
    await focusApp(page, 'rich');
    await page.waitForFunction(() => Date.now() - (window as any).fileApp.surface.richView().input.lastFocus > 200);
    return page.evaluate(({ needle, atStart }) => {
      const v = (window as any).fileApp.surface.richView();
      let pos: number | undefined;
      v.state.doc.descendants((node: any, at: number) => {
        if (pos !== undefined || node.type.name !== 'paragraph') return pos === undefined;
        node.descendants((child: any, offset: number) => {
          if (pos !== undefined || !child.isText) return;
          const hit = child.text.indexOf(needle);
          if (hit >= 0) pos = at + 1 + offset + hit + (atStart ? 0 : needle.length);
        });
        return false;
      });
      if (pos === undefined) throw Error('Missing text: ' + needle);
      v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.create(v.state.doc, pos)));
      v.focus();
      return pos;
    }, { needle, atStart });
  }

  interface Moments {
    original: string; keys: string[]; afterKey: string; typed: string; afterType: string;
    caretAfter?: { text: string; offset: number };
  }

  /** The keys, then idle serialization; one Ctrl+Z goes back to the text and caret before the
   * last key (the original for a single key); the last key again, then typing. */
  async function assertMoments({ original, keys, afterKey, typed, afterType, caretAfter }: Moments, initialPos: number) {
    for (const key of keys.slice(0, -1)) await page.keyboard.press(key);
    await waitAutoSerialize();
    const before = { text: await text(), pos: (await caret()).pos };
    if (keys.length === 1) expect(before).toEqual({ text: original, pos: initialPos });
    await closeHistory();
    await page.keyboard.press(keys.at(-1)!);
    await waitAutoSerialize();
    expect(await text()).toBe(afterKey);
    expect(await reopensAsEditor(afterKey)).toBe(true);
    if (caretAfter) {
      const { block, text: blockText, offset } = await caret();
      expect({ block, text: blockText, offset }).toEqual({ block: 'paragraph', ...caretAfter });
    }

    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await text()).toBe(before.text);
    expect((await caret()).pos).toBe(before.pos);

    await page.keyboard.press(keys.at(-1)!);
    await waitAutoSerialize();
    expect(await text()).toBe(afterKey);
    if (typed) {
      await page.keyboard.insertText(typed);
      await waitAutoSerialize();
      expect(await text()).toBe(afterType);
    }
    if (original.includes('\r\n')) expect(await text()).not.toMatch(/(^|[^\r])\n/);
  }

  // Section 4 A: [original, needle, caret at the needle's start, keys, after the keys, caret after, typed, after typing].
  const splitCases: [string, string, boolean, string[], string, [string, number], string, string][] = [
    // The first press at the end writes a trailing `<br />` (unchanged); the second splits, as Enter after "甲" does.
    ['甲\n', '甲', false, ['Shift+Enter', 'Shift+Enter'], '甲\n', ['', 0], '乙', '甲\n\n乙\n'],
    ['甲\n乙\n', '甲', false, ['Shift+Enter'], '甲\n\n乙\n', ['乙', 0], '丙', '甲\n\n丙乙\n'],
    ['甲\n乙\n', '乙', true, ['Shift+Enter'], '甲\n\n乙\n', ['乙', 0], '丙', '甲\n\n丙乙\n'],
    ['甲\n乙\n丙\n', '乙', false, ['Shift+Enter'], '甲\n乙\n\n丙\n', ['丙', 0], '', ''],
    ['>甲\n', '甲', false, ['Shift+Enter', 'Shift+Enter'], '>甲\n>\n><br />\n', ['', 0], '乙', '>甲\n>\n>乙\n'],
    ['>甲\n>乙\n', '甲', false, ['Shift+Enter'], '>甲\n>\n>乙\n', ['乙', 0], '丙', '>甲\n>\n>丙乙\n'],
    ['>>甲\n>>乙\n', '甲', false, ['Shift+Enter'], '>>甲\n>>\n>>乙\n', ['乙', 0], '丙', '>>甲\n>>\n>>丙乙\n'],
    ['> 甲\n> 乙\n', '甲', false, ['Shift+Enter'], '> 甲\n>\n> 乙\n', ['乙', 0], '丙', '> 甲\n>\n> 丙乙\n'],
    ['> [!NOTE]\n>甲\n>乙\n', '甲', false, ['Shift+Enter'], '> [!NOTE]\n>甲\n>\n>乙\n', ['乙', 0], '丙', '> [!NOTE]\n>甲\n>\n>丙乙\n'],
    ['甲  \n乙\n', '甲', false, ['Shift+Enter'], '甲\n\n乙\n', ['乙', 0], '丙', '甲\n\n丙乙\n'],
    ['甲<br>\n乙\n', '乙', true, ['Shift+Enter'], '甲\n\n乙\n', ['乙', 0], '', ''],
    ['甲\r\n乙\r\n', '甲', false, ['Shift+Enter'], '甲\r\n\r\n乙\r\n', ['乙', 0], '', ''],
  ];

  it.each(splitCases)('splits instead of leaving an empty line: %j %j', async (original, needle, atStart, keys, afterKey, [caretText, offset], typed, afterType) => {
    const pos = await openAt(original, needle, atStart);
    await assertMoments({ original, keys, afterKey, typed, afterType, caretAfter: { text: caretText, offset } }, pos);
  }, 30000);

  it.each(['甲\n', '>甲\n'])('makes the second Shift+Enter at the end the same as Enter: %j', async original => {
    await openAt(original, '甲');
    await page.keyboard.press('Enter');
    await waitAutoSerialize();
    const enter = { text: await text(), doc: await docJson(), caret: await caret() };
    await openAt(original, '甲');
    await page.keyboard.press('Shift+Enter');
    await waitAutoSerialize();
    expect(await text()).toBe(original.replace('甲', '甲<br />'));
    await page.keyboard.press('Shift+Enter');
    await waitAutoSerialize();
    expect({ text: await text(), doc: await docJson(), caret: await caret() }).toEqual(enter);
    // Both presses undone, one at a time.
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await text()).toBe(original);
  }, 30000);

  it.each([
    ['at the start of a paragraph', '甲\n乙\n', '甲', true],
    ['after one line in a list item', '- 甲\n  乙\n', '甲', false],
  ] as const)('keeps a line break %s', async (_name, original, needle, atStart) => {
    await openAt(original, needle, atStart);
    const paragraphs = () => page.evaluate(() => {
      let count = 0;
      (window as any).fileApp.surface.richView().state.doc.descendants((node: any) => { if (node.type.name === 'paragraph' && node.content.size) count++; });
      return count;
    });
    const count = await paragraphs();
    await page.keyboard.press('Shift+Enter');
    await waitAutoSerialize();
    expect(await paragraphs()).toBe(count);
    expect(await page.evaluate(() => {
      let breaks = 0;
      (window as any).fileApp.surface.richView().state.doc.descendants((node: any) => { if (node.type.name === 'hardbreak') breaks++; });
      return breaks;
    })).toBe(2);
  }, 30000);

  // Sections 4 B and 4 C: [original, needle, keys, after the keys, typed, after typing].
  const listCases: [string, string, string[], string, string, string][] = [
    ['* 甲\n', '甲', ['Enter'], '* 甲\n* \n', '乙', '* 甲\n* 乙\n'],
    ['+ 甲\n', '甲', ['Enter'], '+ 甲\n+ \n', '乙', '+ 甲\n+ 乙\n'],
    ['* 甲\n* 乙\n', '甲', ['Enter'], '* 甲\n* \n* 乙\n', '丙', '* 甲\n* 丙\n* 乙\n'],
    ['* 甲\n\n* 乙\n', '甲', ['Enter'], '* 甲\n\n* \n\n* 乙\n', '丙', '* 甲\n\n* 丙\n\n* 乙\n'],
    ['- 甲\n  * 乙\n', '乙', ['Enter'], '- 甲\n  * 乙\n  * \n', '丙', '- 甲\n  * 乙\n  * 丙\n'],
    ['* 甲\n* 乙\n', '乙', ['Tab'], '* 甲\n  * 乙\n', '', ''],
    ['* 甲\n  - 乙\n* 丙\n', '丙', ['Tab'], '* 甲\n  - 乙\n  - 丙\n', '', ''],
    ['* 甲\n  - 乙\n  - 丙\n', '乙', ['Shift+Tab'], '* 甲\n* 乙\n  - 丙\n', '', ''],
    ['1. 甲\n2. 乙\n3. 丙\n', '乙', ['Tab'], '1. 甲\n   1. 乙\n2. 丙\n', '', ''],
    ['3. 甲\n4. 乙\n5. 丙\n', '乙', ['Tab'], '3. 甲\n   1. 乙\n4. 丙\n', '', ''],
    ['1. 甲\n1. 乙\n1. 丙\n', '乙', ['Tab'], '1. 甲\n   1. 乙\n1. 丙\n', '', ''],
    ['1. 甲\n   1. 乙\n2. 丙\n3. 丁\n', '丙', ['Tab'], '1. 甲\n   1. 乙\n   2. 丙\n2. 丁\n', '', ''],
    ['1. 甲\n   1. 乙\n2. 丙\n', '乙', ['Shift+Tab'], '1. 甲\n2. 乙\n3. 丙\n', '', ''],
    ['1. 甲\n   1. 乙\n   2. 丙\n2. 丁\n', '乙', ['Shift+Tab'], '1. 甲\n2. 乙\n   1. 丙\n3. 丁\n', '', ''],
    // An empty sub-item cannot interrupt a paragraph (CommonMark), so it is written after a
    // blank line until it has text.
    ['1. 甲\n2. 乙\n', '乙', ['Enter', 'Tab'], '1. 甲\n2. 乙\n\n   1.\n', '丙', '1. 甲\n2. 乙\n   1. 丙\n'],
    ['1) 甲\n2) 乙\n3) 丙\n', '乙', ['Tab'], '1) 甲\n   1) 乙\n2) 丙\n', '', ''],
    ['> 1. 甲\n> 2. 乙\n> 3. 丙\n', '乙', ['Tab'], '> 1. 甲\n>    1. 乙\n> 2. 丙\n', '', ''],
    // Section 5.3: CRLF, and typing after the move keeps the markers.
    ['* 甲\r\n* 乙\r\n', '甲', ['Enter'], '* 甲\r\n* \r\n* 乙\r\n', '丙', '* 甲\r\n* 丙\r\n* 乙\r\n'],
    ['1. 甲\r\n2. 乙\r\n3. 丙\r\n', '乙', ['Tab'], '1. 甲\r\n   1. 乙\r\n2. 丙\r\n', '戊', '1. 甲\r\n   1. 乙戊\r\n2. 丙\r\n'],
    ['1. 甲\n   1. 乙\n   2. 丙\n   3. 丁\n2. 戊\n', '丙', ['Shift+Tab'], '1. 甲\n   1. 乙\n2. 丙\n   1. 丁\n3. 戊\n', '己', '1. 甲\n   1. 乙\n2. 丙己\n   1. 丁\n3. 戊\n'],
  ];

  it.each(listCases)('writes list markers like Typora: %j %j', async (original, needle, keys, afterKey, typed, afterType) => {
    const pos = await openAt(original, needle);
    await assertMoments({ original, keys, afterKey, typed, afterType }, pos);
  }, 30000);

  it('keeps an untouched list as it is when typing into it', async () => {
    await openAt('+ 甲\n', '甲');
    await page.keyboard.insertText('丁');
    await waitAutoSerialize();
    expect(await text()).toBe('+ 甲丁\n');
    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await text()).toBe('+ 甲\n');
  }, 30000);

  it('undoes a quick Enter and Tab back to the original, one key at a time', async () => {
    await openAt('1. 甲\n2. 乙\n', '乙');
    await page.keyboard.press('Enter');
    await closeHistory();
    await page.keyboard.press('Tab');
    await waitAutoSerialize();
    expect(await text()).toBe('1. 甲\n2. 乙\n\n   1.\n');
    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await text()).toBe('1. 甲\n2. 乙\n3. \n');
    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await text()).toBe('1. 甲\n2. 乙\n');
  }, 30000);

  it.each([
    ...splitCases.map(([original, needle, atStart, keys, afterKey]) => [original, needle, atStart, keys, afterKey] as const),
    ...listCases.map(([original, needle, keys, afterKey]) => [original, needle, false, keys, afterKey] as const),
  ])('saves the after-key state when saving right after the keys: %j %j', async (original, needle, atStart, keys, afterKey) => {
    await openAt(original, needle, atStart);
    for (const key of keys) await page.keyboard.press(key);
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => (window as any).fileApp.writes.length === 1);
    expect(await page.evaluate(() => (window as any).fileApp.writes[0].text)).toBe(afterKey);
  }, 30000);

  it.each([
    ['indent', 'Tab', '1. 甲\n2. 乙\n3. 丙\n', '乙'],
    ['indent', 'Tab', '* 甲\n  - 乙\n* 丙\n', '丙'],
    ['outdent', 'Shift+Tab', '1. 甲\n   1. 乙\n   2. 丙\n2. 丁\n', '乙'],
    ['outdent', 'Shift+Tab', '* 甲\n  - 乙\n  - 丙\n', '乙'],
  ] as const)('makes the %s command write what %s writes: %j', async (command, key, original, needle) => {
    await openAt(original, needle);
    await page.keyboard.press(key);
    await waitAutoSerialize();
    const byKey = { text: await text(), doc: await docJson() };
    const pos = await openAt(original, needle);
    await page.evaluate(command => (window as any).fileApp.surface.format(command), command);
    await waitAutoSerialize();
    expect({ text: await text(), doc: await docJson() }).toEqual(byKey);
    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await text()).toBe(original);
    expect((await caret()).pos).toBe(pos);
  }, 30000);

  // The keys reach the editor as an IME sends them while composing. Pressed through the CDP
  // keyboard instead, the browser would also run its own default action (Tab moves the focus,
  // Shift+Enter writes a native line break into the composition), which a real IME never lets through.
  it.each([
    ['Shift+Enter', '甲\n乙\n', '甲', '甲中\n乙\n'],
    ['Tab', '1. 甲\n2. 乙\n', '乙', '1. 甲\n2. 乙中\n'],
    ['Shift+Tab', '1. 甲\n   1. 乙\n', '乙', '1. 甲\n   1. 乙中\n'],
  ] as const)('leaves %s to the IME while a composition is open', async (key, original, needle, committed) => {
    await openAt(original, needle);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await page.waitForFunction(() => (window as any).fileApp.surface.richView().composing);
    const before = await docJson();
    const prevented = await page.evaluate(key => {
      const view = (window as any).fileApp.surface.richView();
      const event = new KeyboardEvent('keydown', { key: key.replace('Shift+', ''), shiftKey: key.startsWith('Shift+'), isComposing: true, bubbles: true, cancelable: true });
      view.dom.dispatchEvent(event);
      return event.defaultPrevented;
    }, key);
    expect(prevented).toBe(false);
    expect(await docJson()).toBe(before);
    expect(await page.evaluate(() => (window as any).fileApp.surface.richView().composing)).toBe(true);
    await cdp.send('Input.insertText', { text: '中' });
    await page.waitForFunction(() => !(window as any).fileApp.surface.richView().composing);
    await waitAutoSerialize();
    expect(await text()).toBe(committed);
    await cdp.detach();
  }, 30000);
});
