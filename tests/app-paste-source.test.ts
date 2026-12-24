import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { App, type Place } from './app-editor-fixture';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';

// What comes in from another program, and what undo brings back. Neither may change the blocks around it,
// and each letter of the editor is in the file exactly once. Every case has a page of its own.
describe('pasted text and undo in the real app', () => {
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

  // Sentinels: every one of these spellings differs from the default one.
  const above = '* 首\n\n中  \n行\n\n', below = '\n|左|右|\n|-|-|\n|一|二|\n\n+ 尾\n';
  const crlf = (text: string) => text.replaceAll('\n', '\r\n');

  /** One paste. `reopens`: the file opens as the document in the editor. Then undo, and the same once more
   * with another edit at the end of the file, for which the result has to be known block by block. */
  const pastes = async (app: App, source: string, where: Place, clip: string, expected: string, reopens: boolean, then?: [Place, string, string]) => {
    await app.open(source);
    await app.place(where);
    await app.paste(clip);
    expect((await app.state()).text).toBe(expected);
    if (reopens) await app.reopens(expected);
    expect((await app.undo()).text).toBe(source);
    if (!then) return;
    const [place, key, after] = then;
    expect((await app.redo()).text).toBe(expected);
    await app.place(place);
    await app.press(key);
    expect((await app.state()).text).toBe(after);
    expect((await app.undo()).text).toBe(expected);
    expect((await app.undo()).text).toBe(source);
  };

  const html = '- 甲\n\n  <div>\n  乙\n  </div>';
  // A protected list keeps its marker, and so does an untouched one next to it. With the same marker both
  // are one block when the file is opened again.
  it.concurrent.each([
    ['- 甲\n- 丑\n\n\n\n', '- 乙 <kbd>', '- 甲\n- 丑\n\n- 乙 <kbd>\n\n', false],
    ['*  甲\n*  丑\n\n\n\n', '- 乙 <kbd>', '*  甲\n*  丑\n\n- 乙 <kbd>\n\n<br />\n', true],
    ['***\n\n\n\n*  丙\n*  丁\n\n\n', html, `***\n\n${html}\n\n*  丙\n*  丁\n\n\n`, true],
    ['***\n\n\n\n-   丙\n-   丁\n\n\n', html, `***\n\n${html}\n\n-   丙\n-   丁\n\n\n`, false],
    ['1. 甲\n2. 丑\n\n\n\n', '1. 乙 <kbd>', '1. 甲\n2. 丑\n\n1. 乙 <kbd>\n\n', false],
    // Between two lists that have all the markers of an ordered one.
    ['1. 甲\n\n\n\n1) 丑\n', '1. 乙 <kbd>', '1. 甲\n\n1. 乙 <kbd>\n\n1) 丑\n', false],
    // A pasted list that is not protected gives way to the one it came with.
    ['丙\n\n\n\n', '* 甲\n\n- 乙 <kbd>', '丙\n\n* 甲\n\n- 乙 <kbd>\n', true],
    ['*  甲\n\n\n\n', '- 丁\n\n+ 乙 <kbd>\n\n* 己', '*  甲\n\n- 丁\n\n+ 乙 <kbd>\n\n- 己\n\n', true],
  ] as const)('keeps a protected list and the list next to it as they are: %j with %j', (source, clip, expected, reopens) => withApp(app =>
    pastes(app, above + source, { empty: 0 }, clip, above + expected, reopens, [{ after: '行' }, '字', (above + expected).replace('行', '行字')])), 30000);

  // The other way round the protected list is there already. The new list gets another marker.
  it.concurrent.each([
    ['甲\n\n\n\n- 乙 <kbd>\n', { empty: 0 }, ['-', ' ', '丙'], '甲\n\n* 丙\n\n- 乙 <kbd>\n'], ['甲\n\n\n\n1. 乙 <kbd>\n', { empty: 0 }, ['1', '.', ' ', '丙'], '甲\n\n1) 丙\n\n1. 乙 <kbd>\n'],
    ['- 乙 <kbd>\n\n甲\n', { before: '甲' }, ['-', ' ', '丙'], '- 乙 <kbd>\n\n* 丙甲\n'], ['*  乙 <kbd>\n\n甲\n\n+ 丁 <kbd>\n', { before: '甲' }, ['-', ' ', '丙'], '*  乙 <kbd>\n\n- 丙甲\n\n+ 丁 <kbd>\n'],
  ] as [string, Place, string[], string][])('gives a typed list another marker than the protected one next to it: %j', (source, where, keys, expected) => withApp(async app => {
    const between = (text: string) => above + text + below;
    await app.open(between(source));
    await app.place(where);
    for (const key of keys) await app.press(key);
    expect((await app.state()).text).toBe(between(expected));
    await app.reopens(between(expected));
    for (const _key of keys) await app.undo();
    expect((await app.state()).text).toBe(between(source));
  }), 30000);

  // Only a fence keeps indented code out of the protected list above it. Nothing else changes.
  it('fences the indented code below a protected list, and nothing else', () => withApp(app =>
    pastes(app, above + '段\n\n    码\n    马\n' + below, { after: '段' }, '\n\n' + html, above + `段\n\n${html}\n\n\`\`\`\n码\n马\n\`\`\`\n` + below, true)), 30000);

  // The line endings of the file, whatever the other program had. Nothing else of the file changes.
  const clips = { 块: '<div>\n甲\n</div>', 注释: '<!-- 甲\n乙 -->', 折叠: '<details>\n<summary>甲</summary>\n\n乙\n\n</details>', 引用: '> <div>\n> 甲\n> </div>', 列表: html,
    行内: '甲 <span\ntitle="乙">丁</span> 戊', 代码: '丁\n\n```\n甲\n\n乙\n```\n\n戊' };
  it.concurrent.each(Object.entries(clips).flatMap(([name, clip]) => [[name, 'LF', '\r\n', clip], [name, 'CRLF', '\n', clip]] as const))(
    'pastes %s into a file with %s and text with %j', (_name, file, eol, clip) => withApp(app => {
      const inFile = (text: string) => file === 'CRLF' ? crlf(text) : text, source = inFile(above + '段\n\n\n\n' + below.slice(1));
      return pastes(app, source, { empty: 0 }, clip.replaceAll('\n', eol), inFile(above + '段\n\n' + clip + '\n\n' + below.slice(1)), true);
    }), 30000);

  // A file can have more than one kind. A block that was copied from it comes back as it was.
  it.concurrent.each(['块', '注释', '列表'] as const)('keeps the line endings of pasted text when the file has them, too: %s', name => withApp(app => {
    const text = (block: string) => above + '段\n\n' + block + '\n\n' + below.slice(1) + '\n<!-- 丁\r\n-->\n';
    return pastes(app, text(''), { empty: 0 }, crlf(clips[name]), text(crlf(clips[name])), true, [{ after: '行' }, '字', text(crlf(clips[name])).replace('行', '行字')]);
  }), 30000);

  it('keeps the line endings of the file when a pasted block is edited', () => withApp(async app => {
    const source = above + '段\n\n\n\n' + below.slice(1), text = (block: string) => above + '段\n\n' + block + '\n\n' + below.slice(1);
    await app.open(source);
    await app.place({ empty: 0 });
    await app.paste('<div>\r\n甲\r\n</div>');
    expect((await app.state()).text).toBe(text('<div>\n甲\n</div>'));
    // As typing into the source of the block does it, which has the line endings of the clipboard.
    await app.page.evaluate(() => {
      const view = (window as any).fileApp.surface.richView();
      view.state.doc.forEach((node: any, at: number) => {
        if (node.type.name === 'croquill_raw_block') view.dispatch(view.state.tr.setNodeAttribute(at, 'value', node.attrs.value.replace('甲', '甲\r\n乙')));
      });
    });
    expect((await app.state()).text).toBe(text('<div>\n甲\n乙\n</div>'));
    expect((await app.undo()).text).toBe(text('<div>\n甲\n</div>'));
    expect((await app.undo()).text).toBe(source);
  }), 30000);

  // Code has lines of its own. In a table cell each of its line endings is a tag, in a paragraph a line ending.
  const table = '|左|右|\n|:-|-:|\n|一|二|\n|三|四|\n';
  it.concurrent.each([
    [table, '一', '    x\n    y', table.replace('一', '一x<br />y')], [table, '一', '```\nx\ny\n```', table.replace('一', '一x<br />y')],
    [table, '一', '```\r\nx\r\n\r\ny\r\n```', table.replace('一', '一x<br /><br />y')], [table, '左', '```js\nx\ny\n```', table.replace('左', '左x<br />y')],
    [table, '一', '$$\nx\ny\n$$', table.replace('一', '一x<br />y')],
    ['甲\n', '甲', '```\nx\ny\n```', '甲x\ny\n'], ['> 甲\n> 乙\n', '甲', '```\nx\ny\n```', '> 甲x\n> y\n> 乙\n'], ['# 甲\n', '甲', '```\nx\ny\n```', '# 甲x<br />y\n'],
  ])('pastes code into the text of %j after %j', (source, after, clip, expected) => withApp(app =>
    pastes(app, above + source + below, { after }, clip, above + expected + below, true)), 30000);

  // Work order 19: a parser drops the spaces around a line. `selected` ends what the pasted text takes the place of.
  const line = (text: string) => `${above}${text}\n\n\n\n1) 尾\n`, inEmpty = (text: string) => `${above}hello\n\n${text}\n\n1) 尾\n`, cells = `${above}|甲|乙|\n|-|-|\n|丙|丁|\n`;
  it.concurrent.each([
    [line('hello'), { after: 'hello' }, ' world', line('hello world')], [line('hello'), { after: 'hello' }, 'world ', line('helloworld ')],
    [line('hello'), { after: 'hello' }, '  a **b** ', line('hello  a **b** ')], [line('hello'), { after: 'hello' }, '\tx', line('hello\tx')],
    [line('hello'), { after: 'hello' }, ' ', line('hello ')], [line('hello'), { after: 'he' }, ' p ', line('he p o'), { after: 'hell' }],
    // Not a paragraph: as before.
    [line('hello'), { after: 'hello' }, ' - 项', line('hello项')], [line('hello'), { after: 'hello' }, ' # 题 ', line('hello题')],
    [line('hello'), { empty: 0 }, ' world', inEmpty(' world')], [line('# hello'), { after: 'hello' }, ' world ', line('# hello world ')],
    // Code in the place of a whole paragraph, as before.
    [line('hello'), { empty: 0 }, '    code', inEmpty('```\ncode\n```')], [line('hello'), { empty: 0 }, '  \tcode ', inEmpty('```\ncode \n```')],
    [line('hello'), { before: 'hello' }, '    code', line('```\ncode\n```'), { after: 'hello' }], [line('hello'), { after: 'hello' }, '    code', line('hello    code')],
    [cells, { after: '丙' }, ' x ', cells.replace('丙', '丙 x ')], [cells.replace('丁', ''), { empty: 0 }, '    x', cells.replace('丁', '    x')],
    // The text and the title of a picture.
    [line('hello'), { empty: 0 }, '![说明](a.png)', inEmpty('![说明](a.png)')], [line('hello'), { empty: 0 }, '![说明](a.png "题")', inEmpty('![说明](a.png "题")')],
    [line('hello'), { empty: 0 }, '甲 ![说明](a.png) 乙', inEmpty('甲 ![说明](a.png) 乙')], [line('hello'), { empty: 0 }, ' 甲 ![说明](a.png "题") 乙 ', inEmpty(' 甲 ![说明](a.png "题") 乙 ')],
    // A table that is a header alone stays one.
    [line('hello'), { empty: 0 }, '|甲|乙|\n|-|-|', inEmpty('\n\n| 甲  | 乙  |\n| :- | :- |')],
  ] as [string, Place, string, string, Place?][])('pastes into %j at %j the text %j', (source, where, clip, expected, selected) => withApp(async app => {
    for (const isPlain of [false, true]) {
      await app.open(source);
      await app.place(where, selected);
      // Ctrl+Shift+V.
      if (isPlain) await app.page.keyboard.down('Shift');
      await app.paste(clip);
      if (isPlain) await app.page.keyboard.up('Shift');
      expect((await app.state()).text).toBe(expected);
      await app.reopens(expected);
      expect((await app.undo()).text).toBe(source);
      expect((await app.redo()).text).toBe(expected);
    }
  }), 40000);

  // With a format of its own the text is pasted as before.
  it.concurrent.each([
    ['<p>甲 <img src="https://a.b/c.png" alt="说明"> 乙</p>', 'text/html', '甲 ![说明](https://a.b/c.png "说明") 乙'], ['<b>x</b>', 'text/html', '**x**'],
    ['{"mode":"js"}', 'vscode-editor-data', '\n\n```js\n x \n```'],
  ])('pastes %j as %s', (data, type, expected) => withApp(async app => {
    await app.open(line('hello'));
    await app.place({ after: 'hello' });
    await app.paste(' x ', { [type]: data });
    expect((await app.state()).text).toBe(line('hello' + expected));
  }), 30000);

  // Copied in Croquill and pasted there.
  it.concurrent.each(['![说明](a.png)', '![说明](a.png "题")', '甲 ![说明](a.png) 乙', '甲 ![说明](a.png "题") 乙', '|甲|乙|\n|:-|:-|'])('copies and pastes %j', text => withApp(async app => {
    const source = `${text}\n\n尾\n`;
    await app.open(source);
    await app.page.keyboard.press('Control+a');
    const copied = await app.copy();
    for (const letter of '说明题') if (text.includes(letter)) expect(copied['text/plain'], letter).toContain(letter);
    await app.place({ after: '尾' });
    for (const key of ['Enter', '隔', 'Enter']) await app.press(key);
    await app.paste(copied['text/plain'], copied);
    // A copied table gets the default spelling.
    expect((await app.state()).text).toBe(`${source}\n隔\n\n${source.replace('|甲|乙|\n|:-|:-|', '| 甲  | 乙  |\n| :- | :- |')}`);
  }), 30000);

  // The marks for empty paragraphs are only for the writer. A block with half a tag keeps its spelling, also
  // when the number of blocks changes.
  it.concurrent.each([
    ['>甲 <kbd>K</kbd>\n>\n>\n>\n>乙\n', { after: '<kb' }, ['x'], '>甲 <kbxd>K</kbd>\n>\n>\n>\n>乙\n\n丙\n'],
    ['> [!TIP]\n>甲\n>\n>\n>\n>乙\n', { after: '乙' }, [...'<kbd>'], '> [!TIP]\n>甲\n>\n>\n>\n>乙<kbd>\n\n丙\n'],
    ['*  甲 <kbd>K</kbd>\n   + 子\n*  乙\n', { after: '<kb' }, ['x'], '*  甲 <kbxd>K</kbd>\n   + 子\n*  乙\n\n丙\n'],
  ] as [string, Place, string[], string][])('leaves a block with half a tag at the end of the file: %j', (source, where, keys, expected) => withApp(async app => {
    await app.open(above + source);
    await app.place(where);
    for (const key of keys) await app.press(key);
    const broken = (await app.state()).text;
    await app.place({ after: keys.length > 1 ? '乙<kbd>' : '乙' });
    for (const key of ['Enter', 'Enter', '丙']) await app.press(key);
    expect((await app.state()).text).toBe(above + expected);
    for (let step = 0; step < 3; step++) expect((await app.undo()).text).not.toMatch(/<!--/);
    expect((await app.state()).text).toBe(broken);
    for (const _key of keys) await app.undo();
    expect((await app.state()).text).toBe(above + source);
  }), 40000);

  // The last way to write a document is used when no text reads back as the editor has it. The blocks that
  // were not touched still have their source, also after one more edit. A text that has not each letter once
  // is never used. None of this should ever happen, so the test makes it happen.
  it.concurrent.each([['is whole', null], ['loses a letter', ''], ['repeats a letter', '乙乙']] as const)('writes block by block at last, if the result %s', (_what, spoiled) => withApp(async app => {
    const source = above + '* 甲\n* 丑\n\n乙  \n丙\n' + below;
    await app.open(source);
    await app.page.evaluate(spoiled => {
      const { surface } = (window as any).fileApp, parse = surface.parseRich.bind(surface), anew = surface.serializeAnew.bind(surface);
      surface.forceFullSerialization = true;
      // Only a whole document has the first block in it.
      surface.parseRich = (text: string) => parse(text.includes('首') ? '坏' : text);
      surface.serializeAnew = (serialized: string, written: string, accepts: unknown, byBlocks: () => { text: string }) => anew(serialized, written, accepts, () => {
        const blocks = byBlocks();
        return spoiled === null ? blocks : { ...blocks, text: blocks.text.replace('乙', spoiled) };
      });
    }, spoiled);
    for (const [after, expected] of [['乙', source.replace('乙', '乙字')], ['尾', source.replace('乙', '乙字').replace('尾', '尾字')]]) {
      await app.place({ after });
      await app.press('字');
      const { text } = await app.state();
      if (spoiled === null) expect(text).toBe(expected);
      for (const letter of '首中行甲丑乙丙左右一二尾') expect(text.split(letter), letter + ' in ' + JSON.stringify(text)).toHaveLength(2);
    }
  }), 30000);

  // The same for one block, with and without half a tag in it.
  it.concurrent.each([['loses', '', ''], ['repeats', '', '乙乙'], ['loses', '<kbd>', ''], ['repeats', '<kbd>', '乙乙']] as const)(
    'writes a block anew when keeping its spelling %s a letter, with %j in the block', (_what, tag, spoiled) => withApp(async app => {
      const source = above + '- 甲\n- 乙\n' + below;
      await app.open(source);
      await app.place({ after: '乙' });
      for (const key of tag) await app.press(key);
      await app.page.evaluate(spoiled => {
        const { surface } = (window as any).fileApp, own = surface.serializeRichDocument.bind(surface);
        surface.serializeRichDocument = (...args: unknown[]) => own(...args).replace('乙', spoiled);
      }, spoiled);
      await app.place({ after: '甲' });
      await app.press('字');
      expect((await app.state()).text).toBe(source.replace('甲', '甲字').replace('乙', '乙' + tag));
    }), 30000);

  // Undo brings back the lists with the numbers, bullets and checkboxes they had.
  it.concurrent.each([
    ['1. 甲\n   - 乙\n', undefined, { after: '乙' }, 1], ['1. [ ] 甲\n2. [ ] 乙\n3. [ ] 丙\n', '丙', { before: '乙' }, 2], ['1. [ ] 甲\n   - [ ] 乙\n', '乙', { after: '乙' }, 2],
    ['- 甲\n  1. 乙\n  2. 丙\n', undefined, { after: '乙' }, 1],
  ] as [string, string | undefined, Place, number][])('undoes a move in %j with a click on %j', (source, tick, where, steps) => withApp(async app => {
    const original = above + source + below, texts = [original];
    /** What the editor shows in front of each item. */
    const labels = () => app.page.evaluate(() => {
      const found: string[] = [];
      (window as any).fileApp.surface.richView().state.doc.descendants((node: any) => { if (node.type.name === 'list_item') found.push([node.attrs.listType, node.attrs.label, node.attrs.checked, node.textContent].join()); });
      return found;
    });
    await app.open(original);
    const shown = [await labels()];
    if (tick) { texts.push((await app.tick(tick)).text); shown.push(await labels()); }
    await app.place(where);
    await app.press('Shift+Tab');
    texts.push((await app.state()).text); shown.push(await labels());
    expect(texts).toHaveLength(steps + 1);
    for (let step = steps - 1; step >= 0; step--) {
      expect((await app.undo()).text).toBe(texts[step]);
      expect(await labels()).toEqual(shown[step]);
    }
    for (let step = 1; step <= steps; step++) {
      expect((await app.redo()).text).toBe(texts[step]);
      expect(await labels()).toEqual(shown[step]);
    }
    for (let step = 0; step < steps; step++) await app.undo();
    // Another edit then does not make an ordered list of it.
    await app.place({ after: '乙' });
    await app.press('字');
    expect((await app.state()).text).toBe(original.replace('乙', '乙字'));
  }), 40000);
});
