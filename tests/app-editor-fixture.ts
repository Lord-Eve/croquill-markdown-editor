import { expect } from 'vitest';
import type { Page } from '@playwright/test';
import { currentFile, focusApp, openFileApp } from './app-files-fixture';

/** A caret position: after or before a text, the first one or number `nth`, or in the n-th empty paragraph. */
export type Place = { after: string; nth?: number } | { before: string; nth?: number } | { empty: number };

/** The app in a page of its own, with a file open in the rich mode. */
export class App {
  constructor(readonly page: Page, private readonly baseURL: string) {}
  async open(source: string) {
    const { page } = this;
    await openFileApp(page, this.baseURL, { files: { [currentFile]: source } });
    await page.evaluate(() => {
      const h = (window as any).fileApp, view = () => h.surface.richView();
      h.select = (anchor: number, head = anchor) => {
        const v = view(), base = Object.getPrototypeOf(v.state.selection.constructor);
        const TextSelection = base.fromJSON ? base : v.state.selection.constructor;
        v.dispatch(v.state.tr.setSelection(TextSelection.fromJSON(v.state.doc, { type: 'text', anchor, head })).setMeta('closeHistory$', true));
        v.focus();
      };
      h.locate = (where: Place) => {
        const empty: number[] = [], found: number[] = [];
        view().state.doc.descendants((node: any, at: number) => {
          if (node.type.name === 'paragraph' && !node.childCount) empty.push(at + 1);
          if (!node.isText || 'empty' in where) return;
          const needle = 'after' in where ? where.after : where.before, hit = node.text.indexOf(needle);
          if (hit >= 0) found.push(at + hit + ('after' in where ? needle.length : 0));
        });
        const pos = 'empty' in where ? empty.at(where.empty) : found[where.nth ?? 0];
        if (pos === undefined) throw Error('Missing place: ' + JSON.stringify(where));
        return pos;
      };
      // The blocks as a reader sees them, for a comparison that shares no code with the writer.
      // Spaces at the edges of a line do not count, and in a cell a `<br />` is a line break.
      const shown = (node: any, cell = false, unguard = false): any => {
        const { name } = node.type, { attrs } = node;
        // Pasted source can have other line endings than the file.
        if (name === 'croquill_raw_block' || name === 'croquill_html_comment') return [name, String(attrs.value).replace(/[ \t\r\n]+$/, '').replaceAll('\r\n', '\n')];
        if (node.type.spec.code) return [name, attrs.language, node.textContent.replaceAll('\r\n', '\n')];
        if (node.isTextblock) {
          let text = '';
          node.forEach((child: any) => {
            text += child.isText ? child.text.replaceAll('\r\n', '\n') : child.type.name !== 'hardbreak' ? JSON.stringify([child.type.name, child.attrs]) :
              cell || !child.attrs.croquillHtmlBreak ? '\n' : child.attrs.croquillHtmlBreak;
          });
          const lines = text.replaceAll('&#x20;', ' ').split('\n').map(line => line.replace(/^[ \t]+|[ \t]+$/g, ''))
            .map(line => unguard ? line.replace(/^\\(?=[-#>*+<=`~$|[_])/, '').replace(/^(\d+)\\(?=[.)])/, '$1') : line)
            .map(line => unguard && name === 'heading' ? line.replace(/\\(?=#+$)/, '') : line);
          // Where a blank line cannot stand for an empty paragraph, a line with a break does.
          return [name, attrs.level ?? '', lines.join('\n') === '<br />' ? '' : lines.join('\n')];
        }
        // The editor shows an empty row below a header that is alone in the file.
        const blocks = name === 'table' && attrs.headerOnly && node.childCount === 2 && !node.child(1).textContent ? [node.child(0)] : node.content.content;
        const children = blocks.map((child: any) => shown(child, cell || /^table/.test(name), unguard));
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
  /** Put the caret there, or select the text up to `to`. */
  place(where: Place, to = where) {
    return this.page.evaluate(([where, to]) => { const h = (window as any).fileApp; h.select(h.locate(where), h.locate(to)); }, [where, to]);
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
  async redo() { await this.page.keyboard.press('Control+y'); return this.state(); }
  /** The text after several steps, with the writer kept out until the last one, as with the keys held down. */
  atOnce(command: 'undo' | 'redo', steps: number): Promise<string> {
    return this.page.evaluate(([command, steps]) => {
      const { surface } = (window as any).fileApp;
      for (let i = 0; i < Number(steps); i++) surface.format(command);
      return surface.getMarkdown();
    }, [command, steps]);
  }
  /** Text from another program, which can add other formats. */
  paste(text: string, formats: Record<string, string> = {}) {
    return this.page.evaluate(formats => {
      const { surface } = (window as any).fileApp, view = surface.richView(), clipboardData = new DataTransfer();
      view.dispatch(view.state.tr.setMeta('closeHistory$', true));
      for (const [type, data] of Object.entries(formats)) clipboardData.setData(type, data);
      view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, { 'text/plain': text, ...formats });
  }
  /** What Croquill puts on the clipboard for the selection. */
  copy(): Promise<Record<string, string>> {
    return this.page.evaluate(() => {
      const clipboardData = new DataTransfer();
      (window as any).fileApp.surface.richView().dom.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }));
      return Object.fromEntries([...clipboardData.types].map(type => [type, clipboardData.getData(type)]));
    });
  }
  /** Replace all matches with the search panel. */
  async replaceAll(query: string, replacement: string) {
    await this.page.keyboard.press('Control+h');
    await this.page.locator('[aria-label="查找内容"]').fill(query);
    await this.page.locator('[aria-label="替换为"]').fill(replacement);
    await this.page.locator('[data-search-command="all"]').click();
    await this.page.locator('[data-search-command="close"]').click();
    return this.state();
  }
  /** Click the checkbox of the task with this text. */
  async tick(text: string) {
    await this.page.locator('.milkdown-list-item-block', { hasText: text }).last().locator('.label-wrapper').first().click();
    return this.state();
  }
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
