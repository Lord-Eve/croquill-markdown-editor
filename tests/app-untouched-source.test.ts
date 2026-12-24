import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';
import { App, type Place } from './app-editor-fixture';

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

  async function withApp(run: (app: App) => Promise<void>) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    try { await run(new App(page, baseURL)); } finally {
      await page.evaluate(() => (window as any).fileApp?.surface.destroy()).catch(() => {});
      await page.close();
    }
  }

  // Sentinels: every one of these spellings differs from the default one.
  const above = '* 首\n\n中  \n行\n\n', below = '\n|左|右|\n|-|-|\n|一|二|\n\n+ 尾\n';
  const between = (source: string) => source.includes('\r\n')
    ? above.replaceAll('\n', '\r\n') + source + below.replaceAll('\n', '\r\n') : above + source + below;
  const inside = between;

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
      // Typed and deleted again, a space leaves nothing behind and the other lines alone.
      ['甲  \n乙\n', { after: '乙' }, [' ', 'Backspace'], '甲  \n乙\n', '丙', '甲  \n乙丙\n'],
      ['>甲  \n>乙\n', { before: '乙' }, [' ', 'Backspace'], '>甲  \n>乙\n', '丙', '>甲  \n>丙乙\n'],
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
    // What the edited block now is depends on its neighbours, or the other way round.
    'next to others': [
      // Without a blank line below it, a heading or a list item could not become a paragraph.
      ['# 甲\n乙\n', { before: '甲' }, ['Backspace'], '甲\n\n乙\n', '丙', '丙甲\n\n乙\n'],
      ['甲\n# 乙\n丙\n', { before: '乙' }, ['Backspace'], '甲\n\n乙\n\n丙\n', '丁', '甲\n\n丁乙\n\n丙\n'],
      ['甲\n* 乙\n* 丙\n', { before: '乙' }, ['Backspace'], '甲\n\n乙\n\n* 丙\n', '丁', '甲\n\n丁乙\n\n* 丙\n'],
      ['甲\n> 乙\n', { before: '乙' }, ['Backspace'], '甲\n\n乙\n', '丁', '甲\n\n丁乙\n'],
      ['> 甲\n> # 乙\n> 丙\n', { before: '乙' }, ['Backspace'], '> 甲\n>\n> 乙\n>\n> 丙\n', '丁', '> 甲\n>\n> 丁乙\n>\n> 丙\n'],
      ['- 甲\n  # 乙\n  丙\n', { before: '乙' }, ['Backspace'], '- 甲\n\n  乙\n\n  丙\n', '丁', '- 甲\n\n  丁乙\n\n  丙\n'],
      ['# 甲\n乙\n', { after: '甲' }, ['Enter', '丙'], '# 甲\n\n丙\n\n乙\n', '丁', '# 甲\n\n丙丁\n\n乙\n'],
      ['# 甲\n乙\n', { after: '甲' }, ['字'], '# 甲字\n乙\n', '丁', '# 甲字丁\n乙\n'],
      // An indented block stays as it is below a new list, and stays out of it.
      ['甲\n\n    码\n', { before: '甲' }, ['-', ' '], '-    甲\n\n    码\n', '丙', '-    丙甲\n\n    码\n'],
      ['甲\n\n    码\n', { before: '甲' }, ['1', '.', ' '], '1.   甲\n\n    码\n', '丙', '1.   丙甲\n\n    码\n'],
      ['甲\n\n  乙\n', { before: '甲' }, ['-', ' '], '-  甲\n\n  乙\n', '丁', '-  丁甲\n\n  乙\n'],
      // Right below indented code an empty item would be read as text.
      ['    码\n\n* 甲\n', { before: '甲' }, ['Enter'], '    码\n\n* <br />\n* 甲\n', '丙', '    码\n\n* <br />\n* 丙甲\n'],
      ['    码\n\n> * 甲\n', { before: '甲' }, ['Enter'], '    码\n\n> * <br />\n> * 甲\n', '丙', '    码\n\n> * <br />\n> * 丙甲\n'],
      // Two spaces would make the paragraph part of the list.
      ['- 甲\n\n乙\n', { before: '乙' }, [' ', ' '], '- 甲\n\n&#x20; 乙\n', '丁', '- 甲\n\n&#x20; 丁乙\n'],
      // Two lists with the same marker would become one. The new one takes another marker.
      ['甲\n\n\n\n- 乙\n  + 丙\n', { empty: 0 }, ['-', ' '], '甲\n\n*\n\n- 乙\n  + 丙\n', '丁', '甲\n\n* 丁\n\n- 乙\n  + 丙\n'],
      ['甲\n\n\n\n3. 乙\n4. 丙\n', { empty: 0 }, ['1', '.', ' '], '甲\n\n1)\n\n3. 乙\n4. 丙\n', '丁', '甲\n\n1) 丁\n\n3. 乙\n4. 丙\n'],
      // With both markers of an ordered list taken, the one below changes its marker and nothing else.
      ['1) 甲\n\n\n\n1.  乙\n    * 丙\n2.  戊\n', { empty: 0 }, ['1', '.', ' '], '1) 甲\n\n1.\n\n1)  乙\n    * 丙\n2)  戊\n', '丁', '1) 甲\n\n1. 丁\n\n1)  乙\n    * 丙\n2)  戊\n'],
      ['> 甲\n>\n>\n>\n> - 乙\n>   + 丙\n', { empty: 0 }, ['-', ' '], '> 甲\n>\n> *\n>\n> - 乙\n>   + 丙\n', '丁', '> 甲\n>\n> * 丁\n>\n> - 乙\n>   + 丙\n'],
      ['* 甲\n\n乙\n\n* 丙\n', { after: '乙' }, ['Backspace', 'Backspace'], '- 甲\n\n* 丙\n', '丁', '- 甲丁\n\n* 丙\n'],
      ['甲\n\n\n\n\n\n- 乙\n', { empty: 0 }, ['-', 'Enter'], '甲\n\n-\n\n<br />\n\n- 乙\n', '丁', '甲\n\n- 丁\n\n<br />\n\n- 乙\n'],
      ['甲\n\n\n\n\n\n* 乙\n', { empty: 0 }, ['-', 'Enter'], '甲\n\n-\n\n\n\n* 乙\n', '丁', '甲\n\n- 丁\n\n\n\n* 乙\n'],
      ['> [!NOTE]\n> - 甲\n', { before: '甲' }, ['Enter'], '> [!NOTE]\n>\n> - \n> - 甲\n', '丙', '> [!NOTE]\n>\n> - \n> - 丙甲\n'],
      ['- | a |\n  | - |\n  | 1 |\n', { after: '1' }, ['Enter'], '- | a |\n  | - |\n  | 1 |\n\n  <br />\n', '丙', '- | a |\n  | - |\n  | 1 |\n\n  丙\n'],
      ['-   甲\n    - 乙\n    - 丙\n', { before: '丙' }, ['Tab'], '-   甲\n    - 乙\n      - 丙\n', '丁', '-   甲\n    - 乙\n      - 丁丙\n'],
      // The next heading only gets another ID. The spaces after the paragraph above are not on screen.
      ['# 同\n\n同\n--\n', { after: '同' }, ['甲'], '# 同甲\n\n同\n--\n', '丁', '# 同甲丁\n\n同\n--\n'],
      ['甲  \n\n乙\n\n丙\n', { after: '乙' }, ['Enter'], '甲  \n\n乙\n\n\n\n丙\n', '丁', '甲  \n\n乙\n\n丁\n\n丙\n'],
      // A broken tag in a block changes nothing about the lines right above and below it.
      ['丙\n# 甲 <kbd>K</kbd> 乙\n丁\n', { after: '<kb' }, ['x'], '丙\n# 甲 <kbxd>K</kbd> 乙\n丁\n', 'y', '丙\n# 甲 <kbxyd>K</kbd> 乙\n丁\n'],
      ['丙\n* 甲 <kbd>K</kbd> 乙\n# 丁\n', { after: '<kb' }, ['x'], '丙\n* 甲 <kbxd>K</kbd> 乙\n# 丁\n', 'y', '丙\n* 甲 <kbxyd>K</kbd> 乙\n# 丁\n'],
      ['* 丙\n>甲 <kbd>K</kbd> 乙\n* 丁\n', { after: '<kb' }, ['x'], '* 丙\n>甲 <kbxd>K</kbd> 乙\n* 丁\n', 'y', '* 丙\n>甲 <kbxyd>K</kbd> 乙\n* 丁\n'],
      ['丙\n|甲 <kbd>K</kbd>|乙|\n|:-|-:|\n|戊|己|\n* 丁\n', { after: '<kb' }, ['x'], '丙\n|甲 <kbxd>K</kbd>|乙|\n|:-|-:|\n|戊|己|\n* 丁\n', 'y',
        '丙\n|甲 <kbxyd>K</kbd>|乙|\n|:-|-:|\n|戊|己|\n* 丁\n'],
      // The space in front of the paragraph is not part of the protected block above it.
      ['1. 甲\n\n   乙\n[TOC]\n\n 丙\n-   丁\n', { before: '丙' }, ['Enter'], '1. 甲\n\n   乙\n[TOC]\n\n<br />\n\n 丙\n-   丁\n', '戊', '1. 甲\n\n   乙\n[TOC]\n\n<br />\n\n 戊丙\n-   丁\n'],
    ],
    // The other cells of a table, also when there are several with the same text or with none.
    cells: [
      ['|甲|乙|丙|\n|:-|-:|-|\n|丁|||\n||||\n', { empty: 0 }, ['字'], '|甲|乙|丙|\n|:-|-:|-|\n|丁|字||\n||||\n', '文', '|甲|乙|丙|\n|:-|-:|-|\n|丁|字文||\n||||\n'],
      ['|甲|乙|丙|\n|:-|-:|-|\n|丁|||\n||||\n', { after: '丁' }, ['Backspace'], '|甲|乙|丙|\n|:-|-:|-|\n||||\n||||\n', '文', '|甲|乙|丙|\n|:-|-:|-|\n|文|||\n||||\n'],
      // Without pipes at its edges a row cannot have an empty cell there.
      ['甲|乙\n-|-\n丁|戊\n己|庚\n', { after: '丁' }, ['Backspace'], '甲|乙\n-|-\n|   | 戊 |\n己|庚\n', '文', '甲|乙\n-|-\n| 文 | 戊 |\n己|庚\n'],
      ['|是|是|否|\n|:-|-:|-|\n|否|否|否|\n', { after: '是' }, ['字'], '|是字|是|否|\n|:-|-:|-|\n|否|否|否|\n', '文', '|是字文|是|否|\n|:-|-:|-|\n|否|否|否|\n'],
    ],
    // Characters in the edited block itself.
    text: [
      // Another line of the paragraph that could start a block by itself has no backslash, and gets none,
      // also when it is the edited one. Only another start can need it.
      ['甲\n3) 乙\n', { after: '乙' }, ['字'], '甲\n3) 乙字\n', '丙', '甲\n3) 乙字丙\n'],
      ['- 甲\n  3. **乙**\n- 丙\n', { before: '**' }, ['字'], '- 甲\n  3. 字**乙**\n- 丙\n', '丁', '- 甲\n  3. 字丁**乙**\n- 丙\n'],
      ['甲\n    - 乙\n丙\n', { after: '乙' }, ['字'], '甲\n    - 乙字\n丙\n', '丁', '甲\n    - 乙字丁\n丙\n'],
      ['*  [X] 甲  \n   3. 乙\n', { after: '乙' }, [' '], '*  [X] 甲  \n   3. 乙 \n', '丁', '*  [X] 甲  \n   3. 乙 丁\n'],
      ['>甲  \n>3. 乙\n', { after: '乙' }, ['Backspace'], '>甲  \n>3\\. \n', '丁', '>甲  \n>3\\. 丁\n'],
      ['甲\n2. 乙\n', { after: '2' }, ['Backspace', '1'], '甲\n1\\. 乙\n', '丙', '甲\n1丙. 乙\n'],
      ['甲\n3. 乙\n', { after: '甲' }, ['字'], '甲字\n3. 乙\n', '丙', '甲字丙\n3. 乙\n'],
      ['>甲\n> 3) 乙\n>丁\n', { after: '丁' }, ['字'], '>甲\n> 3) 乙\n>丁字\n', '丙', '>甲\n> 3) 乙\n>丁字丙\n'],
      ['*  甲\n   7. 乙\n*  丁\n', { after: '甲' }, ['字'], '*  甲字\n   7. 乙\n*  丁\n', '丙', '*  甲字丙\n   7. 乙\n*  丁\n'],
      ['甲\n3. 乙\n==\n', { after: '甲' }, ['字'], '甲字\n3. 乙\n==\n', '丙', '甲字丙\n3. 乙\n==\n'],
      ['甲\n3. 乙\n', { after: '甲' }, ['Backspace', 'Delete'], '3\\. 乙\n', '丙', '丙3. 乙\n'],
      ['甲\n**乙**\n3. 丁\n', { after: '甲' }, ['Delete'], '甲**乙**\n3. 丁\n', '丙', '甲丙**乙**\n3. 丁\n'],
      ['>己\n> 3. 甲\n>乙**丙**\n> 7) 丁\n', { after: '乙' }, ['Shift+Enter'], '>己\n> 3. 甲\n>乙\n>**丙**\n> 7) 丁\n', '戊', '>己\n> 3. 甲\n>乙\n>戊**丙**\n> 7) 丁\n'],
      ['甲`乙`  \n3. **丁**\n==\n', { after: '甲' }, ['Delete'], '甲乙`  \n3. **丁**\n==\n', '丙', '甲丙乙`  \n3. **丁**\n==\n'],
      // At the start of a paragraph or a list item the line needs one.
      ['甲\n3. **乙**\n7) 丁\n', { after: '甲' }, ['Enter'], '甲\n\n3\\. **乙**\n7) 丁\n', '丙', '甲\n\n丙3. **乙**\n7) 丁\n'],
      ['>  甲\n>3. **乙**\n>7) 丁\n', { after: '甲' }, ['Enter'], '>  甲\n>\n>3\\. **乙**\n>7) 丁\n', '丙', '>  甲\n>\n>丙3. **乙**\n>7) 丁\n'],
      ['*  甲\n   7. 戊\n*  丁\n   3. 己\n   ~~~\n   庚\n   ~~~\n', { after: '丁' }, ['Enter'], '*  甲\n   7. 戊\n*  丁\n*  3\\. 己\n   ~~~\n   庚\n   ~~~\n', '丙', '*  甲\n   7. 戊\n*  丁\n*  丙3. 己\n   ~~~\n   庚\n   ~~~\n'],
      // A line further down in an item that needs a backslash.
      ['*  甲\n   乙\n*  丁\n', { before: '乙' }, ['#', ' '], '*  甲\n   \\# 乙\n*  丁\n', '丙', '*  甲\n   \\# 丙乙\n*  丁\n'],
      // These edits do not change the syntax tree.
      ['[甲](http://a.b)\n', { after: 'a.b' }, [' '], '[甲](http://a.b )\n', 'c', '[甲](http://a.b c)\n'],
      ['> [!NOTE]\n>甲  \n>乙 [丙](http://a.b)\n>\n>* 丁\n', { after: 'a.b' }, [' '], '> [!NOTE]\n>甲  \n>乙 [丙](http://a.b )\n>\n>* 丁\n', 'c', '> [!NOTE]\n>甲  \n>乙 [丙](http://a.b c)\n>\n>* 丁\n'],
      ['|==甲==|[乙](http://a.b)|\n|-|-|\n|丙|丁|\n', { after: 'a.b' }, [' '], '|==甲==|[乙](http://a.b )|\n|-|-|\n|丙|丁|\n', 'c', '|==甲==|[乙](http://a.b c)|\n|-|-|\n|丙|丁|\n'],
      ['甲  \n\\*乙\n', { after: '\\' }, ['Backspace'], '甲  \n*乙\n', '丙', '甲  \n丙*乙\n'],
      ['# 甲\n', { after: '甲' }, [' ', '#'], '# 甲 \\#\n', '丙', '# 甲 #丙\n'],
      // The lines of a heading with an underline could start another block, too.
      ['甲  \n乙\n==\n', { before: '甲' }, ['>'], '\\>甲  \n乙\n==\n', '丙', '\\>丙甲  \n乙\n==\n'],
      ['甲  \n乙\n==\n', { before: '乙' }, ['#', ' '], '甲  \n\\# 乙\n==\n', '丙', '甲  \n\\# 丙乙\n==\n'],
      ['甲 乙\n--\n', { before: '甲' }, ['Delete', ' ', '-'], '##  - 乙\n', '丙', '##  -丙 乙\n'],
      // With a tag in the document an edit is first tried right in its old source.
      ['甲 <kbd>K</kbd>\n\n乙\n', { before: '乙' }, [' ', '#', ' '], '甲 <kbd>K</kbd>\n\n \\# 乙\n', '丙', '甲 <kbd>K</kbd>\n\n \\# 丙乙\n'],
      ['> [!NOTE]\n> 甲<br>乙\n>\n> 丙 丁\n', { before: '丙' }, ['Delete', ' ', '-'], '> [!NOTE]\n> 甲<br>乙\n>\n>  \\- 丁\n', '戊', '> [!NOTE]\n> 甲<br>乙\n>\n>  -戊 丁\n'],
      // Two dashes make a line with the marker in front of them.
      ['- 甲\n- 乙\n', { after: '甲' }, ['Enter', '-', '-'], '- 甲\n- \\--\n- 乙\n', '丙', '- 甲\n- --丙\n- 乙\n'],
      ['1. 甲\n\n1) [ ] 乙\n2) [x] 丙\n', { after: '乙' }, ['Enter'], '1. 甲\n\n1) [ ] 乙\n2) [ ] <br />\n3) [x] 丙\n', '丁', '1. 甲\n\n1) [ ] 乙\n2) [ ] 丁\n3) [x] 丙\n'],
      ['甲\n', { before: '甲' }, ['$', '$'], '\\$$甲\n', '丙', '\\$$丙甲\n'],
      ['甲\n', { after: '甲' }, ['\u00a0'], '甲\u00a0\n', '丁', '甲\u00a0丁\n'],
      [' 甲\n乙\n--\n', { before: '甲' }, ['-', 'Enter'], '- 甲\n  乙\n  -\n', '丁', '- 丁甲\n  乙\n  -\n'],
      ['* 甲 乙\r\n  $丙 丁\r\n', { after: '甲' }, ['$'], '* 甲$ 乙\r\n  $丙 丁\r\n', '戊', '* 甲$戊 乙\r\n  $丙 丁\r\n'],
      ['![甲](a.png)\r\n乙\r\n==\r\n', { before: '乙' }, ['#'], '![甲](a.png)\r\n#乙\r\n==\r\n', '丁', '![甲](a.png)\r\n#丁乙\r\n==\r\n'],
    ],
    // The other lines of a list or a quote while one item moves or is added. New lines are indented as
    // far as the text of the item they belong to: a checkbox does not count, and neither does the space
    // that a `>` takes along.
    items: [
      ['* [ ] 甲\n* [X] 乙\n* [ ] 丙\n', { after: '丙' }, ['Tab'], '* [ ] 甲\n* [X] 乙\n  * [ ] 丙\n', '丁', '* [ ] 甲\n* [X] 乙\n  * [ ] 丙丁\n'],
      ['>* 甲\n>* 乙\n>   1) 子\n>\n>丙\n', { after: '乙' }, ['Tab'], '>* 甲\n>   * 乙\n>     1. 子\n>\n>丙\n', '丁', '>* 甲\n>   * 乙丁\n>     1. 子\n>\n>丙\n'],
      ['> [!TIP]\n>1) 甲\n>2) 乙\n>\n>丙  \n>丁\n', { after: '乙' }, ['Tab'], '> [!TIP]\n>1) 甲\n>    1) 乙\n>\n>丙  \n>丁\n', '戊', '> [!TIP]\n>1) 甲\n>    1) 乙戊\n>\n>丙  \n>丁\n'],
      // A table or a paragraph right below a list would be part of its last item.
      ['1. 甲\n   - 子\n2. 乙\n\n   | a | b |\n   | - | - |\n   | c | d |\n', { before: '乙' }, ['Backspace', 'Backspace'],
        '1. 甲\n   - 子\n   - 乙\n\n   | a | b |\n   | - | - |\n   | c | d |\n', '丁', '1. 甲\n   - 子\n   - 丁乙\n\n   | a | b |\n   | - | - |\n   | c | d |\n'],
      ['*  甲\n*  乙\n   + 子\n*  丙\n', { before: '丙' }, ['Tab'], '*  甲\n*  乙\n   + 子\n   + 丙\n', '丁', '*  甲\n*  乙\n   + 子\n   + 丁丙\n'],
      ['* [ ] 甲\n* [X] 乙\n  * [ ] 子\n* [ ] 丙\n', { after: '丙' }, ['Enter'], '* [ ] 甲\n* [X] 乙\n  * [ ] 子\n* [ ] 丙\n* [ ] <br />\n', '丁', '* [ ] 甲\n* [X] 乙\n  * [ ] 子\n* [ ] 丙\n* [ ] 丁\n'],
      // A new paragraph of an item goes in as far as the item does.
      ['*  甲乙\n*  丙\n   1) 子\n', { after: '甲' }, ['Enter', 'Backspace'], '*  甲\n\n   乙\n*  丙\n   1) 子\n', '丁', '*  甲\n\n   丁乙\n*  丙\n   1) 子\n'],
      ['>* [ ] 甲乙\n>* [X] 丙\n', { after: '甲' }, ['Enter', 'Backspace'], '>* [ ] 甲\n>\n>   乙\n>* [X] 丙\n', '丁', '>* [ ] 甲\n>\n>   丁乙\n>* [X] 丙\n'],
      // The tag of an empty paragraph stands right behind the marker of its quote. A second space would make
      // it other HTML. In an item it still goes in as far as the item does.
      ['>  *  甲\n>\n>  *  乙\n', { after: '甲' }, ['Enter', 'Enter'], '>  *  甲\n>\n> <br />\n>\n>  *  乙\n', '丁', '>  *  甲\n>\n>  丁\n>\n>  *  乙\n'],
      ['>  甲\n>\n>  *  乙\n>  *  丙\n', { after: '乙' }, ['Enter', 'Backspace'], '>  甲\n>\n>  *  乙\n>\n>     <br />\n>  *  丙\n', '丁', '>  甲\n>\n>  *  乙\n>\n>     丁\n>  *  丙\n'],
      // Without its first item an ordered list gets other numbers. Nothing else of it changes.
      ['3) 甲\n4) 乙  \n   反\n5) [X] 丙\n   ~~~js\n   码\n   ~~~\n', { before: '甲' }, ['Shift+Tab'], '甲\n\n3) 乙  \n   反\n4) [X] 丙\n   ~~~js\n   码\n   ~~~\n', '丁',
        '丁甲\n\n3) 乙  \n   反\n4) [X] 丙\n   ~~~js\n   码\n   ~~~\n'],
      // A list typed right below a list goes on in it. The new item has no checkbox.
      ['* [X] 甲\n* [ ] 乙\n\n\n\n丙\n', { empty: 0 }, ['-', ' '], '* [X] 甲\n* [ ] 乙\n* \n\n丙\n', '丁', '* [X] 甲\n* [ ] 乙\n* 丁\n\n丙\n'],
      // The title of an alert is not in the editor's document. The list below it is like one in any quote.
      ['> [!TIP]\n>* 甲\n>* 乙\n>* 丙\n>  1) 子\n', { after: '乙' }, ['Shift+Tab'], '> [!TIP]\n>* 甲\n>\n>乙\n>\n>* 丙\n>  1) 子\n', '丁', '> [!TIP]\n>* 甲\n>\n>乙丁\n>\n>* 丙\n>  1) 子\n'],
      // The parser has the text of an item start at its checkbox when it does not start with plain characters.
      ['* [ ] **粗** 乙\n* [X] 丙\n', { before: '**粗' }, ['Enter'], '* [ ] <br />\n* [ ] **粗** 乙\n* [X] 丙\n', '丁', '* [ ] <br />\n* [ ] 丁**粗** 乙\n* [X] 丙\n'],
      ['* [X] `码` 乙\n* [ ] 丙\n', { after: '码` ' }, ['Enter'], '* [X] `码` \n* [X] 乙\n* [ ] 丙\n', '丁', '* [X] `码` \n* [X] 丁乙\n* [ ] 丙\n'],
      ['* [X] **粗**\n* [ ] 丙\n* [X] 戊\n', { after: '丙' }, ['Tab'], '* [X] **粗**\n  * [ ] 丙\n* [X] 戊\n', '丁', '* [X] **粗**\n  * [ ] 丙丁\n* [X] 戊\n'],
    ],
  };
  // The same for the last block of a file. The editor has a paragraph of its own below it.
  const tag = [...'<kbd>K</kbd>'];
  tables['the end of the file'] = [
    ['>甲\n>\n>\n>\n>乙  \n>丙\n', { after: '甲' }, tag, '>甲<kbd>K</kbd>\n>\n>\n>\n>乙  \n>丙\n', '丁', '>甲<kbd>K</kbd>丁\n>\n>\n>\n>乙  \n>丙\n'],
    ['3) 甲\n4) 乙\n5) 丙\n', { after: '甲' }, tag, '3) 甲<kbd>K</kbd>\n4) 乙\n5) 丙\n', '丁', '3) 甲<kbd>K</kbd>丁\n4) 乙\n5) 丙\n'],
    ['*  甲\n*  乙\n   + 子\n', { after: '甲' }, tag, '*  甲<kbd>K</kbd>\n*  乙\n   + 子\n', '丁', '*  甲<kbd>K</kbd>丁\n*  乙\n   + 子\n'],
    ['* [ ] 甲\n* [X] 乙\n', { after: '甲' }, tag, '* [ ] 甲<kbd>K</kbd>\n* [X] 乙\n', '丁', '* [ ] 甲<kbd>K</kbd>丁\n* [X] 乙\n'],
    ['> [!TIP]\n>甲\n>\n>* 乙\n', { after: '甲' }, tag, '> [!TIP]\n>甲<kbd>K</kbd>\n>\n>* 乙\n', '丁', '> [!TIP]\n>甲<kbd>K</kbd>丁\n>\n>* 乙\n'],
  ];
  const rows = Object.entries(tables).flatMap(([table, list]) => list.map(row => [table, ...row] as const));

  /** The idle writer after every key, before and after typing, then undo step by step. Afterwards the
   * same keys in one go, saved at once. */
  it.concurrent.each(rows)('table %s: %j at %j with %j', (table, original, where, keys, afterKeys, typed, afterTyping) => withApp(async app => {
    const between = (text: string) => table === 'the end of the file' ? above + text : inside(text), source = between(original);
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

  // Section 4 A 6: blocks that were not right the last time do not take the others along later either.
  it.concurrent.each([
    ['甲\n\n乙\n', '甲', ' ', '乙', '甲 \n\n乙丁\n'],
    ['甲 <kbd>K</kbd>\n\n丙\n', '<kb', 'x', '丙', '甲 <kbxd>K</kbd>\n\n丙丁\n'],
  ])('keeps the rest while another block is edited: %j after %j', (original, first, key, second, expected) => withApp(async app => {
    await app.open(between(original));
    await app.place({ after: first });
    await app.press(key);
    await app.idle();
    await app.place({ after: second });
    await app.press('丁');
    expect((await app.state()).text).toBe(between(expected));
  }), 30000);

  // The same text loaded once more is a document of its own. Nothing of the last one may be left.
  const broken: [original: string, where: Place, key: string][] = [
    ['甲 <kbd>K</kbd> 乙\n\n丙\n', { after: '<kb' }, 'x'], ['* 甲 <kbd>K</kbd> 乙\n* 二\n\n丙\n', { after: '<kb' }, 'x'],
    ['甲\n\n丙\n', { after: '甲' }, ' '], ['甲\n\n丙\n', { before: '甲' }, ' '], ['- 甲 乙\n  - 子\n\n丙\n', { after: '甲' }, 'Enter'],
  ];
  it.concurrent.each(broken.flatMap(row => ['reload', 'another file', 'source mode'].map(way => [...row, way] as const)))(
    'keeps the rest after the text was loaded again: %j at %j with %s, %s', (original, where, key, way) => withApp(async app => {
      await app.open(between(original));
      await app.place(where);
      await app.press(key);
      const { text } = await app.state();
      await app.page.evaluate(async ({ text, way }) => {
        const { surface } = (window as any).fileApp;
        if (way === 'another file') await surface.load('别的文件\n');
        if (way !== 'source mode') { await surface.load(text); return; }
        await surface.setMode('source');
        const at = surface.source.state.doc.length;
        surface.source.dispatch({ changes: { from: at, insert: 'x' } });
        await surface.setMode('rich'); await surface.setMode('source');
        surface.source.dispatch({ changes: { from: at, to: at + 1 } });
        await surface.setMode('rich');
      }, { text, way });
      expect(await app.text()).toBe(text);
      // Not next to the edited block: that one could be written anew together with its neighbours.
      await app.place({ after: '尾' });
      await app.press('丁');
      expect((await app.state()).text).toBe(text.replace('尾', '尾丁'));
      expect((await app.undo()).text).toBe(text);
    }), 30000);

  // Section 4 A 2: a block that was broken for a while gets the spelling of its other lines back.
  it.concurrent.each([
    '甲 <kbd>K</kbd>  \n__乙__\n', '甲 <kbd>K</kbd>\n---\n', '#  甲 <kbd>K</kbd> ##\n', '*  甲 <kbd>K</kbd>\n*  乙\n   + 子\n', '3) 甲 <kbd>K</kbd>\n4) 乙\n',
    '|甲 <kbd>K</kbd>|乙|\n|:-|-:|\n|丙|丁|\n', '>甲 <kbd>K</kbd>\n>\n>\n>\n>乙\n', '> [!TIP]\n>甲 <kbd>K</kbd>\n>\n>* 乙\n',
  ])('writes a repaired block as it was: %j', original => withApp(async app => {
    const source = between(original), edited = source.replace('<kbd>', '<kbxd>');
    await app.open(source);
    await app.place({ after: '<kb' });
    await app.press('x');
    expect((await app.state()).text).toBe(edited);
    await app.place({ after: '尾' });
    await app.press('字');
    expect((await app.state()).text).toBe(edited.replace('尾', '尾字'));
    await app.place({ after: '<kbx' });
    await app.press('Backspace');
    expect((await app.state()).text).toBe(source.replace('尾', '尾字'));
    expect((await app.undo()).text).toBe(edited.replace('尾', '尾字'));
    expect((await app.undo()).text).toBe(edited);
    expect((await app.undo()).text).toBe(source);
  }), 30000);

  // A click on a checkbox changes the checkbox and nothing else of the item.
  it.concurrent.each([
    ['*  [ ] 甲  \n   反\n   1) 子\n*  [X] 乙\n   + 丑\n', '甲', '*  [x] 甲  \n   反\n   1) 子\n*  [X] 乙\n   + 丑\n'],
    ['*  [ ] 甲\n   1) 子\n*  [X] 乙  \n   反\n   + 丑\n', '乙', '*  [ ] 甲\n   1) 子\n*  [ ] 乙  \n   反\n   + 丑\n'],
    ['>* [X] **甲** 文\n>  1) 子\n>* [ ] 乙\n', '甲', '>* [ ] **甲** 文\n>  1) 子\n>* [ ] 乙\n'],
  ])('ticks a task and leaves its lines alone: %j at %s', (original, name, expected) => withApp(async app => {
    const source = between(original);
    await app.open(source);
    await app.page.locator('.milkdown-list-item-block', { hasText: name }).last().locator('.label-wrapper').first().click();
    expect((await app.state()).text).toBe(between(expected));
    await app.reopens(between(expected));
    await app.place({ after: '尾' });
    expect((await app.undo()).text).toBe(source);
  }), 30000);

  // An undone block has new nodes. Its items are still those of the file.
  it.concurrent.each([
    ['* 甲\n* 乙\n* 丙\n', { after: '乙' }, 'Shift+Tab', '* 甲\n\n乙\n\n* 丙\n'],
    ['>* 甲\n>* 乙\n>   1) 子\n>\n>丙\n', { after: '甲' }, 'Shift+Tab', '>甲\n>\n>* 乙\n>   1) 子\n>\n>丙\n'],
    ['+   甲\n\n+   乙\n\n    > 引\n\n+   丙\n', { after: '引' }, 'Shift+Tab', '+   甲\n\n乙\n\n> 引\n\n+   丙\n'],
  ] as [string, Place, string, string][])('knows the items of an undone list: %j at %j with %s', (original, where, key, expected) => withApp(async app => {
    const source = between(original);
    await app.open(source);
    await app.place(where);
    await app.press('Delete');
    await app.idle();
    expect((await app.undo()).text).toBe(source);
    await app.press(key);
    expect((await app.state()).text).toBe(between(expected));
    expect((await app.undo()).text).toBe(source);
  }), 30000);

  // Without its end tag the block goes on to the end of the file for a parser.
  it.concurrent.each([
    ['<pre>\n甲\n</pre>\n', '</pre>'],
    ['<div>\n<!-- 甲 -->\n乙</div>\n', '-->'],
  ])('keeps the rest while the end tag of a protected block is missing: %j', (original, tag) => withApp(async app => {
    const source = between(original), { page } = app;
    await app.open(source);
    await page.locator('.croquill-html-preview').first().click();
    await page.evaluate(tag => {
      const box = document.querySelector('.croquill-html-source:not([hidden])') as HTMLTextAreaElement, at = box.value.indexOf(tag);
      box.setSelectionRange(at, at + tag.length);
    }, tag);
    await page.keyboard.press('Backspace');
    expect((await app.state()).text).toBe(source.replace(tag, ''));
    await page.keyboard.press('Escape');
    // Another block is edited while the tag is still missing.
    await app.place({ after: '尾' });
    await app.press('字');
    expect((await app.state()).text).toBe(source.replace(tag, '').replace('尾', '尾字'));
    for (let step = 0; step < 2; step++) await app.undo();
    expect(await app.text()).toBe(source);
  }), 30000);

  // The parser fails at a reference link. The document it reads next must not end up inside this one.
  it('keeps the rest after a reference link that cannot be read', () => withApp(async app => {
    const source = between('| 甲 | 乙 |\n| - | - |\n| 丙 | 丁 |\n') + '\n<div>\n\n[r]: https://a.b\n\n</div>\n';
    await app.open(source);
    await app.place({ after: '丙' });
    await app.page.keyboard.insertText('[文][r]');
    const edited = source.replace('丙', '丙[文][r]');
    expect((await app.state()).text).toBe(edited);
    await app.place({ after: '尾' });
    await app.press('字');
    expect((await app.state()).text).toBe(edited.replace('尾', '尾字'));
    for (let step = 0; step < 2; step++) await app.undo();
    expect(await app.text()).toBe(source);
  }), 30000);

  // Code with several blank lines in it. A new line goes in as far as the others do.
  it.concurrent.each([
    '*  项\n   ~~~js\n   甲\n\n   乙\n\n   丙\n   ~~~\n*  末\n', '*  项\n\n       甲\n\n       乙\n\n       丙\n\n*  末\n',
    '段\n\n    甲\n\n    乙\n\n    丙\n', '> ~~~\n> 甲\n>\n> 乙\n>\n> 丙\n> ~~~\n>\n>末\n',
  ])('keeps the other lines of code with blank lines: %j', original => withApp(async app => {
    const source = between(original), line = /.*甲\n/.exec(original)![0], indent = line.slice(0, -2);
    await app.open(source);
    await app.place({ after: '甲' });
    await app.press('Enter');
    expect((await app.state()).text).toBe(source.replace(line, line + indent.trimEnd() + '\n'));
    await app.press('字');
    expect((await app.state()).text).toBe(source.replace(line, line + indent + '字\n'));
    for (let step = 0; step < 2; step++) await app.undo();
    expect(await app.text()).toBe(source);
  }), 30000);

  // A dash with nothing but typed spaces behind it is an empty list item to a parser. With an attribute in
  // the document an edit is first tried right in the old source, where nothing puts a backslash.
  it.concurrent.each([
    ['> 下-\n\n# 题 {#id}\n', '> \\-  \n\n# 题 {#id}\n'],
    ['* 甲\n* 下--\n\n# 题 {#id}\n', '* 甲\n* \\--  \n\n# 题 {#id}\n'],
  ])('protects the start of a line that ends with typed spaces: %j', (original, expected) => withApp(async app => {
    await app.open(between(original));
    for (let count = 0; count < 2; count++) { await app.place({ after: original.includes('--') ? '--' : '-' }); await app.press(' '); }
    await app.place({ after: '下' });
    await app.press('Backspace');
    expect((await app.state()).text).toBe(between(expected));
    await app.reopens(between(expected));
    for (let step = 0; step < 3; step++) await app.undo();
    expect(await app.text()).toBe(between(original));
  }), 30000);

  // Right below code a parser takes an empty item for text, so a new list has a tag there. The block below the list
  // is written anew: indented code would be a part of it, and `3)` starts a list where it did not below the code.
  it.concurrent.each([
    ['~~~js\n倏\n~~~\n\n\n\n    倉\n    倌\n', ['/ordered'], '~~~js\n倏\n~~~\n\n1. <br />\n\n```\n倉\n倌\n```\n'],
    ['~~~js\n倏\n~~~\n\n\n\n    倉\n    倌\n', ['/bullet'], '~~~js\n倏\n~~~\n\n- <br />\n\n```\n倉\n倌\n```\n'],
    ['$$\n倏\n$$\n\n\n\n    倉\n    倌\n', ['1', '.', ' '], '$$\n倏\n$$\n\n1. <br />\n\n```\n倉\n倌\n```\n'],
    ['    倏\n    倒\n\n\n\n3) 倉\n4) 倌\n', ['/ordered'], '    倏\n    倒\n\n1. <br />\n\n3\\) 倉\n4\\) 倌\n'],
  ])('writes a new list below code and the block after it, and nothing else: %j with %j', (source, keys, expected) => withApp(async app => {
    const texts = [above + source];
    await app.open(texts[0]);
    await app.place({ empty: 0 });
    for (const key of [...keys, '字']) {
      if (key.startsWith('/')) await app.page.evaluate(format => (window as any).fileApp.surface.format(format), key.slice(1));
      else await app.press(key);
      texts.push((await app.state()).text);
    }
    expect(texts.slice(-2)).toEqual([above + expected, above + expected.replace('<br />', '字')]);
    await app.reopens(texts.at(-1)!);
    for (const text of texts.slice(0, -1).reverse()) expect((await app.undo()).text).toBe(text);
    for (const text of texts.slice(1)) expect((await app.redo()).text).toBe(text);
  }), 40000);

  // Right below indented code the parser takes such a list for text. Without the code it needs backslashes,
  // also behind an empty paragraph, and only this block does.
  it('writes no more than the block below anew when the code above it is gone', () => withApp(async app => {
    const source = between('    码\n\n\n\n3. 甲\n4. 乙\n');
    await app.open(source);
    await app.page.evaluate(() => {
      const view = (window as any).fileApp.surface.richView();
      view.state.doc.forEach((node: any, pos: number) => { if (node.type.name === 'code_block') view.dispatch(view.state.tr.delete(pos, pos + node.nodeSize)); });
    });
    expect((await app.state()).text).toBe(between('\n\n3\\. 甲\n4\\. 乙\n'));
    expect((await app.undo()).text).toBe(source);
  }), 30000);

  it('finds the opened text again when an undone list shows other numbers', () => withApp(async app => {
    const original = '+ 单项\n\n1) 一\n2) 二\n', { keyboard } = app.page;
    await app.open(original);
    await app.place({ after: '一' });
    await keyboard.press('Shift+Enter');
    await keyboard.press('Enter');
    await keyboard.insertText('文');
    await app.idle();
    expect((await app.undo()).text).toBe(original);
  }), 30000);

  // Section 4 E 1, when the document is not the opened one any more.
  it.concurrent.each([
    ['甲  \n乙\n', { after: '甲' }, 'Delete', '甲乙\n'],
    ['>甲  \n>乙\n', { before: '乙' }, 'Backspace', '>甲乙\n'],
    ['> 甲  \n> 乙\n>\n>* 丙\n', { before: '甲' }, 'Delete', '> \\\n> 乙\n>\n>* 丙\n'],
  ] as [string, Place, string, string][])('puts line breaks back as they were after another edit: %j at %j with %s', (original, where, key, edited) => withApp(async app => {
    await app.open(between(original));
    await app.place({ after: '尾' });
    await app.press('字');
    const { text } = await app.state();
    await app.place(where);
    await app.press(key);
    expect((await app.state()).text).toBe(between(edited).replace('尾', '尾字'));
    expect((await app.undo()).text).toBe(text);
  }), 30000);

  // The draft uses these noncharacters. A document that has them itself is written without it.
  it.concurrent.each(['\uFDD0', '\uFDD2', '\uFDD51\uFDD5', '\uFDD6'])('keeps text with characters that the writer uses as marks: %j', mark => withApp(async app => {
    const original = between('甲' + mark + '乙\n\n丙\n');
    await app.open(original);
    await app.place({ after: '乙' });
    await app.press('字');
    expect((await app.state()).text).toBe(original.replace('乙', '乙字'));
    await app.place({ before: '丙' });
    await app.page.keyboard.insertText(mark);
    expect((await app.state()).text).toBe(original.replace('乙', '乙字').replace('丙', mark + '丙'));
    await app.open(between('甲\n'));
    await app.place({ before: '甲' });
    await app.page.keyboard.insertText(mark);
    expect((await app.state()).text).toBe(between(mark + '甲\n'));
  }), 30000);

  // Such a character typed later on: no number that stands for a block may reach the file.
  it.concurrent.each([
    ['甲 <kbd>K</kbd> 后\n\n乙\n\n丙\n', { after: '<kb' }, 'x', false], ['甲 <kbd>K</kbd> 后\n\n乙\n\n丙\n', { after: '<kb' }, 'x', true],
    ['甲\n\n乙\n\n丙\n', { after: '甲' }, ' ', false], ['甲\n\n乙\n\n丙\n', { after: '甲' }, ' ', true],
  ] as [string, Place, string, boolean][])('keeps the text when such a character comes in later: %j at %j with %j, Enter %s', (original, where, key, enter) => withApp(async app => {
    await app.open(between(original));
    const texts: string[] = [];
    await app.place(where);
    await app.press(key);
    texts.push((await app.state()).text);
    await app.place({ after: '乙' });
    if (enter) { await app.press('Enter'); texts.push((await app.state()).text); }
    await app.press('\uFDD0');
    expect((await app.state()).text).toBe(enter ? texts.at(-1)!.replace('乙\n\n\n\n', '乙\n\n\uFDD0\n\n') : texts.at(-1)!.replace('乙', '乙\uFDD0'));
    for (const text of texts.reverse()) {
      expect((await app.undo()).text).toBe(text);
      // Another edit in the document as it is now, and back again.
      await app.place({ after: '丙' });
      await app.press('丁');
      expect((await app.state()).text).toBe(text.replace('丙', '丙丁'));
      expect((await app.undo()).text).toBe(text);
    }
    // Deleted by hand it leaves nothing behind either, also when the text is another one by then.
    const [text] = texts.slice(-1);
    for (const others of [[], ['尾']]) {
      await app.place({ after: '乙' });
      await app.press('\uFDD0');
      await app.idle();
      for (const place of others) { await app.place({ after: place }); await app.press('字'); await app.idle(); await app.place({ after: '\uFDD0' }); }
      await app.press('Backspace');
      const now = others.length ? text.replace('尾', '尾字') : text;
      expect((await app.state()).text).toBe(now);
      await app.place({ after: '丙' });
      await app.press('丁');
      expect((await app.state()).text).toBe(now.replace('丙', '丙丁'));
      expect((await app.undo()).text).toBe(now);
    }
  }), 40000);

  // What the document in the editor does not tell comes back with undo, too, also when the file as it was opened
  // is some steps away: a line without a backslash in front of it, the capital letter in a checkbox, code
  // without fences.
  it.concurrent.each([
    ['甲\n3) 乙\n', { after: '3' }, '字', '甲\n3字) 乙\n'], ['* 甲\n  - 乙\n', { after: '乙' }, '字', '* 甲\n  - 乙字\n'],
    ['- 甲\n  3) 乙\n- 丙\n', { after: '3)' }, '字', '- 甲\n  3)字 乙\n- 丙\n'], ['* [X] 甲\n* [ ] 乙\n', '甲', '', '* [ ] 甲\n* [ ] 乙\n'],
    ['甲\n\n    乙\n', { after: '乙' }, 'Enter', '甲\n\n```\n乙\n\n```\n'], ['甲  \n**乙**\n3) 丙\n==\n', { after: '3' }, '字', '甲  \n**乙**\n3字) 丙\n==\n'],
  ] as [string, Place | string, string, string][])('undoes one step in %j at %j with %j', (original, where, key, expected) => withApp(async app => {
    const source = between(original), further = source.replace('尾', '尾字');
    await app.open(source);
    await app.place({ after: '尾' });
    await app.press('字');
    expect((await app.state()).text).toBe(further);
    if (typeof where === 'string') await app.tick(where);
    else { await app.place(where); await app.press(key); }
    expect((await app.state()).text).toBe(between(expected).replace('尾', '尾字'));
    expect((await app.undo()).text).toBe(further);
    expect((await app.undo()).text).toBe(source);
  }), 30000);

  // The list had a source with `-` when it was like this before. Next to the other list it cannot have it again.
  it('keeps the rest of a block when the source it had does not fit any more', () => withApp(async app => {
    const source = between('- 乙  \n  反\n  + 子\n\n丙\n\n- 甲\n'), next = (list: string) => between(list + '  \n  反\n  + 子\n\n- 甲\n');
    await app.open(source);
    await app.place({ after: '乙' });
    await app.press('字');
    const texts = [source, (await app.state()).text];
    expect(texts[1]).toBe(source.replace('乙', '乙字'));
    await app.place({ after: '丙' });
    for (const _ of '12') { await app.press('Backspace'); texts.push((await app.state()).text); }
    expect(texts.at(-1)).toBe(next('* 乙字'));
    await app.place({ after: '乙字' });
    await app.press('Backspace');
    expect((await app.state()).text).toBe(next('* 乙'));
    for (const text of texts.reverse()) expect((await app.undo()).text).toBe(text);
  }), 30000);

  // Below a list and next to a block of HTML an edit is checked with the whole document.
  it.concurrent.each(['bullet', 'ordered', 'quote'])('keeps the blank lines at the end when the last paragraph becomes a %s, and after undo', format => withApp(async app => {
    const source = above + '<div>一</div>\n\n+ 甲\n  - 子\n+ 乙\n\n尾\n\n\n', marker = { bullet: '- ', ordered: '1. ', quote: '> ' }[format]!;
    await app.open(source);
    await app.place({ after: '尾' });
    await app.page.evaluate(format => (window as any).fileApp.surface.format(format), format);
    expect((await app.state()).text).toBe(source.replace('尾', marker + '尾'));
    expect((await app.undo()).text).toBe(source);
    await app.place({ after: '甲' });
    await app.press('字');
    expect((await app.state()).text).toBe(source.replace('甲', '甲字'));
    expect((await app.undo()).text).toBe(source);
  }), 30000);

  // Below a tag that is not closed, a blank line would not be read as an empty paragraph again.
  it('brings the blank lines back that a space in an empty paragraph took away', () => withApp(async app => {
    const source = between('甲 <kbd>K</kbd>\n\n\n\n乙\n'), broken = source.replace('</kbd>', '</kd>');
    await app.open(source);
    await app.place({ after: '</k' });
    await app.press('Delete');
    expect((await app.state()).text).toBe(broken);
    await app.place({ empty: 0 });
    await app.press(' ');
    expect((await app.state()).text).toBe(broken.replace('\n\n\n\n乙', '\n\n<br />\n\n乙'));
    expect((await app.undo()).text).toBe(broken);
    expect((await app.undo()).text).toBe(source);
  }), 30000);

  // An item that starts with a heading has no checkbox in the file, so the new list does not read back. It
  // still stays apart from the list below it.
  it('gives a list that cannot be read back another marker than the one below it', () => withApp(async app => {
    const original = between('甲\n---\n\n- 乙\n');
    await app.open(original);
    await app.place({ after: '甲' });
    await app.page.evaluate(() => (window as any).fileApp.surface.format('task'));
    expect((await app.state()).text).toBe(original.replace('甲\n---', '* ## 甲'));
    expect((await app.undo()).text).toBe(original);
  }), 30000);

  it('writes without a draft when a block in it has lost its source', () => withApp(async app => {
    const original = between('甲 <kbd>K</kbd> 后\n\n丙\n'), edited = original.replace('<kbd>', '<kbxd>');
    await app.open(original);
    await app.place({ after: '<kb' });
    await app.press('x');
    expect((await app.state()).text).toBe(edited);
    // This must not happen. If it does, neither the number of the block nor `undefined` may get into the file.
    await app.page.evaluate(() => { const { sources } = (window as any).fileApp.surface.standIns; sources.set = () => sources; sources.clear(); });
    await app.place({ after: '尾' });
    await app.press('字');
    expect((await app.state()).text).toBe(edited.replace('尾', '尾字'));
  }), 30000);

  it('still writes the text when keeping the old spelling fails', () => withApp(async app => {
    const original = between('甲\n\n丙\n');
    await app.open(original);
    // This must not happen either.
    await app.page.evaluate(() => { const { surface } = (window as any).fileApp; surface.serializeWhole = () => { throw Error('on purpose'); }; });
    await app.place({ after: '尾' });
    await app.press('字');
    const { text } = await app.state();
    expect(text).toContain('尾字');
    await app.reopens(text);
    await app.page.evaluate(() => { delete (window as any).fileApp.surface.serializeWhole; });
    await app.place({ after: '丙' });
    await app.press('丁');
    expect((await app.state()).text).toBe(text.replace('丙', '丙丁'));
    for (let step = 0; step < 2; step++) await app.undo();
    expect(await app.text()).toBe(original);
  }), 30000);

  it.concurrent.each([['* 甲\n\n```\n码\n', '* 甲\n\n```\n码\n```\n\n字\n'], ['* 甲\n\n```\n码', '* 甲\n\n```\n码\n```\n\n字']])(
    'ends the file as before when its last block went on to the end: %j', (original, expected) => withApp(async app => {
      await app.open(original);
      await app.place({ empty: -1 });
      await app.press('字');
      expect((await app.state()).text).toBe(expected);
    }), 30000);

  // Splitting a list whose items came from an ordered one used to write list item attributes to the
  // first block of the document.
  it.concurrent.each(['<div align="center">块</div>\n', '### 题\n', '~~~js\n码\n~~~\n'])('keeps the first block when a joined list is split again: %j', first => withApp(async app => {
    await app.open(first + '\n* 甲\n\n1. 乙\n2. 丙\n3. 丁\n');
    await app.place({ after: '乙' });
    for (const key of ['Backspace', 'Backspace']) { await app.press(key); await app.idle(); }
    expect(await app.text()).toBe(first + '\n* 甲\n* \n* 丙\n* 丁\n');
    await app.place({ after: '丙' });
    for (const key of ['Enter', 'Enter']) { await app.press(key); await app.idle(); }
    expect(await app.text()).toBe(first + '\n* 甲\n* \n* 丙\n\n\n\n1. 丁\n');
    await app.reopens(await app.text());
  }), 30000);

  it('finds the opened text again when an undone heading has another ID', () => withApp(async app => {
    const original = '首\n\n![图](a.png)\n--\n\n尾\n';
    await app.open(original);
    await app.page.evaluate(() => {
      const h = (window as any).fileApp;
      h.surface.richView().state.doc.descendants((node: any, pos: number) => { if (node.type.name === 'heading') h.select(pos + 1); });
    });
    await app.press('字');
    expect((await app.state()).text).toBe(original.replace('![', '字!['));
    expect((await app.undo()).text).toBe(original);
  }), 30000);

  // Without the space the lower one of the two headings is what was there at first.
  it.concurrent.each([['甲 乙\n===\n', '#', ' 甲 乙\n===\n'], ['## 甲 乙 ##\n', '##', '##  甲 乙 ##\n']])('keeps the spelling of a heading that is split behind a typed space: %j', (heading, empty, spaced) => withApp(async app => {
    const texts = [heading, spaced, `${empty}\n\n${heading}`, `${empty}\n\n${heading.replace('甲', '字甲')}`].map(between);
    await app.open(texts[0]);
    await app.place({ before: '甲' });
    for (const [i, key] of [' ', 'Enter', '字'].entries()) { await app.press(key); expect((await app.state()).text).toBe(texts[i + 1]); }
    await app.reopens(texts[3]);
    for (const text of texts.slice(0, 3).reverse()) expect((await app.undo()).text).toBe(text);
    for (const text of texts.slice(1)) expect((await app.redo()).text).toBe(text);
  }), 30000);

  // Section 4 C 5.
  it.concurrent.each([
    '* 甲\n* \n  * 子\n',
    '1. 甲\n2. \n   - 子\n3. 乙\n',
    '- 甲\n- \n  > 引\n- 乙\n',
    '- 甲\n- \n  ```\n  码\n  ```\n',
    '- 甲\n- \n  | a |\n  | - |\n  | 1 |\n',
    '1. ```bash\n   npm i\n   ```\n2. 乙\n',
    '- > 引\n- 乙\n',
    '- - 子\n',
    '- | a |\n  | - |\n  | 1 |\n',
    '- $$\n  x\n  $$\n',
    '- ***\n- 乙\n',
    '- <!-- 注 -->\n  - 子\n',
    '- 甲\n\n- \n  - 子\n\n- 乙\n',
    '> - 甲\n> - \n>   - 子\n',
    '[^1]: 注\n\n    - 甲\n    - \n      - 子\n\n见[^1]\n',
  ])('opens list items that do not start with text for editing: %j', source => withApp(async app => {
    await app.open(source + '\n尾\n');
    const opened = () => app.page.evaluate(() => {
      const { surface } = (window as any).fileApp;
      return { mode: surface.mode, reason: surface.getSafetyReason(), notice: surface.getRichNotice(), text: surface.getMarkdown() };
    });
    expect(await opened()).toEqual({ mode: 'rich', reason: null, notice: null, text: source + '\n尾\n' });
    await app.place({ after: '尾' });
    await app.press('字');
    expect((await app.state()).text).toBe(source + '\n尾字\n');
    // Without a paragraph after it, too.
    await app.page.evaluate(source => (window as any).fileApp.surface.load(source), source);
    expect(await opened()).toEqual({ mode: 'rich', reason: null, notice: null, text: source });
  }), 30000);

  // Section 4 D 4.
  const paste = (page: Page, content: Record<string, string>) => page.evaluate(content => {
    const data = new DataTransfer();
    for (const [name, value] of Object.entries(content)) data.setData(name, value);
    document.querySelector('#rich-root .ProseMirror')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, content);
  it('keeps the table whole when two lines are pasted into a cell', () => withApp(async app => {
    const original = '| a | b |\n| - | - |\n| 一 | 二 |\n';
    await app.open(between(original));
    await app.place({ after: '二' });
    await paste(app.page, { 'text/plain': '甲\n乙' });
    const { text } = await app.state(), expected = between(original.replace('二', '二甲<br />乙'));
    expect(text).toBe(expected);
    await app.reopens(expected);
    expect((await app.undo()).text).toBe(between(original));
  }), 30000);

  // Section 4 E 2.
  const switchMode = (page: Page, mode: string) => page.evaluate(mode => (window as any).fileApp.surface.setMode(mode), mode);
  const sourceCaret = (page: Page) => page.evaluate(() => {
    const { surface } = (window as any).fileApp, { head } = surface.source.state.selection.main, line = surface.source.state.doc.lineAt(head);
    return { line: line.number, text: line.text, column: head - line.from };
  });
  it.concurrent.each([
    ['甲\n', { after: '甲' }, [' '], { line: 1, text: '甲 ', column: 2 }],
    ['甲\n', { before: '甲' }, [' '], { line: 1, text: ' 甲', column: 1 }],
    ['甲\n', { before: '甲' }, [' ', ' ', ' ', ' '], { line: 1, text: '&#x20;   甲', column: 9 }],
    ['甲\n', { before: '甲' }, [' ', '#'], { line: 1, text: ' #甲', column: 2 }],
    ['甲乙\n丙\n', { after: '乙' }, [' ', ' '], { line: 1, text: '甲乙 &#x20;', column: 9 }],
    ['# 甲 ##\n', { after: '甲' }, [' '], { line: 1, text: '# 甲  ##', column: 4 }],
    ['* 甲\n* 乙\n', { after: '甲' }, [' '], { line: 1, text: '* 甲 ', column: 4 }],
    ['> 甲\n> 乙\n', { after: '乙' }, [' ', ' '], { line: 2, text: '> 乙  ', column: 5 }],
    ['- 甲\n  - 子\n', { after: '甲' }, ['Enter'], { line: 2, text: '- ', column: 2 }],
  ] as [string, Place, string[], object][])('keeps the caret behind typed spaces across modes: %j at %j with %j', (original, where, keys, caret) => withApp(async app => {
    await app.open(original);
    await app.place(where);
    for (const key of keys) await app.press(key);
    const { pos, text } = await app.state();
    await switchMode(app.page, 'source');
    expect(await sourceCaret(app.page)).toEqual(caret);
    await switchMode(app.page, 'rich');
    expect(await app.state()).toEqual({ pos, text });
    // Moved in the source first, so the way back is not just the kept selection.
    await switchMode(app.page, 'source');
    await app.page.evaluate(() => (window as any).fileApp.surface.source.dispatch({ selection: { anchor: 0 } }));
    await app.page.evaluate(({ line, column }: any) => {
      const { source } = (window as any).fileApp.surface;
      source.dispatch({ selection: { anchor: source.state.doc.line(line).from + column } });
    }, caret);
    await switchMode(app.page, 'rich');
    expect((await app.state()).pos).toBe(pos);
  }), 30000);

  it('goes on typing behind a space in the source', () => withApp(async app => {
    await app.open('甲\n');
    await app.place({ after: '甲' });
    await app.press(' ');
    await switchMode(app.page, 'source');
    await app.page.keyboard.insertText('乙');
    expect(await app.text()).toBe('甲 乙\n');
    await switchMode(app.page, 'rich');
    expect(await app.text()).toBe('甲 乙\n');
  }), 30000);

  // Section 4 E 4.
  it('finds, paints and replaces text next to spaces at the edges of a line', () => withApp(async app => {
    const { page } = app;
    await app.open('甲字\n\n字乙\n\n丙字\n\n丁\n字戊\n\n# 己字\n');
    for (const [where, keys] of [
      [{ after: '甲字' }, [' ']], [{ before: '字乙' }, [' ', ' ']], [{ before: '丙字' }, [' ', ' ', ' ', ' ']],
      [{ before: '字戊' }, [' ']], [{ before: '己字' }, [' ']], [{ after: '己字' }, [' ']],
    ] as [Place, string[]][]) {
      await app.place(where);
      for (const key of keys) await app.press(key);
    }
    const { text } = await app.state();
    expect(text).toBe('甲字 \n\n  字乙\n\n&#x20;   丙字\n\n丁\n 字戊\n\n#  己字 \n');
    const painted = () => page.evaluate(() => [...CSS.highlights.entries()].filter(([name]) => name.startsWith('croquill-search-') && !name.endsWith('current'))
      .flatMap(([, highlight]) => [...highlight].map((range: any) => {
        const { startContainer } = range, block = (startContainer.closest ? startContainer : startContainer.parentElement).closest('p,h1');
        const before = document.createRange(); before.setStart(block, 0); before.setEnd(range.startContainer, range.startOffset);
        return [block.textContent, before.toString().length, range.toString()];
      })));
    await page.keyboard.press('Control+h');
    await page.getByLabel('查找内容').fill('字');
    expect(await painted()).toEqual([['甲字 ', 1, '字'], ['  字乙', 2, '字'], ['    丙字', 5, '字'], ['丁 字戊', 2, '字'], [' 己字 ', 2, '字']]);
    // A space that had to be written as a reference is no space in the source. (The one behind the
    // `#` of the heading is not on screen, so the matches of the heading are left out here.)
    await page.getByLabel('查找内容').fill(' ');
    expect((await painted()).slice(0, 7)).toEqual([
      ['甲字 ', 2, ' '], ['  字乙', 0, ' '], ['  字乙', 1, ' '], ['    丙字', 1, ' '], ['    丙字', 2, ' '], ['    丙字', 3, ' '], ['丁 字戊', 1, ' '],
    ]);
    await page.getByLabel('查找内容').fill('字');
    await page.getByLabel('替换为').fill('文');
    await page.getByRole('button', { name: '全部替换' }).click();
    expect(await app.text()).toBe(text.replaceAll('字', '文'));
    expect(await page.evaluate(() => (window as any).fileApp.surface.getOutline())).toEqual([{ level: 1, text: '己文', line: 10 }]);
  }), 40000);

  it('exports and copies lines with spaces at their edges', () => withApp(async app => {
    const { page } = app;
    await app.open('甲\n\n乙\n丙\n\n- 丁\n');
    for (const where of [{ after: '甲' }, { before: '丙' }, { before: '丁' }] as Place[]) { await app.place(where); await app.press(' '); }
    const { text } = await app.state();
    expect(text).toBe('甲 \n\n乙\n 丙\n\n-  丁\n');
    const html = await page.evaluate(async () => {
      const { exportDocument } = await (new Function('p', 'return import(p)'))('/src/export-document.ts');
      const file: string = await exportDocument((window as any).fileApp.surface.getMarkdown(), '导出', 'light', 'html', async () => '');
      return new DOMParser().parseFromString(file, 'text/html').querySelector('#write')!.innerHTML.replace(/\s+/g, ' ');
    });
    expect(html).toContain('<p>甲</p>');
    expect(html).toContain('丁');
    await page.keyboard.press('Control+a');
    const plain = await page.evaluate(() => {
      const data = new DataTransfer();
      document.querySelector('#rich-root .ProseMirror')!.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
      return data.getData('text/plain');
    });
    expect(plain).toBe('甲 \n\n乙\n 丙\n\n-  丁\n');
  }), 30000);

  // As plain text a copy is Markdown. It needs a reference in the same places as the file.
  it.concurrent.each([
    ['- 甲 乙\n  - 子\n', { after: '甲' }, 'Enter', '- 甲\n- &#x20;乙\n  - 子\n'],
    ['- 甲\n\n乙\n', { before: '乙' }, ' ', '- 甲\n\n 乙\n'],
    ['甲\n\n乙\n', { before: '乙' }, 'Tab', '甲\n\n&#x20;   乙\n'],
  ] as [string, Place, string, string][])('copies as plain text what the file has: %j at %j with %s', (original, where, key, expected) => withApp(async app => {
    const { page } = app;
    await app.open(original);
    await app.place(where);
    await app.press(key);
    expect((await app.state()).text).toBe(expected);
    await page.keyboard.press('Control+a');
    const copied = (type: string) => page.evaluate(type => {
      const data = new DataTransfer();
      document.querySelector('#rich-root .ProseMirror')!.dispatchEvent(new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true }));
      return data.getData('text/plain');
    }, type);
    expect(await copied('copy')).toBe(expected);
    expect(await copied('cut')).toBe(expected);
  }), 30000);

  // Work order 19: the editor shows an empty row below a header that is alone in the file. It is in the file once there
  // is something in it. A row that is in the file stays there.
  const header = '|甲|乙|\n|-|-|\n';
  it.concurrent.each([
    [header, [[{ after: '甲' }, ['一'], '|甲一|乙|\n|-|-|\n'], [{ after: '甲一' }, ['Tab', 'Tab', '丙'], '|甲一|乙|\n|-|-|\n|丙||\n'], [{ after: '丙' }, ['Backspace'], '|甲一|乙|\n|-|-|\n'],
      [{ after: '乙' }, ['Tab', 'Tab', '丁'], '|甲一|乙|\n|-|-|\n||丁|\n'], [{ after: '甲一' }, ['二'], '|甲一二|乙|\n|-|-|\n||丁|\n']]],
    ['*  甲\n\n   |左 ==高==|右|\n   |-|-|\n*  乙\n', [[{ after: '左' }, ['一'], '*  甲\n\n   |左一 ==高==|右|\n   |-|-|\n*  乙\n'], [{ after: '左一' }, ['二'], '*  甲\n\n   |左一二 ==高==|右|\n   |-|-|\n*  乙\n']]],
    ['>|左|右|\n>|:-|-:|\n>\n>乙\n', [[{ after: '左' }, ['一'], '>|左一|右|\n>|:-|-:|\n>\n>乙\n'], [{ after: '乙' }, ['二'], '>|左一|右|\n>|:-|-:|\n>\n>乙二\n']]],
    [header + '|||\n', [[{ after: '甲' }, ['一'], '|甲一|乙|\n|-|-|\n|||\n']]], [header + '|丙||\n', [[{ after: '丙' }, ['Backspace'], header + '|||\n']]],
    // Without pipes at the edges, and a header with a tag in it.
    ['甲|乙\n-|-\n', [[{ after: '乙' }, ['一'], '甲|乙一\n-|-\n']]], ['|甲 <kbd>K</kbd>|乙|\n|-|-|\n', [[{ after: '乙' }, ['一'], '|甲 <kbd>K</kbd>|乙一|\n|-|-|\n'], [{ after: 'K' }, ['L'], '|甲 <kbd>KL</kbd>|乙一|\n|-|-|\n']]],
  ] as [string, [Place, string[], string][]][])('writes the empty row of a table when there is something in it: %j', (source, steps) => withApp(async app => {
    for (const eol of ['\n', '\r\n']) {
      const file = (text: string) => between(text + '\n段\n').replaceAll('\n', eol), texts = [file(source)];
      await app.open(texts[0]);
      for (const [where, keys, expected] of steps) {
        await app.place(where);
        for (const key of keys) await app.press(key);
        texts.push(file(expected));
        expect((await app.state()).text).toBe(texts.at(-1));
      }
      for (const text of texts.slice(0, -1).reverse()) expect((await app.undo()).text).toBe(text);
      for (const text of texts.slice(1)) expect((await app.redo()).text).toBe(text);
    }
  }), 60000);

  // The buttons at the edges of a table. Without cells in that row they did nothing before the first edit.
  it.concurrent.each([
    ['row', false, '|甲|乙|\n|-|-|\n|||\n|||\n'], ['row', true, '|甲一|乙|\n|-|-|\n|||\n|||\n'],
    ['column', false, '| 甲 |    | 乙 |\n| - | :- | - |\n'], ['column', true, '| 甲一 |    | 乙 |\n| -- | :- | - |\n'],
    ['delete', false, '| 乙 |\n| - |\n'], ['delete', true, '| 乙 |\n| - |\n'],
    ['right', false, '|  甲 | 乙 |\n| -: | - |\n'], ['right', true, '| 甲一 | 乙 |\n| -: | - |\n'],
  ] as const)('changes a table that is a header alone with its buttons: %s, after an edit: %s', (button, isEdited, expected) => withApp(async app => {
    const { page } = app, source = between(header), errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    await app.open(source);
    const texts = [source];
    if (isEdited) {
      await app.place({ after: '甲' });
      await app.press('一');
      texts.push((await app.state()).text);
      expect(texts[1]).toBe(source.replace('甲', '甲一'));
    }
    await page.evaluate(() => { const view = (window as any).fileApp.surface.richView(); view.dispatch(view.state.tr.setMeta('closeHistory$', true)); });
    const table = page.locator('.milkdown-table-block').first(), cell = (await table.locator(button === 'row' ? 'td' : 'th').first().boundingBox())!;
    const isLine = button === 'row' || button === 'column', middle = [cell.x + cell.width / 2, cell.y + cell.height / 2];
    await page.mouse.move(button === 'column' ? cell.x + cell.width - 3 : middle[0], button === 'row' ? cell.y + cell.height - 3 : middle[1]);
    const handle = table.locator(`[data-role="${{ row: 'x-line', column: 'y-line', delete: 'col', right: 'col' }[button]}-drag-handle"][data-show="true"]`);
    if (isLine) await handle.locator('.add-button').click();
    else {
      await handle.click();
      await handle.locator('.button-group[data-show="true"] button').nth(button === 'right' ? 2 : 3).click();
    }
    const { text } = await app.state();
    expect(text).toBe(between(expected));
    await app.reopens(text);
    texts.push(text);
    await page.evaluate(() => (window as any).fileApp.surface.focus());
    for (const before of texts.slice(0, -1).reverse()) expect((await app.undo()).text).toBe(before);
    for (const after of texts.slice(1)) expect((await app.redo()).text).toBe(after);
    expect(errors).toEqual([]);
  }), 40000);

  // The file has one row less than the editor. The caret and the matches of a search are still found, also in what
  // comes after the table.
  it.concurrent.each([false, true])('finds its way in a table that is a header alone, after an edit: %s', isEdited => withApp(async app => {
    const { page } = app, source = between(header + '\n后面的字\n');
    await app.open(source);
    if (isEdited) { await app.place({ after: '甲' }); await app.press('一'); }
    const { text } = await app.state();
    expect(text).toBe(isEdited ? source.replace('甲', '甲一') : source);
    for (const [where, offset] of [[{ after: '乙' }, text.indexOf('|甲')], [{ after: '后面' }, text.indexOf('后面') + 2]] as [Place, number][]) {
      await app.place(where);
      const caret = (await app.state()).pos;
      await page.evaluate(() => (window as any).fileApp.surface.setMode('source'));
      expect(await page.evaluate(() => (window as any).fileApp.surface.source.state.selection.main.head)).toBe(offset);
      await page.evaluate(() => (window as any).fileApp.surface.setMode('rich'));
      if ((where as any).after === '后面') expect((await app.state()).pos).toBe(caret);
    }
    expect((await app.state()).text).toBe(text);
  }), 40000);

  // Section 4 G.
  it('leaves a composition behind a space alone until it ends', () => withApp(async app => {
    const { page } = app, original = between('甲\n');
    await app.open(original);
    await app.place({ after: '甲' });
    await app.press(' ');
    expect((await app.state()).text).toBe(between('甲 \n'));
    await page.evaluate(() => {
      const h = (window as any).fileApp, { surface } = h, publish = surface.options.onChange;
      h.published = [];
      surface.options.onChange = (value: string) => { h.published.push(value); publish(value); };
    });
    const cdp = await page.context().newCDPSession(page);
    for (const letters of ['b', 'bi', 'bing']) await cdp.send('Input.imeSetComposition', { text: letters, selectionStart: letters.length, selectionEnd: letters.length });
    // The idle writer comes round more than once and waits each time.
    await page.evaluate(async () => {
      const { surface } = (window as any).fileApp;
      for (let round = 0, timer = surface.richTimer; round < 2;) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (surface.richTimer !== timer) { timer = surface.richTimer; round++; }
      }
    });
    expect(await page.evaluate(() => { const h = (window as any).fileApp; return { composing: h.surface.richView().composing, published: h.published, raw: h.surface.raw }; }))
      .toEqual({ composing: true, published: [], raw: between('甲 \n') });
    await cdp.send('Input.insertText', { text: '丙' });
    expect((await app.state()).text).toBe(between('甲 丙\n'));
  }), 30000);
});
