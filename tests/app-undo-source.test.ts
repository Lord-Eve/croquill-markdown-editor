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

  // An edit of a table that is a header alone left an empty row there when it was undone. Nothing below it was then
  // where the older steps had it, such as the number of a list item, and undo got stuck.
  it('goes back past a list below a table that is a header alone', () => withApp(async app => {
    const source = '首\n\n|甲|乙|\n|-|-|\n\n尾\n\n1. 一\n2. 二\n3. 三\n';
    await app.open(source);
    const moved = await act(app, [{ after: '二' }, 'Shift+Tab']);
    expect(moved).toBe(source.replace('2. 二\n3. 三', '\n二\n\n1. 三'));
    await act(app, [{ before: '首' }, 'Backspace', { after: '甲' }]);
    expect(await app.atOnce('undo', 6)).toBe(source);
  }), 40000);

  // Work order 19. The table plugin gave a table its missing cells again after undo, and the older steps then changed
  // text in other places. In front of all of these is something whose spelling differs from the default one.
  const above = '* 首\n\n中  \n行\n\n';
  const header = '|甲|乙|\n|-|-|\n', walk = '今天天气很好我们一起去公园散步看花吃饭聊天', sentence = `${header}\n${walk}\n`;
  const inQuote = (text: string) => text.replace(/^(?=.)/gm, '>'), inItem = (text: string) => '*  项\n\n' + text.replace(/^(?=.)/gm, '   ');
  const tasks = '首\n\n|甲|乙|\n|-|-|\n|丙|丁|\n\n尾\n\n* [ ] 戊\n* [X] 己\n', headerTasks = tasks.replace('|丙|丁|\n', '');
  const intoTable: Step = [{ before: '首', nth: 1 }, ' ', { after: '乙' }];
  /** The task whose checkbox is clicked, or a step. `texts`: what some steps have to give. */
  type Case = [name: string, source: string, steps: (string | Step)[], texts?: string[]];
  const typed: Step[] = [[{ after: '聊天' }, '新'], [{ after: '甲' }, '一']];
  const typedInto = (source: string) => [source.replace('聊天', '聊天新'), source.replace('聊天', '聊天新').replace('甲', '甲一')];
  const cases: Case[] = [
    ['typing', sentence, typed, typedInto(sentence)],
    ['deleting', sentence, [[{ after: '聊天' }, 'Backspace'], [{ after: '吃饭聊' }, 'Backspace'], typed[1]],
      [sentence.replace('聊天', '聊'), sentence.replace('聊天', ''), sentence.replace('聊天', '').replace('甲', '甲一')]],
    ['a table in a quote', inQuote(header) + '\n' + walk + '\n', typed, typedInto(inQuote(header) + '\n' + walk + '\n')],
    ['a table in a list item', inItem(header) + '\n' + walk + '\n', typed, typedInto(inItem(header) + '\n' + walk + '\n')],
    ['a table that lost its header', tasks, [intoTable, [{ before: '尾' }, '字'], [{ after: '丙' }, ' ']]],
    ['a checkbox and a table that lost its header', tasks, ['戊', intoTable, [{ before: '尾' }, '字'], [{ after: '丙' }, ' ']], [tasks.replace('[ ]', '[x]')]],
    ['a checkbox and a header', headerTasks, ['戊', typed[1]], [headerTasks.replace('[ ]', '[x]'), headerTasks.replace('[ ]', '[x]').replace('甲', '甲一')]],
  ];
  it.concurrent.each(cases)('undoes nothing but the last step below a table: %s', (_name, source, steps, expected = []) => withApp(async app => {
    const documentNow = () => app.page.evaluate(() => JSON.stringify((window as any).fileApp.surface.richView().state.doc.toJSON()));
    const errors: string[] = [], texts = [above + source];
    app.page.on('pageerror', error => errors.push(String(error)));
    await app.open(texts[0]);
    const documents = [await documentNow()];
    for (const [i, step] of steps.entries()) {
      texts.push(typeof step === 'string' ? (await app.tick(step)).text : await act(app, step));
      documents.push(await documentNow());
      if (expected[i]) expect(texts[i + 1]).toBe(above + expected[i]);
    }
    // A table without a header gets an empty one in the file, for which there are no texts here.
    expect(new Set(texts).size).toBe(texts.length);
    const last = steps.length;
    for (let i = last - 1; i >= 0; i--) { expect((await app.undo()).text).toBe(texts[i]); expect(await documentNow()).toBe(documents[i]); }
    // There is nothing more to undo.
    expect((await app.undo()).text).toBe(texts[0]);
    for (let i = 1; i <= last; i++) { expect((await app.redo()).text).toBe(texts[i]); expect(await documentNow()).toBe(documents[i]); }
    await travels(app, texts);
    expect(errors).toEqual([]);
  }), 60000);

  // A replacement of all matches takes the place of the whole document. What was edited before it keeps its spelling.
  it.concurrent.each([['甲  \n乙', '甲乙'], ['甲\\\n乙', '甲乙'], ['甲\n3. 乙', '甲\n3.乙'], ['>甲\n>乙', '>甲乙']])('goes back past the replacement of all matches after an edit of %j', (block, joined) => withApp(async app => {
    const text = (first: string, middle: string, word: string) => `* 首${first}\n\n中  \n行\n\n${middle}\n\n${word}一${word}\n`;
    const texts = [text('', block, '词'), text('二', block, '词'), text('二', joined, '词'), text('二', joined, '语句')];
    await app.open(texts[0]);
    expect(await act(app, [{ after: '首' }, '二'])).toBe(texts[1]);
    expect(await act(app, [{ before: '乙' }, 'Backspace'])).toBe(texts[2]);
    expect((await app.replaceAll('词', '语句')).text).toBe(texts[3]);
    for (let i = 2; i >= 0; i--) expect((await app.undo()).text).toBe(texts[i]);
    for (let i = 1; i <= 3; i++) expect((await app.redo()).text).toBe(texts[i]);
    await travels(app, texts);
  }), 60000);

  // An edit right after undo, before the idle writer came to what undo brought back. Here it never comes.
  const blocks = ['* [X] 甲乙\n*   丙丁\n    * 戊己\n* 庚辛', '>甲乙\n>\n> 丙丁\n>庚辛', '甲乙  \n丙丁\\\n戊己\n庚辛', '>[!TIP]\n>甲乙\n>\n>* 丙丁\n>* 庚辛'];
  const undone = async (app: App, block: string, isSecond = false) => {
    const texts = [`${above}${block}\n\n隔\n\n1) 尾\n2) 末\n`];
    await app.open(texts[0]);
    // The text of the file as it was opened is known anyway.
    texts.push(await act(app, [{ after: '首' }, '一']));
    expect(texts[1]).toBe(texts[0].replace('首', '首一'));
    await act(app, [{ after: '甲' }, 'Backspace', { before: '辛' }]);
    if (isSecond) await act(app, [{ after: '末' }, '二']);
    await app.page.evaluate(() => { (window as any).fileApp.surface.scheduleRichSerialization = () => {}; });
    for (let i = 0; i < (isSecond ? 2 : 1); i++) await app.page.keyboard.press('Control+z');
    // Milkdown puts the caret back into a new list item one frame later.
    await app.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return texts[1];
  };
  type Edit = [name: string, edit: (app: App) => Promise<unknown>, change: (text: string) => string];
  const edits: Edit[] = [
    ['a key', async app => { await app.place({ after: '甲' }); await app.press('x'); }, text => text.replace('甲', '甲x')],
    ['text without a key', async app => { await app.place({ after: '甲' }); await app.press('新'); }, text => text.replace('甲', '甲新')],
    ['a menu command', async app => { await app.place({ after: '甲' }, { after: '乙' }); await app.page.evaluate(() => (window as any).fileApp.surface.format('bold')); }, text => text.replace('乙', '**乙**')],
    ['a paste', async app => { await app.place({ after: '甲' }); await app.paste(' 新 '); }, text => text.replace('甲', '甲 新 ')],
  ];
  it.concurrent.each(blocks.flatMap(block => edits.flatMap(([name, edit, change]) => [false, true].map(isSecond => [name, block, isSecond, edit, change] as const))))(
    'keeps what undo brought back when %s follows at once in %j (two steps: %s)', (_name, block, isSecond, edit, change) => withApp(async app => {
      const text = await undone(app, block, isSecond);
      await edit(app);
      expect(await app.text()).toBe(change(text));
    }), 40000);

  it('keeps what undo brought back when a click on a checkbox follows at once', () => withApp(async app => {
    const text = await undone(app, blocks[0]);
    await app.page.locator('.milkdown-list-item-block', { hasText: '甲乙' }).last().locator('.label-wrapper').first().click();
    expect(await app.text()).toBe(text.replace('[X]', '[ ]'));
  }), 40000);

  // The first key of an input method comes before the composition. Nothing may be written from then on.
  it('keeps what undo brought back when a composition follows at once, and leaves that alone', () => withApp(async app => {
    const text = await undone(app, blocks[0]), { page } = app, cdp = await page.context().newCDPSession(page);
    await app.place({ after: '甲' });
    await page.evaluate(() => {
      const { surface } = (window as any).fileApp, publish = surface.options.onChange;
      (window as any).published = [];
      surface.options.onChange = (value: string) => { (window as any).published.push([surface.isComposing(), value]); publish(value); };
    });
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: 'KeyX', windowsVirtualKeyCode: 229 });
    for (const letters of ['x', 'xi', 'xin']) await cdp.send('Input.imeSetComposition', { text: letters, selectionStart: letters.length, selectionEnd: letters.length });
    await page.waitForFunction(() => (window as any).fileApp.surface.richView().state.doc.textContent.includes('xin'));
    expect(await page.evaluate(() => (window as any).published)).toEqual([[false, text]]);
    await cdp.send('Input.insertText', { text: '新' });
    expect(await app.text()).toBe(text.replace('甲', '甲新'));
  }), 40000);

  // The next file knows nothing of what was undone in the last one.
  it('opens another file right after undo', () => withApp(async app => {
    const next = `${above}|甲|乙|\n|-|-|\n\n1. 丙\n2. 丁\n`, errors: string[] = [];
    app.page.on('pageerror', error => errors.push(String(error)));
    await undone(app, blocks[0]);
    await app.page.evaluate(text => (window as any).fileApp.surface.load(text), next);
    expect(await app.text()).toBe(next);
    await app.place({ after: '丙' });
    await app.press('x');
    expect(await app.text()).toBe(next.replace('丙', '丙x'));
    expect(errors).toEqual([]);
  }), 40000);

  // Held down, the keys of undo and redo write nothing in between.
  it('writes nothing between several steps of undo and redo', () => withApp(async app => {
    await app.open(above);
    for (const [after, word] of ['行一', '一二', '二三']) await act(app, [{ after }, word]);
    await app.page.evaluate(() => {
      const { surface } = (window as any).fileApp, write = surface.getMarkdown.bind(surface);
      surface.scheduleRichSerialization = () => {};
      (window as any).written = 0;
      surface.getMarkdown = () => { (window as any).written++; return write(); };
    });
    for (const key of ['z', 'z', 'z', 'y', 'z']) await app.page.keyboard.press('Control+' + key);
    expect(await app.page.evaluate(() => (window as any).written)).toBe(0);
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
