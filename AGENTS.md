# AGENTS.md：给 AI 编程助手的工作手册

本项目由 AI 编程助手（Codex、Claude 等）轮流开发。项目所有者不写代码，负责试用和反馈。每次开始工作前先读完本文件。

## 产品目标

- 一款本地 Markdown 编辑器：新建、打开、修改都要流畅。
- **正文排版与编辑交互的体验参照是官方 Typora**（https://typora.io/ 和 https://support.typora.io/），包括外观、正文排版和所见即所得交互。Typora Next 等第三方项目不作为设计或验收依据。2026-10-30 项目所有者明确允许文件导航参考其提供的 Obsidian 截图：单行紧凑文件树，侧栏可调宽和收起。
- 拿不准 Typora 的某个行为时，以本机官方客户端为准：`E:\软件工具\Typora\Typora.exe`（1.14.15）。主题 CSS 也在该安装目录里。
- 样式和交互都是原创实现，不复制 Typora 或其他项目的源码。

## 底线（任何改动都不能违反）

1. **不丢用户的文字。** 写文件只能走 `src-tauri/src/documents.rs` 里的安全写入：临时文件、原子替换、版本冲突检测。不要另写一条写盘路径。
2. **不改坏原文。** 打开后没有编辑过的文档，保存出来要和原文逐字节一致，包括 BOM 和换行符。暂时不能可靠编辑的语法进入“源码保护”，不能悄悄改写。
3. **中文输入法优先。** 处理键盘事件时检查 `isComposing`，输入法正在组词时不能打断，也不能触发快捷键。
4. **不提交**：`node_modules/`、`.tools/`、`dist/`、`src-tauri/target/`（已在 `.gitignore` 中）。

## 行内格式是源码文本

所见即所得模式里，加粗、斜体、删除线、行内代码、高亮、行内链接、尖括号与裸自动链接、反斜杠转义和实体**不是**编辑器的格式标记（mark），而是文档里的普通字符：`**加粗**` 就是 6 个字符，`[文字](地址)` 也是普通字符（引用式链接 `[文字][1]` 例外，目前仍沿用链接标记并进入源码保护）。`src/inline-source-view.ts` 用显示层把标记藏起来、给内容加样式，光标碰到时再显示。设计依据和实测见 `docs/inline-source-spike.md`、`docs/inline-source-acceptance.md`。

- 不要再用 `toggleMark` 或输入规则生成这些格式的 mark。外来的 mark（网页粘贴）会被自动写回源码字符。
- 读文字给人看（目录、预览、统计）时用 `visibleText`，不要直接用 `textContent`，否则会带出标记字符。
- 文字保存时原样写出，只在行首会变成别的结构时加转义（`guardLineStart`）。不要恢复全局转义。
- 保存校验对不上时，只放宽对不上的那一块，没碰过的块必须逐字保留，不要再用整篇默认写法兜底。
- 保存在“底稿”上进行（`src/draft-source.ts`）：行首行尾的空格是占位字符，连默认写法也读不回来的块由一个同类的替身占位，发布时再换成真正的文字；占位字符和内部标记绝不能进文件。这样每一块都能和编辑器逐一核对。改保存代码时不要绕开底稿。
- 只有半角空格和 Tab 算“空白”。全角空格、不换行空格是正文，不要用 `trim()` 或 `\s` 处理。
- 光标所在位置不能放任何额外的 DOM 节点，否则中文输入法组词会中断（已实测）。

## 目录

| 路径 | 内容 |
| --- | --- |
| `src/main.ts` | 界面骨架、菜单、快捷键、状态栏、大纲、对话框 |
| `src/editor.ts` | 编辑核心：Crepe 所见即所得 + CodeMirror 源码模式，两者之间的同步 |
| `src/session.ts` | 文档会话：路径、是否已修改、保存 / 打开 / 关闭流程 |
| `src/fidelity.ts` | 保真检查：哪些语法要进入源码保护、结构是否等价、大纲提取 |
| `src/inline-source*.ts` | 行内格式：文档里保留源码字符，显示层隐藏标记（见上方“行内格式是源码文本”） |
| `src/untouched-source.ts`、`src/local-markdown.ts` | 保存时逐字保留没碰过的内容；只写改动的那一块（局部保存） |
| `src/draft-source.ts`、`src/draft-marks.ts` | 保存用的底稿：首尾空格的占位字符、替身，以及换成文件文字 |
| `src/block-by-block.ts` | 按编辑器的块逐个拼出整篇：没碰过的块取原文，改过的块单独写、单独核对 |
| `src/rich-match.ts`、`src/same-source.ts` | 写出的结果和编辑器逐块核对；判断两段源码是不是同样的文字 |
| `src/list-labels.ts` | 列表项前面显示的编号，代替 Milkdown 会写错位置的同功能插件 |
| `src/table-repair.ts` | 表格插件的修正：撤销、重做后不再补格子；只有表头的表格，下面那行空格子填了内容才写进文件 |
| `src/paste-text.ts` | 粘贴一行纯文字时保留首尾空格；粘贴图片不丢说明 |
| `src/html-sanitize.ts` | 块级 HTML 安全过滤；文档内容变成 DOM 只能经过它 |
| `src/style.css` | 全部样式，主题变量在 `:root` 中 |
| `src-tauri/src/documents.rs` | 读写文件、编码与换行检测、本地图片读取（含 Rust 单元测试） |
| `src-tauri/src/lib.rs` | Tauri 命令注册 |
| `tests/` | Vitest 单元测试；`harness.html` / `harness.ts` 是浏览器中运行的编辑内核测试页 |
| `examples/` | 手动验收用的示例文档 |
| `docs/` | 路线图、Typora 对照验收、技术验证记录 |
| `package.ps1` | 打包 Windows 安装程序（`Croquill_<版本>_x64-setup.exe`） |
| `acceptance/installer-acceptance.ps1` | CI 自动验收：安装包安装、文件关联、打开与卸载恢复 |

## 改完之后必须做

1. `npx tsc --noEmit` 和 `npm test` 全部通过。改了 Rust 就再跑 `cargo test`（在 `src-tauri/` 下）。
   - 开发过程中只跑和改动相关的测试文件（`npx vitest run tests/某文件.test.ts`）；全量 `npm test`（改了 Rust 再加 `cargo test`）在推送前跑**一次**。
   - **CI 不跑单元测试**，你本机的全量结果是唯一一份。推送前确认所有新文件都已提交，并把实际结果（测试文件数、测试数、失败数）贴进 PR 说明或回复评论里。
   - 推送后**不要**用 `gh run watch` 等 CI 跑完，结果由审核方查看；CI 失败需要你处理时，会在 PR 评论里说明。
   - CI 只在 PR 上运行，只做类型检查、干净构建、窗口验收和安装包验收；只改文档的提交不会触发，合并到 main 后也不会再跑一遍。
2. **改了前端或 Rust 代码，必须重新运行 `build.ps1`**。`croquill.exe` 不会自动更新，不重建就会测到旧版本。可以对比 exe 和源码的修改时间来确认。
3. 在 `CHANGELOG.md` 的“未发布”部分记一笔：改了什么、对用户有什么影响。
4. 完成或新发现的事项同步到 `docs/roadmap.md`。
5. 如果做了和官方 Typora 的对照，结果写进 `docs/typora-acceptance.md`。

## 环境须知

- 开发机是 Windows 11。构建脚本优先使用项目内的便携工具链 `.tools\cargo`、`.tools\rustup`，找不到才用系统 PATH 里的。
- 依赖版本在 `package.json` 和 `Cargo.toml` 中写死了精确版本。升级依赖算单独一项工作，不要顺手升级。
- 本仓库用 `.gitattributes` 关闭了换行符自动转换。不要改这一点，示例和测试依赖文件的原始字节。

## 编译缓存与磁盘空间

`src-tauri/target` 是 Rust 编译缓存，会长到数 GB，但它让下一次构建只编译改动的部分。规则：

- **任务结束时不要自动清理**，否则下一轮构建要整份重编，非常慢。
- 需要清理时只能用 `clean.ps1`（只删 `target/debug`）或 `clean-all.ps1`（清空 `target`，保留 `croquill.exe`）；AI 运行时加 `-NoPause`。不要手动挑着删 `target` 里的个别文件或子目录，这会让 Cargo 的构建记录对不上，导致下次构建出错。
- `.tools`、`node_modules`、源码和文档任何时候都不属于清理范围。
- 汇报时顺带说一下 `src-tauri/target` 的大小；超过 5 GB 时提醒项目所有者可以运行 `clean.ps1`。

## 和项目所有者沟通

- 用中文和大白话。说清楚“现在能做什么、还不能做什么、需要他做什么”，不要堆术语。
- 需要他动手时，给出具体步骤，例如“右键 `build.ps1` → 使用 PowerShell 运行”。
- 结论直接给，不要层层加免责声明。实测过的说实测结果，没测过的就说“没测”。
