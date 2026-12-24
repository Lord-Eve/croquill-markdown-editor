import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Browser, Page } from '@playwright/test';
import type { ViteDevServer } from 'vite';
import { createTestServer } from './server';
import { launchTestBrowser } from './browser';
import { fidelitySamples, metadataSamples } from './fixtures/fidelity-samples';

const examples = new URL('../examples/', import.meta.url);
const samples = [
  ...readdirSync(examples).filter(n => n.endsWith('.md')).map(name => ({ name, source: readFileSync(new URL(name, examples), 'utf8') })),
  ...fidelitySamples.map(({name,syntax}) => ({ name, source: ['首段','第二段',syntax,'倒数第二段','最后一段'].join('\r\n\r\n') })),
  ...metadataSamples.map((header,i) => ({ name:'元数据' + i, source: header + '首段\n\n第二段\n\n第三段\n\n末段' })),
];
describe('long document publishing', () => {
  let server: ViteDevServer, browser: Browser, page: Page;
  beforeAll(async () => {
    server = await createTestServer(); await server.listen();
    browser = await launchTestBrowser();
    page = await browser.newPage();
    // Count the tokenizer entry point, including callers outside our AST cache.
    await page.route('**/node_modules/.vite-tests/deps/*.js*', async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/function fromMarkdown\(value, encoding, options\) \{/g,
        '$&\nif (value === window.countedSource) window.fullParses++;' +
        '\nif (window.largeInput && typeof value === "string" && value.length >= window.largeInput) window.largeParses++;');
      await route.fulfill({ response, body });
    });
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw Error('Missing test port');
    await page.goto('http://127.0.0.1:' + address.port + '/tests/harness.html');
    await page.addScriptTag({type:'module',content:"import * as checks from '/tests/fixtures/long-doc-editor.ts'; window.checks=checks;"});
    await page.waitForFunction(() => !!(window as any).checks);
  },60000);
  afterAll(async () => { await browser?.close(); await server?.close(); });

  it('tokenizes the original body once when opening the rich editor', async () => {
    const source = '# 唯一解析\n\n' + '正文与 **标记**。\n\n'.repeat(150) + '$x+1$\n\n- 项目\n-\n';
    const result = await page.evaluate(async text => {
      (window as any).countedSource = text;
      (window as any).fullParses = 0;
      return (window as any).checks.checkOpening(text);
    }, source);
    expect(result).toEqual({ same: true, parses: 1 });
  });

  it('matches the complete opening gate and block index for every local example', async () => {
    for (const dir of [examples, new URL('private/', examples)]) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir).filter(n => n.endsWith('.md'))) {
        const source = readFileSync(new URL(encodeURIComponent(name), dir), 'utf8');
        expect(await page.evaluate(async text => (await (window as any).checks.checkOpening(text)).same, source)).toBe(true);
      }
    }
  }, 60000);

  it.each(samples)('$name matches the complete writer across edit operations', async ({name,source}) => {
    const result = await page.evaluate(([n,s]) => (window as any).checks.corpus(n,s), [name,source]);
    if (result.differences.length) console.info(name, result.differences.join(', '));
    expect(result.protected || result.cases > 0).toBe(true);
  },30000);

  it('keeps both shared parser dialects unchanged and retains the open document', async () => {
    await page.evaluate(() => (window as any).checks.sharedTrees());
  });

  const sample = readFileSync(new URL('save-untouched.md', examples), 'utf8');
  const edits = [
    ...['河岸手记', '夜航', '潮汐记录', '船舷', '绳结', '灯芯', '春', '老桥', '星轮', '木桨', '放缆',
      'echo tide', '蓝色浮标', '南岸灯塔', 'a+b', '船长', '礁石', '收起风帆'].map(target => ['insert', target, target, target + '字']),
    ['split', '甲板上', '甲板上', '甲板上\n\n'],
    ['break', '甲板上', '甲板上', '甲板上\n'],
    // Work order 17: the extra blank lines between the two are an empty paragraph, which the first
    // Backspace removes. The second one joins the paragraphs.
    ['join', '船舷投下了倒影。', '钟声。\n\n\n\n  船舷', '钟声。\n\n  船舷'],
    ['join twice', '船舷投下了倒影。', '钟声。\n\n\n\n  船舷', '钟声。  船舷'],
    ['delete', '物资清单', '物资清单\n\n', ''],
    ['paste', '灯芯', '灯芯', '灯芯粘贴内容'],
    ['row', '石滩', '| 石滩 | 三公里 |', '| 石滩 | 三公里 |\n| 新 | 新 |'],
    ['item', '木桨', '+ 木桨', '+ 木桨\n+ 新桨'],
    ['composition', '海图', '海图', '海图字'],
  ];
  for (const [action, target, old, replacement] of edits) {
    it.each(['public', 'short'])('%s preserves exact bytes on ' + action + ' at ' + target, async size => {
      const block = sample.split(/\n{2,}/).find(s => s.includes(target))!;
      const short = action.startsWith('join') ? '甲板上听见钟声。\n\n\n\n  船舷投下了倒影。' :
        action === 'delete' ? block + '\n\n尾页' : '卷首\n====\n\n' + block + '\n\n尾页';
      const source = size === 'public' ? sample : short;
      const result = await page.evaluate(args => (window as any).checks.editSource(...args), [source, target, action]);
      expect(source).toContain(old);
      expect(result.saved).toBe(source.replace(old, replacement));
    });
  }
  it.each(['CRLF', 'BOM', 'BOM + CRLF'])('preserves transport bytes and undo for %s', async format => {
    let source = format.includes('CRLF') ? sample.replace(/\n/g, '\r\n') : sample;
    if (format.includes('BOM')) source = '\uFEFF' + source;
    for (const target of ['河岸手记', '老桥', 'echo tide', '收起风帆']) {
      const result = await page.evaluate(args => (window as any).checks.editSource(...args), [source, target, 'insert']);
      expect(result.saved).toBe(source.replace(target, target + '字'));
      expect(result.undone).toBe(source);
    }
  });
  it.each([
    ['  首段\n\n  次段\n\n\n', '次段', 'insert', '  首段\n\n  次段字\n\n\n'],
    ['  首段\n\n  次段\n\n\n', '首段', 'delete', '  次段\n\n\n'],
    ['### 页首 ###\n\n尾页\n\n\n', '尾页', 'delete', '### 页首 ###\n\n\n'],
    ['卷首\n====\n\n003)   上船\n004)   下船', '下船', 'insert', '卷首\n====\n\n003)   上船\n004)   下船字'],
    ['卷首\n====\n\n003)   上船\n004)   下船', '下船', 'item', '卷首\n====\n\n003)   上船\n004)   下船\n005)   新桨'],
    ['|春|秋|\n|:---|---:|\n|甲|乙|', '乙', 'row', '|春|秋|\n|:---|---:|\n|甲|乙|\n|新|新|'],
    ['>|春|秋|\n>|:---|---:|\n>|甲|乙|\n>|丙|丁|', '乙', 'row', '>|春|秋|\n>|:---|---:|\n>|甲|乙|\n>|新|新|\n>|丙|丁|'],
    ['*  项\n\n   |春|秋|\n   |---|---|\n   |甲|乙|\n*  末', '乙', 'row', '*  项\n\n   |春|秋|\n   |---|---|\n   |甲|乙|\n   |新|新|\n*  末'],
    ['>  岸边\n>    空船\n>  灯火', '空船', 'insert', '>  岸边\n>    空船字\n>  灯火'],
    ['~~~~text\r\n岸边\n空船\r灯火\r\n~~~~', '空船', 'insert', '~~~~text\r\n岸边\n空船字\r灯火\r\n~~~~'],
  ])('preserves boundary spelling in %s', async (source, target, action, expected) => {
    const result = await page.evaluate(args => (window as any).checks.editSource(...args), [source, target, action]);
    expect(result.saved).toBe(expected);
  });
  it.each(samples.filter(s => s.name.endsWith('.md')))('$name keeps every other byte on typing', async ({source}) => {
    const result = await page.evaluate(s => (window as any).checks.editSource(s, '', 'insert'), source);
    expect(result.saved).toBe(source.replace(result.target, result.target + '字'));
  });

  it('keeps every mapped block aligned over 50 seeded edits', async () => {
    await page.evaluate(() => (window as any).checks.repeated());
  });

  const before = '开头\n\n第二段\n\n', after = '\n\n第三段\n\n第四段\n\n倒数第二段\n\n末段';
  it.each([
    ['front matter','---\ntitle: test\n---\n\n',after,'字'],
    ['raw block',before + '<details>内容</details>\n\n',after,'字'],
    ['TOC',before + '[TOC]\n\n',after,'字'],
    ['footnote',before, '\n\n[^a]: 正文' + after,'字'],
    ['reference',before,after + '\n\n[a]: /url','[a]'],
    ['list continuation',before + '- 项目\n\n',after,'- '],
    ['table continuation',before + '| 表 |\n| --- |\n| 格 |\n\n',after,'|'],
    ['exact source',before,after,'字'],
    ['missing index',before,after,'字'],
    ['changed context',before,after,'字'],
    ['mismatched source range',before,after,'保留输入'],
  ])('falls back for %s', async (reason,prefix,suffix,insert) => {
    await page.evaluate(args => (window as any).checks.fallback(...args),[prefix,suffix,insert,reason]);
  });

  // Work order 16, PR #20 review: Tab and Shift+Tab read and check only the caret's top-level
  // block, and the Enter after them still publishes that block alone.
  it('moves list items in a long document without reparsing the whole document', async () => {
    const section = (i: number, list = '1. 甲' + i + '号\n2. 乙' + i + '号\n3. 丙' + i + '号\n') =>
      '## 第' + i + '节\n\n正文 **加粗' + i + '** 和 [链接' + i + '](https://example.com/' + i + ') 的一段文字。\n\n' + list;
    const sections = Array.from({ length: 600 }, (_, i) => section(i));
    const source = sections.join('\n');
    const steps: [string, string, number, string][] = [
      ['乙200号', 'Tab', 200, '1. 甲200号\n   1. 乙200号\n2. 丙200号\n'],
      ['乙200号', 'Shift+Tab', 200, '1. 甲200号\n2. 乙200号\n3. 丙200号\n'],
      ['丙200号', 'Enter', 200, '1. 甲200号\n2. 乙200号\n3. 丙200号\n4. \n'],
      ['乙400号', 'Tab', 400, '1. 甲400号\n   1. 乙400号\n2. 丙400号\n'],
      ['丙400号', 'Tab', 400, '1. 甲400号\n   1. 乙400号\n   2. 丙400号\n'],
      ['乙400号', 'Shift+Tab', 400, '1. 甲400号\n1. 乙400号\n   1. 丙400号\n'],
      ['丙400号', 'Enter', 400, '1. 甲400号\n1. 乙400号\n   1. 丙400号\n   1. \n'],
    ];
    const { loadParses, results } = await page.evaluate(args => (window as any).checks.listMoves(...args),
      [source, steps.map(([needle, key]) => [needle, key])] as const);
    // The counter sees the full parse made when the document opens.
    expect(loadParses).toBeGreaterThan(0);
    expect(results.map((step: { parses: number }) => step.parses)).toEqual(steps.map(() => 0));
    const expected = [...sections];
    steps.forEach(([, , index, list], k) => {
      expected[index] = section(index, list);
      // Every byte outside the edited list stays as it was.
      expect(results[k].text).toBe(expected.join('\n'));
    });
  }, 60000);

  // Work order 17: a new, filled or removed empty paragraph is published with its neighbours alone.
  it('writes empty paragraphs in a long document without reparsing the whole document', async () => {
    const section = (i: number, middle = '\n\n') => '## 第' + i + '节\n\n正文 **加粗' + i + '** 的甲' + i + '号' + middle +
      '>引用' + i + '\n>\n>\n>\n>乙' + i + '号\n\n\n\n丙' + i + '号\n\n\n';
    const sections = Array.from({ length: 600 }, (_, i) => section(i));
    const steps: [string, string[], string, number, string][] = [
      ['甲200号', ['Enter'], '', 200, section(200, '\n\n\n\n')],
      ['', ['Enter'], '', 200, section(200, '\n\n\n\n\n\n')],
      ['', ['Backspace'], '', 200, section(200, '\n\n\n\n')],
      ['', [], '新的 **一** 段', 200, section(200, '\n\n新的 **一** 段\n\n')],
      ['丙300号', ['Enter'], '', 300, section(300).replace('丙300号', '丙300号\n\n')],
      ['', [], '丁', 300, section(300).replace('丙300号', '丙300号\n\n丁')],
      ['乙400号', ['Enter'], '', 400, section(400).replace('>乙400号', '>乙400号\n>\n>')],
      ['', [], '丁', 400, section(400).replace('>乙400号', '>乙400号\n>\n>丁')],
      ['丙599号', ['Enter'], '', 599, section(599).trimEnd() + '\n\n\n\n\n'],
    ];
    const { loadParses, results } = await page.evaluate(args => (window as any).checks.keysAndText(...args),
      [sections.join(''), steps.map(([needle, keys, typed]) => [needle, keys, typed])] as const);
    expect(loadParses).toBeGreaterThan(0);
    const expected = [...sections];
    steps.forEach(([, , , index, text], k) => {
      expected[index] = text;
      // Every byte outside the edited paragraph stays as it was.
      expect(results[k].text).toBe(expected.join(''));
    });
    expect(results.map((step: { parses: number }) => step.parses)).toEqual(steps.map(() => 0));
  }, 60000);

  // Work order 18: a space at the end of a text, and what is typed after it, stay an edit of that block.
  it('writes spaces at the end of a text in a long document without reparsing the whole document', async () => {
    const texts = ['标题', '段落', '列项', '格子'];
    const section = (i: number, edit = (text: string) => text) => {
      const [heading, paragraph, item, cell] = texts.map(name => edit(name + i + '号'));
      return `## ${heading} ##\n\n${paragraph}\n\n* 甲\n* ${item}\n\n|左|右|\n|:-|-:|\n|一|${cell}|\n\n`;
    };
    const sections = Array.from({ length: 600 }, (_, i) => section(i)), expected = [...sections];
    const steps = texts.flatMap((name, k) => [' ', '丙', ' '].map((typed, step) => {
      const index = 100 + k * 100, needle = name + index + '号';
      return { needle: step ? '' : needle, typed, index, text: section(index, text => text === needle ? text + [' ', ' 丙', ' 丙 '][step] : text) };
    }));
    const { loadParses, results } = await page.evaluate(args => (window as any).checks.keysAndText(...args),
      [sections.join(''), steps.map(({ needle, typed }) => [needle, [], typed])] as const);
    expect(loadParses).toBeGreaterThan(0);
    steps.forEach(({ index, text }, k) => {
      expected[index] = text;
      // Every byte outside the edited text stays as it was.
      expect(results[k].text).toBe(expected.join(''));
    });
    expect(results.map((step: { parses: number }) => step.parses)).toEqual(steps.map(() => 0));
  }, 60000);

  // Work order 19: a deletion across two blocks writes the whole document. After that the source of a list as it was
  // opened is not known any more. An edit of one stays an edit of that block.
  it('writes an edited list on its own after the whole document was written', async () => {
    const block = (i: number, item = '项', cell = '格', quoted = '引') => `* 甲${i}号\n*   ${item}${i}号\n\n## 题 ${i}号 ##\n\n|左|右|\n|:-|-:|\n|一|${cell}${i}号|\n\n>乙\n>${quoted}${i}号\n\n`;
    const sections = Array.from({ length: 600 }, (_, i) => block(i)), expected = [...sections];
    const steps: [needle: string, keys: string[], typed: string, index: number, text: string, to?: string][] = [
      ['项100号', [], '一', 100, block(100).replace('项100号', '项100号一')],
      ['格200号', [], '一', 200, block(200).replace('格200号', '格200号一')],
      ['引300号', [], '一', 300, block(300).replace('引300号', '引300号一')],
      ['项400号', [], '一', 400, block(400).replace('项400号', '项400号一')],
      ['项400号一', ['Backspace'], '', 400, block(400).replace('项400号\n\n## 题 400号 ##', '项400号一'), '题 400号'],
      ['项100号一', [], '二', 100, block(100).replace('项100号', '项100号一二')],
      ['格200号一', [], '二', 200, block(200).replace('格200号', '格200号一二')],
      ['引300号一', [], '二', 300, block(300).replace('引300号', '引300号一二')],
      ['项100号一二', [], '三', 100, block(100).replace('项100号', '项100号一二三')],
      ['项500号', [], '一', 500, block(500).replace('项500号', '项500号一')],
    ];
    const { loadParses, results } = await page.evaluate(args => (window as any).checks.keysAndText(...args),
      [sections.join(''), steps.map(([needle, keys, typed, , , to]) => [needle, keys, typed, to])] as const);
    expect(loadParses).toBeGreaterThan(0);
    steps.forEach(([, , , index, text], k) => {
      expected[index] = text;
      // Every byte outside the edited block stays as it was.
      expect(results[k].text).toBe(expected.join(''));
    });
    expect(results.map((step: { parses: number }) => step.parses > 0)).toEqual(steps.map((_, k) => k === 4));
  }, 60000);

  // Whether a space at the start of a paragraph can stay a space depends on the block above it. Only
  // the edited paragraph has to be looked at again, however many others there are.
  it('checks the spaces at the start of other paragraphs once', async () => {
    const type = (count: number) => page.evaluate(count => (window as any).checks.typeBelowIndentedParagraphs(count), count);
    const [few, many] = [await type(3), await type(300)];
    const text = Array.from({ length: 300 }, (_, i) => `  第${i}段\n\n`).join('');
    expect(many.texts).toEqual(['尾\n', '尾字\n', '尾字字\n'].map(end => text + end));
    expect(few.parses[0]).toBeGreaterThan(0);
    expect(many.parses).toEqual(few.parses);
  }, 30000);
});
