import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';
import { App, type Place } from './app-editor-fixture';

// Work order 18: undo and redo bring the file back byte for byte. The document in the editor does not tell how a
// list is marked or a line break is spelled, so this cannot come from the document alone.
describe('undo and redo in the real app', () => {
  let server: ViteDevServer, browser: Browser, baseURL: string;
  beforeAll(async () => {
    server = await createTestServer(); await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw Error('No server');
    baseURL = 'http://127.0.0.1:' + address.port; browser = await launchTestBrowser();
  }, 60000);
  afterAll(async () => { await browser?.close(); await server?.close(); });

  async function withApp(run: (app: App) => Promise<void>) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    try { await run(new App(page, baseURL)); } finally {
      await page.evaluate(() => (window as any).fileApp?.surface.destroy()).catch(() => {});
      await page.close();
    }
  }

  /** A key at a place, or with the text up to another place selected. A menu command starts with `/`. */
  type Step = [where: Place, key: string, to?: Place];
  const act = async (app: App, [where, key, to]: Step) => {
    await app.place(where, to);
    if (key.startsWith('/')) await app.page.evaluate(format => (window as any).fileApp.surface.format(format), key.slice(1));
    else await app.press(key);
    return (await app.state()).text;
  };
  /** Back and forward again: one step after the other, and with a single stop anywhere on the way. The writer comes to
   * know more documents with every stop, so what it knows from the edits alone is only seen in the first ones. With
   * `first` the long ways come first, beginning with these stops. */
  const travels = async (app: App, texts: string[], first?: number[]) => {
    const last = texts.length - 1, short: number[] = [], long: number[] = [];
    for (let i = last - 1; i >= 0; i--) short.push(i);
    for (let i = 1; i <= last; i++) short.push(i);
    for (let i = 1; i < last; i++) long.push(0, i, last, i, last);
    let at = last;
    for (const to of first ? [...first, last, ...long, ...short] : [...short, ...long]) {
      expect(await app.atOnce(to < at ? 'undo' : 'redo', Math.abs(to - at)), `from ${at} to ${to}`).toBe(texts[to]);
      at = to;
    }
  };

  // Two blocks that read the same and are spelled differently. Each one gets its own source back. The first step is
  // another one in all of these cases: the text of the file as it was opened is known anyway.
  const pairs = [['* 甲\n* 乙', '-  甲\n-  乙'], ['甲  \n乙', '甲\\\n乙'], ['甲 乙\n===', '# 甲 乙'], ['1) 甲\n2) 乙', '1. 甲\n1. 乙'], ['* [X] 甲\n* [ ] 乙', '- [x] 甲\n- [ ] 乙']];
  it.concurrent.each(pairs.flatMap(([one, two]) => [[one, two], [two, one]]))('gives blocks that read the same their own spelling back: %j and %j', (one, two) => withApp(async app => {
    const text = (line: string, first: string, second: string) => `* 首\n\n中  \n${line}\n\n${first}\n\n隔\n\n${second}\n\n末\n`;
    const first = one.replace('乙', '乙二'), second = two.replace('乙', '乙四');
    const texts = [text('行', one, two), text('行一', one, two), text('行一', first, two), text('行一', first, second)];
    await app.open(texts[0]);
    const steps: Step[] = [[{ after: '行' }, '一'], [{ after: '乙' }, '二'], [{ after: '乙', nth: 1 }, '四']];
    for (const [i, step] of steps.entries()) expect(await act(app, step)).toBe(texts[i + 1]);
    await travels(app, texts);
  }), 40000);

  // Without their line breaks both even have the same source.
  it('tells blocks apart that had the same source for a while', () => withApp(async app => {
    const text = (line: string, first: string, second: string) => `* ${line}\n\n${first}\n\n隔\n\n${second}\n\n末\n`, one = '甲  \n乙', two = '甲\\\n乙';
    const texts = [text('首', one, two), text('首一', one, two), text('首一', '甲乙', two), text('首一', '甲乙', '甲乙')];
    await app.open(texts[0]);
    const steps: Step[] = [[{ after: '首' }, '一'], [{ before: '乙' }, 'Backspace'], [{ before: '乙', nth: 1 }, 'Backspace']];
    for (const [i, step] of steps.entries()) expect(await act(app, step)).toBe(texts[i + 1]);
    await travels(app, texts);
  }), 40000);

  it('brings deleted blocks back as they were when two steps are undone at once', () => withApp(async app => {
    const text = (first: string, middle: string, last: string) => `* 首${first}\n\n${middle}\n\n尾${last}\n`, middle = '中  \n行\n\n1) 辰\n2) 巳\n\n+ [X] 午';
    const texts = [text('', middle, ''), text('二', middle, ''), text('二', middle, '一'), text('二', '中字午', '一')];
    await app.open(texts[0]);
    const steps: Step[] = [[{ after: '首' }, '二'], [{ after: '尾' }, '一'], [{ after: '中' }, '字', { before: '午' }]];
    for (const [i, step] of steps.entries()) expect(await act(app, step)).toBe(texts[i + 1]);
    await travels(app, texts, [1]);
  }), 40000);

  it('brings a long document back when everything in it was deleted', () => withApp(async app => {
    const text = (first: string, last: string) => `* 首${first}\n\n` + '甲  \n乙\n\n'.repeat(520) + `+ 尾${last}\n\n\n\n`;
    await app.open(text('', ''));
    expect(await act(app, [{ after: '首' }, '一'])).toBe(text('一', ''));
    expect(await act(app, [{ after: '尾' }, '字'])).toBe(text('一', '字'));
    await app.page.keyboard.press('Control+a');
    await app.press('Delete');
    expect((await app.state()).text).toBe('');
    expect(await app.atOnce('undo', 2)).toBe(text('一', ''));
    expect(await app.atOnce('redo', 2)).toBe('');
    expect((await app.undo()).text).toBe(text('一', '字'));
  }), 40000);

  // Each of these steps needs a document that was kept. The undone ones must not take the place of the others.
  it('goes back through many steps that removed blocks', () => withApp(async app => {
    const words = [...'子丑寅卯辰巳午未申酉戌亥'], block = (word: string) => `* [X] ${word}  \n  丙\n* 丁\n\n隔`, joined = (word: string) => `* [X] ${word}隔`;
    const text = (done: number) => '* 首\n\n中  \n行\n\n' + words.map((word, i) => i < done ? joined(word) : block(word)).join('\n\n~~~js\n码\n~~~\n\n') + '\n\n尾\n';
    await app.open(text(0));
    for (const [i, word] of words.entries()) expect(await act(app, [{ after: word }, 'Backspace', { before: '隔', nth: i }])).toBe(text(i + 1));
    for (let i = words.length - 1; i >= 0; i--) expect((await app.undo()).text).toBe(text(i));
    for (let i = 1; i <= words.length; i++) expect((await app.redo()).text).toBe(text(i));
  }), 60000);

  // An edit of a table that has a header alone leaves an empty row when it is undone. Nothing below it is then where
  // the older steps have it. The number of a list item, which is not found any more, must not be the end of undo.
  it('does not get stuck at the number of a list item below a table that got a row', () => withApp(async app => {
    const source = '首\n\n|甲|乙|\n|-|-|\n\n尾\n\n1. 一\n2. 二\n3. 三\n';
    await app.open(source);
    const moved = await act(app, [{ after: '二' }, 'Shift+Tab']);
    expect(moved).toBe(source.replace('2. 二\n3. 三', '\n二\n\n1. 三'));
    await act(app, [{ before: '首' }, 'Backspace', { after: '甲' }]);
    const text = await app.atOnce('undo', 6);
    expect(text.slice(0, text.indexOf('尾'))).toBe('首\n\n|甲|乙|\n|-|-|\n|||\n\n');
    for (const letter of '首甲乙尾一二三') expect(text.split(letter)).toHaveLength(2);
  }), 40000);

  // The HTML block takes in the empty paragraph below it: two blocks change, there are still as many, and the file
  // is the same. The way back to that document is only known from the ones after it.
  it('writes the same file again when an edit of two blocks is redone', () => withApp(async app => {
    const text = (first: string, second: string, last: string) => `甲${first}\n3) 乙\n\n丙${second}  \n丁\n\n<div>x</div>\n${last}`;
    const texts = [text('', '', '\n尾\n'), text('字', '', '\n尾\n'), text('字', '', ''), text('字', '', ''), text('字<', '', ''), text('字<', '二', ''), text('字<', '二', '').replace('丁\n', '丁\n\n\n')];
    const steps: Step[] = [[{ after: '甲' }, '字'], [{ before: '尾' }, 'Delete'], [{ empty: 0 }, 'Backspace'], [{ after: '字' }, '<'], [{ after: '丙' }, '二'], [{ after: '丁' }, 'Enter']];
    for (const first of [undefined, []]) {
      await app.open(texts[0]);
      for (const [i, step] of steps.entries()) expect(await act(app, step)).toBe(texts[i + 1]);
      await travels(app, texts, first);
    }
  }), 60000);

  // From the random checks: an empty paragraph at the end that is only there for the caret, a block that is a new
  // node without a change, a quote made of an empty paragraph, a list item that gets another number, a heading with
  // half a tag that is a new node, too, a filled empty paragraph next to another change.
  it.concurrent.each([
    ['倆\n\n    倌\n', [[{ empty: 0 }, 'Enter'], [{ empty: 0 }, '-'], [{ after: '倆' }, '字']]],
    ['1.  [X] 甲\\\n    乙\n2.  [X] 丙  \n    丁\n\n>戊 <kbd>己</kbd>\n>\n>01. 庚\n', [[{ after: '戊' }, '字'], [{ before: '丁' }, 'Backspace'], [{ after: '庚' }, '-'], [{ after: '甲' }, 'Enter']]],
    ['> [!TIP]\n>甲\n\n\n\n乙  \n丙\n', [[{ empty: 0 }, '/quote'], [{ empty: 0 }, '字'], [{ before: '字' }, ' '], [{ after: '丙' }, 'Enter']]],
    ['1) 甲  \n   乙\n2) 丙\n   丁\n\n尾\n', [[{ after: '乙' }, '字'], [{ after: '丁' }, '<'], [{ after: '丙' }, 'Tab'], [{ after: '尾' }, '字']]],
    ['甲\n\n</div>\n\n02. 乙\n\n*   丙\n*   丁\n\n戊 <kbd>己</kbd>\n===\n', [[{ before: '乙' }, '字'], [{ after: '</kbd>' }, 'Backspace'], [{ before: '字' }, 'Shift+Enter'], [{ before: '丁' }, 'Shift+Enter']]],
    ['|甲|乙|\n|-|-|\n|丙|丁|\n\n# 戊 <kbd>己</kbd> ##\n\n尾\n', [[{ before: '戊' }, 'Enter'], [{ empty: 0 }, '字'], [{ before: '戊' }, 'Shift+Enter'], [{ after: '字' }, '二'], [{ after: '乙' }, '三']], [1, 0, 3]],
    ['## 甲 ##\n\n* 乙\n* 丙\n\n\n\n', [[{ after: '甲' }, '字'], [{ after: '丙' }, 'Shift+Enter'], [{ after: '乙' }, '/task'], [{ empty: -1 }, '字']]],
  ] as [string, Step[], number[]?][])('goes any number of steps back and forward in %j', (source, steps, first = []) => withApp(async app => {
    for (const start of [undefined, first]) {
      await app.open(source);
      const texts = [source];
      for (const step of steps) texts.push(await act(app, step));
      expect(new Set(texts).size).toBe(texts.length);
      await travels(app, texts, start);
    }
  }), 60000);
});
