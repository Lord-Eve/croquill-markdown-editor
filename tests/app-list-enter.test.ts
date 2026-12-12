import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Browser, Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';
import { currentFile, focusApp, openFileApp } from './app-files-fixture';
import { insertedItemNumbers, numberLike } from '../src/list-enter';

describe('numbers for items inserted into an ordered list', () => {
  it.each([
    ['a single item repeats its number', [1], [0, undefined], [1, 1]],
    ['a single item 3 repeats 3', [3], [0, undefined], [3, 3]],
    ['one number repeated', [1, 1], [0, undefined, 1], [1, 1, 1]],
    ['consecutive, new middle item', [1, 2, 3], [0, undefined, 1, 2], [1, 2, 3, 4]],
    ['consecutive, new first item', [3, 4], [undefined, 0, 1], [3, 4, 5]],
    ['irregular: renumbered from the first number', [1, 5], [0, undefined, 1], [1, 2, 3]],
    ['partly repeated: renumbered from the first number', [2, 2, 3], [0, undefined, 1, 2], [2, 3, 4, 5]],
    ['irregular, new first item', [4, 2], [undefined, 0, 1], [4, 5, 6]],
    ['two digits', [8, 9], [0, undefined, 1], [8, 9, 10]],
  ] as [string, number[], (number | undefined)[], number[]][])('%s', (_name, old, map, expected) => {
    expect(insertedItemNumbers(old, map)).toEqual(expected);
  });

  it('reads a sparse correspondence map by index', () => {
    const map: (number | undefined)[] = new Array(3);
    map[0] = 0; map[2] = 1;
    expect(insertedItemNumbers([1, 1], map)).toEqual([1, 1, 1]);
  });

  it('leaves deletions and reordering alone', () => {
    expect(insertedItemNumbers([1, 2, 3], [0, 2])).toBeNull();
    expect(insertedItemNumbers([1, 2], [1, undefined, 0])).toBeNull();
    expect(insertedItemNumbers([1, 2], [0, 1])).toBeNull();
  });

  it.each([[2, '1', '2'], [10, '9', '10'], [3, '003', '003'], [5, '004', '005'], [100, '099', '100'], [7, '7', '7']] as const)(
    'writes %i in the style of %s', (number, digits, expected) => {
      expect(numberLike(number, digits)).toBe(expected);
    });
});

describe('Enter in ordered lists and Shift+Enter in quotes through the real app', () => {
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
  const caretPos = () => page.evaluate(() => (window as any).fileApp.surface.richView().state.selection.$from.pos);
  const labels = () => page.evaluate(() => {
    const result: string[] = [];
    (window as any).fileApp.surface.richView().state.doc.descendants((node: any) => { if (node.type.name === 'list_item') result.push(node.attrs.label); });
    return result;
  });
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

  /** Key, idle serialization; one Ctrl+Z; key again and type, idle serialization. */
  async function assertThreeMoments(key: string, original: string, afterKey: string, afterType: string, typed: string, initialPos: number) {
    await page.keyboard.press(key);
    await waitAutoSerialize();
    expect(await text()).toBe(afterKey);
    expect(await reopensAsEditor(afterKey)).toBe(true);

    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await text()).toBe(original);
    expect(await caretPos()).toBe(initialPos);

    await page.keyboard.press(key);
    await waitAutoSerialize();
    expect(await text()).toBe(afterKey);
    await page.keyboard.insertText(typed);
    await waitAutoSerialize();
    expect(await text()).toBe(afterType);
  }

  // Work order 15 (revision 1), section 4 A: [original, text before the caret, typed, after Enter, after typing].
  const orderedCases: [string, string, string, string, string][] = [
    ['1. 甲\n', '甲', '乙', '1. 甲\n1. \n', '1. 甲\n1. 乙\n'],
    ['3. 甲\n', '甲', '乙', '3. 甲\n3. \n', '3. 甲\n3. 乙\n'],
    ['1) 甲\n', '甲', '乙', '1) 甲\n1) \n', '1) 甲\n1) 乙\n'],
    ['1. 甲\n2. 乙\n3. 丙\n', '甲', '丁', '1. 甲\n2. \n3. 乙\n4. 丙\n', '1. 甲\n2. 丁\n3. 乙\n4. 丙\n'],
    ['1. 甲\n1. 乙\n', '甲', '丁', '1. 甲\n1. \n1. 乙\n', '1. 甲\n1. 丁\n1. 乙\n'],
    ['1. 甲\n5. 乙\n', '甲', '丁', '1. 甲\n2. \n3. 乙\n', '1. 甲\n2. 丁\n3. 乙\n'],
    ['2. 甲\n2. 乙\n3. 丙\n', '甲', '丁', '2. 甲\n3. \n4. 乙\n5. 丙\n', '2. 甲\n3. 丁\n4. 乙\n5. 丙\n'],
    ['1) 甲\n2) 乙\n', '甲', '丁', '1) 甲\n2) \n3) 乙\n', '1) 甲\n2) 丁\n3) 乙\n'],
    ['1. 甲乙\n2. 丙\n', '甲', '丁', '1. 甲\n2. 乙\n3. 丙\n', '1. 甲\n2. 丁乙\n3. 丙\n'],
    ['1. 甲\n\n2. 乙\n', '甲', '丙', '1. 甲\n\n2. \n\n3. 乙\n', '1. 甲\n\n2. 丙\n\n3. 乙\n'],
    ['1. 甲\n   1. 乙\n2. 丙\n', '乙', '丁', '1. 甲\n   1. 乙\n   1. \n2. 丙\n', '1. 甲\n   1. 乙\n   1. 丁\n2. 丙\n'],
    ['8. 甲\n9. 乙\n', '甲', '丁', '8. 甲\n9. \n10. 乙\n', '8. 甲\n9. 丁\n10. 乙\n'],
    // Section 5.2: task items, a list inside a quote, CRLF.
    ['1. [ ] 甲\n2. [ ] 乙\n', '甲', '丁', '1. [ ] 甲\n2. [ ] <br />\n3. [ ] 乙\n', '1. [ ] 甲\n2. [ ] 丁\n3. [ ] 乙\n'],
    ['> 1. 甲\n> 2. 乙\n', '甲', '丁', '> 1. 甲\n> 2. \n> 3. 乙\n', '> 1. 甲\n> 2. 丁\n> 3. 乙\n'],
    ['1. 甲\r\n2. 乙\r\n', '甲', '丁', '1. 甲\r\n2. \r\n3. 乙\r\n', '1. 甲\r\n2. 丁\r\n3. 乙\r\n'],
  ];

  it.each(orderedCases)('numbers the new ordered item at once: %j', async (original, needle, typed, afterEnter, afterType) => {
    const pos = await openAt(original, needle);
    await assertThreeMoments('Enter', original, afterEnter, afterType, typed, pos);
    if (original.includes('\r\n')) expect(await text()).not.toMatch(/[^\r]\n/);
  }, 30000);

  it('inserts an empty item above when Enter is pressed at the start of an item', async () => {
    const pos = await openAt('1. 甲\n2. 乙\n', '甲', true);
    // The caret stays with the text, now in the second item.
    await assertThreeMoments('Enter', '1. 甲\n2. 乙\n', '1. \n2. 甲\n3. 乙\n', '1. \n2. 丁甲\n3. 乙\n', '丁', pos);
  }, 30000);

  it('keeps the editor labels and the saved numbers together through one undo', async () => {
    await openAt('1. 甲\n2. 乙\n3. 丙\n', '甲');
    await page.keyboard.press('Enter');
    expect(await labels()).toEqual(['1.', '2.', '3.', '4.']);
    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await labels()).toEqual(['1.', '2.', '3.']);
    expect(await text()).toBe('1. 甲\n2. 乙\n3. 丙\n');
  }, 30000);

  it('restores the numbers on undo after earlier edits as well', async () => {
    await openAt('1. 甲\n2. 乙\n3. 丙\n', '甲');
    // An earlier edit that is not undone together with Enter.
    await page.evaluate(() => {
      const v = (window as any).fileApp.surface.richView();
      v.dispatch(v.state.tr.insertText('戊').setMeta('addToHistory', false));
    });
    await waitAutoSerialize();
    expect(await text()).toBe('1. 甲戊\n2. 乙\n3. 丙\n');
    await page.keyboard.press('Enter');
    await waitAutoSerialize();
    expect(await text()).toBe('1. 甲戊\n2. \n3. 乙\n4. 丙\n');
    await page.keyboard.press('Control+z');
    await waitAutoSerialize();
    expect(await text()).toBe('1. 甲戊\n2. 乙\n3. 丙\n');
  }, 30000);

  // Work order 15, section 4 B: [original, typed, after Shift+Enter, after typing].
  const quoteCases: [string, string, string, string][] = [
    ['>甲\n', '乙', '>甲<br />\n', '>甲\n>乙\n'],
    ['>>甲\n', '乙', '>>甲<br />\n', '>>甲\n>>乙\n'],
    ['> 甲\n', '乙', '> 甲<br />\n', '> 甲\n> 乙\n'],
    // Work order 16 A: Shift+Enter between two lines splits the paragraph, as official Typora
    // does; the caret starts the second paragraph, so the typed text goes before "乙".
    ['>甲\n>乙\n', '丙', '>甲\n>\n>乙\n', '>甲\n>\n>丙乙\n'],
    ['>甲\r\n>乙\r\n', '丙', '>甲\r\n>\r\n>乙\r\n', '>甲\r\n>\r\n>丙乙\r\n'],
    ['> [!NOTE]\n>甲\n>乙\n', '丙', '> [!NOTE]\n>甲\n>\n>乙\n', '> [!NOTE]\n>甲\n>\n>丙乙\n'],
  ];

  it.each(quoteCases)('keeps quote lines and copies their prefix on Shift+Enter: %j', async (original, typed, afterKey, afterType) => {
    const pos = await openAt(original, '甲');
    await assertThreeMoments('Shift+Enter', original, afterKey, afterType, typed, pos);
    if (original.includes('\r\n')) expect(await text()).not.toMatch(/[^\r]\n/);
  }, 30000);

  it.each([
    ...orderedCases.map(([original, needle, , afterKey]) => ['Enter', original, needle, afterKey]),
    ...quoteCases.map(([original, , afterKey]) => ['Shift+Enter', original, '甲', afterKey]),
  ])('saves the after-key state when saving right after %s: %j', async (key, original, needle, afterKey) => {
    await openAt(original, needle);
    await page.keyboard.press(key);
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => (window as any).fileApp.writes.length === 1);
    expect(await page.evaluate(() => (window as any).fileApp.writes[0].text)).toBe(afterKey);
  }, 30000);

  it('leaves lists alone while an IME composition is open', async () => {
    const original = '1. 甲\n2. 乙\n';
    await openAt(original, '甲');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await page.waitForFunction(() => (window as any).fileApp.surface.richView().composing);
    await page.keyboard.press('Enter');
    const during = await page.evaluate(() => {
      const view = (window as any).fileApp.surface.richView();
      let items = 0;
      view.state.doc.descendants((node: any) => { if (node.type.name === 'list_item') items++; });
      return { composing: view.composing, items };
    });
    expect(during).toEqual({ composing: true, items: 2 });
    expect(await labels()).toEqual(['1.', '2.']);
    await cdp.send('Input.insertText', { text: '中' });
    await page.waitForFunction(() => !(window as any).fileApp.surface.richView().composing);
    await waitAutoSerialize();
    expect(await text()).toBe('1. 甲中\n2. 乙\n');
    expect(await labels()).toEqual(['1.', '2.']);
    await cdp.detach();
  }, 30000);
});
