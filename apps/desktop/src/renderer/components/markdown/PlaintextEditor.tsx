import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import {
  Compartment,
  EditorState,
  EditorSelection,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  keymap,
  lineNumbers,
  type DecorationSet,
  ViewPlugin,
  WidgetType,
  type ViewUpdate,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import { syntaxHighlighting } from '@codemirror/language';
import { SearchCursor } from '@codemirror/search';
import { showMinimap } from '@replit/codemirror-minimap';
import { colorRegistry } from '@/themes/color-registry';
import '@/themes/colors';

import {
  clampAppearanceCodeSize,
  DEFAULT_APPEARANCE_SETTINGS,
} from '@/../shared/appearanceSettings';
import { cn } from '@/lib/utils';
import {
  githubLightHighlight,
  githubDarkHighlight,
  githubLightEditorTheme,
  githubDarkEditorTheme,
  plainLightEditorTheme,
  plainDarkEditorTheme,
  markdownLightEditorTheme,
  markdownDarkEditorTheme,
} from './codemirrorGithubTheme';
import {
  getLoadedCodeMirrorLanguage,
  hasCodeMirrorLanguage,
  loadCodeMirrorLanguage,
  resolveCodeMirrorLanguageKey,
} from './codemirrorLanguages';
import { diffLineHighlight, isDiffLanguage } from './codemirrorDiffLines';
import {
  clamp,
  findMarkdownTableAtLine,
  markdownTableDecorationField,
  collectMarkdownTableBlocks,
  collectMarkdownTableHiddenRanges,
  runHistoryCommandPreservingScroll,
  tableMenuLabelsFacet,
  type MarkdownTableBlock,
  type TableMenuLabels,
} from './markdownTableLivePreview';
import {
  markdownMermaidDecorationField,
  mermaidLocaleFacet,
  findMermaidBlocks,
} from './markdownMermaidLivePreview';
import {
  imageBaseDirFacet,
  imageLocaleFacet,
  imageRemoteOriginFacet,
  markdownImageDecorationField,
  findImageTargets,
} from './markdownImageLivePreview';
import type { RemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import {
  docSearchIndexOfLine,
  docSearchRangesField,
  filterVisibleDocSearchRanges,
  setDocSearchRangesEffect,
  type DocSearchHiddenRange,
  type DocSearchRange,
} from './docSearchRanges';
import { computeFenceLineRoles, type FenceLineRole } from './markdownFenceLines';
import { bindHexColorSwatch, destroyHexColorPicker } from './hexColorPicker';
import { colorToCssHex, findHexColors, getPlaintextEditorChrome } from './plaintextEditorChrome';
import { useIsDarkMode } from './useIsDarkMode';

export interface PlaintextEditorSearchHandle {
  findAll: (query: string) => number;
  setActive: (index: number) => void;
  indexOfLine: (line: number) => number;
  clear: () => void;
}

export interface PlaintextEditorSelectionLineRange {
  startLine: number;
  endLine: number;
}

export interface PlaintextEditorHandle {
  getValue: () => string;
  insertMarkdownTableAt: (coords?: { x: number; y: number }) => void;
  setValue: (next: string) => void;
  search: PlaintextEditorSearchHandle;
  getViewportTopLine: () => number | null;
  scrollToLine: (line: number) => void;
  getSelectionText: () => string | null;
  getSelectionLineRange: () => PlaintextEditorSelectionLineRange | null;
}

export interface PlaintextEditorProps {
  initialValue: string;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  wordWrap?: boolean;
  showLineNumbers?: boolean;
  className?: string;
  language?: string;
  initialScrollTop?: number;
  initialScrollLine?: number | null;
  initialScrollOffset?: number | null;
  imageBaseDir?: string;
  imageRemoteOrigin?: RemoteMediaOrigin | null;
  onScroll?: (top: number, line: number | null, offset: number | null) => void;
  /** 1-based lines that differ from the Git baseline and still exist in the current file. */
  changedLines?: ReadonlySet<number>;
  /** Save shortcut fallback when focus is inside CodeMirror. */
  onSave?: () => void;
}

// ── 大文件降级阈值 ─────────────────────────────────────────────────────────
// CodeMirror 6 自带视口虚拟化, 普通大文件本身没问题, 但下面两件事会变态:
//   1) lineWrapping 会对每行按 viewport 宽度跑一次 measure, 一行 1 MB 的
//      minified bundle / 压缩 JSON → 主线程冻结 2-5 秒。
//   2) syntax highlighting (Lezer) 会全文 lex; 对压缩 JS 一类无格式文件,
//      lex 内存峰值是文档大小的 3-5 倍, 同时把 highlight tree 完整建出来。
// 所以接入两道阈值: 文档过大 / 单行过长时, 自动关掉这两个 feature 进
// "大文件预览模式", 保留 CodeMirror 的滚动 + 编辑能力, 但不再做格式化。
const LARGE_DOC_BYTES = 256 * 1024;       // 文档总字节阈值 (utf-16 char 近似)
const LONG_LINE_CHARS = 5_000;            // 任一行超过这个字符数 → 关 wrap
let pendingEditorFontSizeWrite: number | null = null;
let editorFontSizeWriteRunning = false;

function detectLargeDoc(doc: string): { largeDoc: boolean; longLine: boolean } {
  const largeDoc = doc.length > LARGE_DOC_BYTES;
  let longLine = false;
  if (largeDoc) {
    let prev = -1;
    for (let i = 0; i < doc.length; i++) {
      if (doc.charCodeAt(i) === 10 ) {
        if (i - prev - 1 > LONG_LINE_CHARS) {
          longLine = true;
          break;
        }
        prev = i;
      }
    }
    if (!longLine && doc.length - prev - 1 > LONG_LINE_CHARS) longLine = true;
  }
  return { largeDoc, longLine };
}

const matchDeco = Decoration.mark({ class: 'cm-doc-search-match' });
const activeDeco = Decoration.mark({ class: 'cm-doc-search-match cm-doc-search-active' });

export const searchHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setDocSearchRangesEffect)) continue;
      const ranges = e.value;
      next =
        ranges.length === 0
          ? Decoration.none
          : Decoration.set(ranges.map((r) => (r.active ? activeDeco : matchDeco).range(r.from, r.to)));
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const setGitChangedLinesEffect = StateEffect.define<ReadonlySet<number>>();
const EMPTY_CHANGED_LINES: ReadonlySet<number> = new Set();
const gitChangedLineDecoration = Decoration.line({ class: 'cm-git-changed-line' });

const gitChangedLinesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (!effect.is(setGitChangedLinesEffect)) continue;
      const ranges = [...effect.value]
        .sort((a, b) => a - b)
        .filter((line) => line >= 1 && line <= tr.state.doc.lines)
        .map((line) => gitChangedLineDecoration.range(tr.state.doc.line(line).from));
      next = ranges.length > 0 ? Decoration.set(ranges) : Decoration.none;
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function createCodeMinimap(changedLineColor: string) {
  return showMinimap.compute([gitChangedLinesField], (state) => {
    const gutter: Record<number, string> = {};
    state.field(gitChangedLinesField).between(0, state.doc.length, (from) => {
      gutter[state.doc.lineAt(from).number] = changedLineColor;
    });
    return {
      create: () => {
        const dom = document.createElement('div');
        const labels = document.createElement('div');
        labels.className = 'cm-minimap-mark-labels';
        dom.appendChild(labels);
        return { dom };
      },
      showOverlay: 'mouse-over',
      gutters: Object.keys(gutter).length > 0 ? [gutter] : [],
    };
  });
}

type MinimapMark = { line: number; label: string };
const MINIMAP_MARK_RE = /^\s*\/\/\s*MARK\s*[:：]\s*-?\s*(.+?)\s*$/i;
const MINIMAP_SCALE = 4;

export function parseMinimapMarkLabel(lineText: string): string | null {
  return MINIMAP_MARK_RE.exec(lineText)?.[1].trim().slice(0, 80) || null;
}

function collectMinimapMarks(view: EditorView): MinimapMark[] {
  const marks: MinimapMark[] = [];
  for (let lineNumber = 1; lineNumber <= view.state.doc.lines; lineNumber += 1) {
    const label = parseMinimapMarkLabel(view.state.doc.line(lineNumber).text);
    if (label) marks.push({ line: lineNumber, label });
  }
  return marks;
}

function getMinimapMarkTop(view: EditorView, lineNumber: number): number | null {
  const canvas = view.dom.querySelector<HTMLCanvasElement>('.cm-minimap-inner canvas');
  const canvasHeight =
    Number.parseFloat(canvas?.style.height ?? '') || canvas?.getBoundingClientRect().height;
  if (!canvasHeight) return null;
  const contentStyle = getComputedStyle(view.contentDOM);
  const lineHeight =
    (Number.parseFloat(contentStyle.lineHeight) ||
      Number.parseFloat(contentStyle.fontSize) * 1.5) /
    MINIMAP_SCALE;
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return null;
  const { clientHeight, scrollHeight, scrollTop } = view.scrollDOM;
  const scrollPercent =
    scrollHeight > clientHeight ? scrollTop / (scrollHeight - clientHeight) : 0;
  const paddingTop = view.documentPadding.top / MINIMAP_SCALE;
  const paddingBottom = view.documentPadding.bottom / MINIMAP_SCALE;
  const totalHeight = paddingTop + paddingBottom + view.state.doc.lines * lineHeight;
  const canvasTop = Math.max(0, scrollPercent * (totalHeight - canvasHeight));
  const offsetTop = Math.max(0, paddingTop - canvasTop);
  const startIndex = Math.round(Math.max(0, canvasTop - paddingTop) / lineHeight);
  const endIndex = startIndex + Math.round((canvasHeight - offsetTop) / lineHeight);
  if (lineNumber <= startIndex || lineNumber > endIndex) return null;
  return Math.max(6, Math.min(canvasHeight - 6, offsetTop + (lineNumber - 1) * lineHeight));
}

class MinimapMarkLabels {
  private readonly resizeObserver: ResizeObserver | null;
  private marks: MinimapMark[];
  private frame: number | null = null;

  constructor(private readonly view: EditorView) {
    this.marks = collectMinimapMarks(view);
    view.scrollDOM.addEventListener('scroll', this.schedule, { passive: true });
    this.resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => this.schedule());
    this.resizeObserver?.observe(view.dom);
    this.schedule();
  }

  update(update: ViewUpdate) {
    if (update.docChanged) this.marks = collectMinimapMarks(update.view);
    if (update.docChanged || update.geometryChanged) this.schedule();
  }

  destroy() {
    this.view.scrollDOM.removeEventListener('scroll', this.schedule);
    this.resizeObserver?.disconnect();
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
  }

  private readonly schedule = () => {
    if (this.frame !== null) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      this.render();
    });
  };

  private render() {
    const layer = this.view.dom.querySelector<HTMLElement>('.cm-minimap-mark-labels');
    if (!layer) return;
    layer.replaceChildren();
    for (const mark of this.marks) {
      const top = getMinimapMarkTop(this.view, mark.line);
      if (top === null) continue;
      const label = document.createElement('div');
      label.className = 'cm-minimap-mark-label';
      label.textContent = mark.label;
      label.style.top = `${top}px`;
      layer.appendChild(label);
    }
  }
}

const minimapMarkLabels = ViewPlugin.fromClass(MinimapMarkLabels);

class HexColorWidget extends WidgetType {
  constructor(private readonly color: string) {
    super();
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-hex-color-swatch';
    // 色块展示的是文档里的颜色值(可能是 `0x3E4450`),不是主题 token。
    span.style.backgroundColor = colorToCssHex(this.color) ?? 'transparent';
    span.dataset.color = this.color;
    span.setAttribute('aria-label', this.color);
    bindHexColorSwatch(span, view);
    return span;
  }

  eq(other: HexColorWidget): boolean {
    return this.color === other.color;
  }

  updateDOM(dom: HTMLElement): boolean {
    dom.style.backgroundColor = colorToCssHex(this.color) ?? 'transparent';
    dom.dataset.color = this.color;
    dom.setAttribute('aria-label', this.color);
    return true;
  }
}

const hexColorPreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private readonly view: EditorView;

    constructor(view: EditorView) {
      this.view = view;
      this.decorations = this.buildDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = this.buildDecorations(update.view);
      }
    }

    private buildDecorations(view: EditorView): DecorationSet {
      const builder = new RangeSetBuilder<Decoration>();
      // 只扫可视行，大文件滚动时也只承担当前视口的成本。
      for (const range of view.visibleRanges) {
        let line = view.state.doc.lineAt(range.from);
        while (line.from <= range.to) {
          for (const match of findHexColors(line.text)) {
            builder.add(
              line.from + match.from,
              line.from + match.from,
              Decoration.widget({
                widget: new HexColorWidget(match.color),
                side: -1,
              }),
            );
          }
          if (line.to >= view.state.doc.length) break;
          line = view.state.doc.line(line.number + 1);
        }
      }
      return builder.finish();
    }

    destroy() {
      destroyHexColorPicker(this.view);
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);

/**
 * 收集"用户看不见"的 doc 区间,搜索命中落在其中就丢弃,保证搜索条的命中
 * 计数与真正画出来的高亮**一一对应** —— 用户要的是"搜到的就一定能看见",
 * 宁可少报一个不可见的命中,也不要报一个点不到的高亮。
 * markdown 之外的文件没有任何 replace widget / conceal,直接返回空数组。
 *
 * - 表格:结构字符(分隔行、竖线、padding)由表格模块给出;单元格文字由表格
 *   widget 负责高亮,所以**不**在这里排除整个表格块。
 * - 图片:预览只渲染 <img>,alt 文本不可见,整块排除。
 * - mermaid:整块是异步渲染出的 SVG,源码区间到图上文字没有可计算的映射
 *   (详见 markdownMermaidLivePreview 顶部说明),无法在图内定位高亮 → 整块排除。
 * - conceal 标记(标题 `#`、列表符号、`**`、反引号、引用 `>`、分割线、围栏
 *   标记行):live preview 把它们替换成 widget / 空白,命中的字符不存在于
 *   屏幕上 → 按静态口径排除。
 */
export function collectDocSearchHiddenRanges(
  doc: EditorView['state']['doc'],
  isMarkdown: boolean,
): DocSearchHiddenRange[] {
  if (!isMarkdown) return [];
  const blocks = collectMarkdownTableBlocks(doc);
  return [
    ...collectMarkdownTableHiddenRanges(doc, blocks),
    ...findImageTargets(doc).map((target) => ({ from: target.from, to: target.to })),
    ...findMermaidBlocks(doc).map((block) => ({ from: block.from, to: block.to })),
    ...collectMarkdownConcealedRanges(doc, blocks),
  ];
}

function collectMarkdownConcealedRanges(
  doc: EditorView['state']['doc'],
  tableBlocks: MarkdownTableBlock[],
): DocSearchHiddenRange[] {
  const out: DocSearchHiddenRange[] = [];
  const fenceLines = computeFenceLineRoles(doc);
  const tableRanges = tableBlocks.map((block) => ({
    fromLine: doc.lineAt(block.from).number,
    toLine: doc.lineAt(block.to).number,
  }));
  let tableIndex = 0;
  for (let number = 1; number <= doc.lines; number++) {
    const line = doc.line(number);
    const role = fenceLines.get(number);
    if (role === 'body') continue;
    if (role === 'first' || role === 'last') {
      if (line.text.length > 0) out.push({ from: line.from, to: line.to });
      continue;
    }
    while (tableIndex < tableRanges.length && tableRanges[tableIndex].toLine < number) {
      tableIndex++;
    }
    if (
      tableIndex < tableRanges.length &&
      number >= tableRanges[tableIndex].fromLine &&
      number <= tableRanges[tableIndex].toLine
    ) {
      continue;
    }
    addMarkdownConcealDecorations(collectOnlyBuilder(out), line.from, line.text, []);
  }
  return out;
}

function collectOnlyBuilder(out: DocSearchHiddenRange[]): RangeSetBuilder<Decoration> {
  return { add: (from: number, to: number) => void out.push({ from, to }) } as unknown as RangeSetBuilder<Decoration>;
}
class MarkdownMarkerWidget extends WidgetType {
  constructor(
    private readonly kind: 'empty' | 'bullet' | 'ordered' | 'checked' | 'unchecked',
    private readonly label = '',
  ) {
    super();
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.setAttribute('aria-hidden', 'true');
    span.className = `cm-md-marker cm-md-marker-${this.kind}`;
    if (this.kind === 'bullet') span.textContent = '• ';
    if (this.kind === 'ordered') span.textContent = this.label;
    if (this.kind === 'checked') span.textContent = '☑ ';
    if (this.kind === 'unchecked') span.textContent = '☐ ';
    return span;
  }

  eq(other: MarkdownMarkerWidget): boolean {
    return this.kind === other.kind && this.label === other.label;
  }
}

const emptyMarkdownMarker = Decoration.replace({
  widget: new MarkdownMarkerWidget('empty'),
});
const bulletMarkdownMarker = Decoration.replace({
  widget: new MarkdownMarkerWidget('bullet'),
});
function orderedMarkdownMarker(label: string): Decoration {
  return Decoration.replace({
    widget: new MarkdownMarkerWidget('ordered', label),
  });
}
const checkedMarkdownMarker = Decoration.replace({
  widget: new MarkdownMarkerWidget('checked'),
});
const uncheckedMarkdownMarker = Decoration.replace({
  widget: new MarkdownMarkerWidget('unchecked'),
});

class MarkdownHorizontalRuleWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.setAttribute('aria-hidden', 'true');
    span.className = 'cm-md-horizontal-rule';
    return span;
  }
}

const horizontalRuleMarker = Decoration.replace({
  widget: new MarkdownHorizontalRuleWidget(),
});

const markdownLivePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    fenceLines: Map<number, FenceLineRole>;

    constructor(view: EditorView) {
      this.fenceLines = computeFenceLineRoles(view.state.doc);
      this.decorations = this.buildDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged) {
        this.fenceLines = computeFenceLineRoles(update.state.doc);
      }
      if (update.docChanged || update.viewportChanged || update.selectionSet) {
        this.decorations = this.buildDecorations(update.view);
      }
    }

    private buildDecorations(view: EditorView): DecorationSet {
      const builder = new RangeSetBuilder<Decoration>();
      const seen = new Set<number>();
      const tableLines = new Set<number>();

      for (const range of view.visibleRanges) {
        let line = view.state.doc.lineAt(range.from);
        while (line.from <= range.to) {
          const tableBlock = findMarkdownTableAtLine(view, line.number);
          if (tableBlock && !tableLines.has(line.number)) {
            const fromLine = view.state.doc.lineAt(tableBlock.from);
            const toLine = view.state.doc.lineAt(tableBlock.to);
            for (let n = fromLine.number; n <= toLine.number; n++) tableLines.add(n);
            line = view.state.doc.lineAt(tableBlock.to);
            if (line.to >= view.state.doc.length) break;
            line = view.state.doc.line(line.number + 1);
            continue;
          }
          if (!seen.has(line.from) && !tableLines.has(line.number)) {
            seen.add(line.from);
            const fenceRole = this.fenceLines.get(line.number);
            if (fenceRole) {
              builder.add(
                line.from,
                line.from,
                Decoration.line({ class: `cm-md-fence-line cm-md-fence-${fenceRole}` }),
              );
              if (fenceRole !== 'body') {
                const revealed =
                  view.hasFocus &&
                  view.state.selection.ranges.some(
                    (r) =>
                      Math.min(r.anchor, r.head) <= line.to &&
                      Math.max(r.anchor, r.head) >= line.from,
                  );
                if (!revealed && line.text.length > 0) {
                  builder.add(line.from, line.to, emptyMarkdownMarker);
                }
              }
            } else {
              const cls = markdownLineClass(line.text);
              if (cls) builder.add(line.from, line.from, Decoration.line({ class: cls }));
              addMarkdownConcealDecorations(
                builder,
                line.from,
                line.text,
                getLineRevealRanges(view, line.from, line.to),
              );
            }
          }
          if (line.to >= view.state.doc.length) break;
          line = view.state.doc.line(line.number + 1);
        }
      }

      return builder.finish();
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);

const lastPrimaryClickPos = new WeakMap<EditorView, number>();

const markdownMouseSelection = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (
      event.button !== 0 ||
      event.shiftKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey
    ) {
      return false;
    }
    const coordsPos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
    if (coordsPos == null) return false;
    const storedPos = event.detail >= 2 ? lastPrimaryClickPos.get(view) : undefined;
    const pos =
      storedPos !== undefined
        ? Math.min(storedPos, view.state.doc.length)
        : coordsPos;
    if (event.detail === 1) lastPrimaryClickPos.set(view, coordsPos);

    if (event.detail === 2) {
      event.preventDefault();
      view.focus();
      const word = findVisibleWordAt(view, pos);
      view.dispatch({ selection: EditorSelection.range(word.from, word.to) });
      return true;
    }

    if (event.detail >= 3) {
      event.preventDefault();
      view.focus();
      const line = view.state.doc.lineAt(pos);
      view.dispatch({ selection: EditorSelection.range(line.from, line.to) });
      return true;
    }

    event.preventDefault();
    view.focus();
    view.dispatch({ selection: EditorSelection.cursor(pos) });

    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;

    const cleanup = () => {
      document.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('mouseup', onMouseUp, true);
    };

    const onMouseMove = (moveEvent: MouseEvent) => {
      const moved = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
      if (!dragging && moved <= 4) return;
      dragging = true;
      moveEvent.preventDefault();
      const head = view.posAtCoords({ x: moveEvent.clientX, y: moveEvent.clientY }, false);
      if (head == null) return;
      view.dispatch({ selection: EditorSelection.range(pos, head) });
    };

    const onMouseUp = (upEvent: MouseEvent) => {
      cleanup();
      upEvent.preventDefault();
      if (!dragging) {
        view.dispatch({ selection: EditorSelection.cursor(pos) });
      }
    };

    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('mouseup', onMouseUp, true);
    return true;
  },
});

function findVisibleWordAt(
  view: EditorView,
  pos: number,
): { from: number; to: number } {
  const line = view.state.doc.lineAt(pos);
  const text = line.text;
  const visibleStart = getVisibleContentStart(text);
  const localPos = pos - line.from;

  if (localPos < visibleStart) {
    return { from: line.from, to: line.from + visibleStart };
  }

  let from = localPos;
  let to = localPos;
  while (from > visibleStart && !isWordBoundaryChar(text[from - 1])) from--;
  while (to < text.length && !isWordBoundaryChar(text[to])) to++;
  if (from === to) {
    if (from > visibleStart) from--;
    else if (to < text.length) to++;
  }
  return { from: line.from + from, to: line.from + to };
}

function getVisibleContentStart(text: string): number {
  const heading = /^#{1,6}\s+/.exec(text);
  if (heading) return heading[0].length;
  const task = /^\s*[-*+]\s+\[[ xX]\]\s+/.exec(text);
  if (task) return task[0].length;
  const bullet = /^\s*[-*+]\s+/.exec(text);
  if (bullet) return bullet[0].length;
  const ordered = /^\s*\d+[.)]\s+/.exec(text);
  if (ordered) return ordered[0].length;
  const quote = /^\s*>\s?/.exec(text);
  if (quote) return quote[0].length;
  return 0;
}

function isWordBoundaryChar(char: string): boolean {
  return /[\s\p{P}\p{S}]/u.test(char);
}

function markdownLineClass(text: string): string | null {
  const heading = /^(#{1,6})\s+/.exec(text);
  if (heading) return `cm-md-heading-line cm-md-heading-${heading[1].length}`;
  if (/^\s*>\s?/.test(text)) return 'cm-md-quote-line';
  if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(text)) return 'cm-md-list-line cm-md-task-line';
  if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(text)) return 'cm-md-list-line';
  if (/^\s*\|.*\|\s*$/.test(text)) return 'cm-md-table-line';
  if (/^\s*(```|~~~)/.test(text)) return 'cm-md-fence-line';
  return null;
}

function addMarkdownConcealDecorations(
  builder: RangeSetBuilder<Decoration>,
  lineFrom: number,
  text: string,
  revealRanges: Array<{ from: number; to: number }>,
): void {
  const heading = /^(#{1,6})\s+/.exec(text);
  if (heading) {
    addConcealUnlessRevealed(
      builder,
      lineFrom,
      0,
      heading[0].length,
      revealRanges,
      emptyMarkdownMarker,
      { revealStart: heading[0].length, revealEnd: text.length },
    );
    addInlineMarkerConceals(builder, lineFrom, text, heading[0].length, revealRanges);
    return;
  }

  const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+/.exec(text);
  if (task) {
    const marker = task[2].toLowerCase() === 'x' ? checkedMarkdownMarker : uncheckedMarkdownMarker;
    addConcealUnlessRevealed(
      builder,
      lineFrom,
      task[1].length,
      task[0].length,
      revealRanges,
      marker,
      { revealStart: task[1].length, revealEnd: task[1].length + 1 },
    );
    addInlineMarkerConceals(builder, lineFrom, text, task[0].length, revealRanges);
    return;
  }

  const bullet = /^(\s*)[-*+]\s+/.exec(text);
  if (bullet) {
    addConcealUnlessRevealed(
      builder,
      lineFrom,
      bullet[1].length,
      bullet[0].length,
      revealRanges,
      bulletMarkdownMarker,
      { revealStart: bullet[1].length, revealEnd: bullet[1].length + 1 },
    );
    addInlineMarkerConceals(builder, lineFrom, text, bullet[0].length, revealRanges);
    return;
  }

  const ordered = /^(\s*)(\d+[.)])\s+/.exec(text);
  if (ordered) {
    addConcealUnlessRevealed(
      builder,
      lineFrom,
      ordered[1].length,
      ordered[0].length,
      revealRanges,
      orderedMarkdownMarker(`${ordered[2]} `),
      { revealStart: ordered[1].length, revealEnd: ordered[1].length + ordered[2].length },
    );
    addInlineMarkerConceals(builder, lineFrom, text, ordered[0].length, revealRanges);
    return;
  }

  const quote = /^(\s*)>\s?/.exec(text);
  if (quote) {
    addConcealUnlessRevealed(
      builder,
      lineFrom,
      quote[1].length,
      quote[0].length,
      revealRanges,
      emptyMarkdownMarker,
      { revealStart: quote[0].length, revealEnd: text.length },
    );
    addInlineMarkerConceals(builder, lineFrom, text, quote[0].length, revealRanges);
    return;
  }

  if (/^\s*(```|~~~)/.test(text)) return;
  const horizontalRule = /^(\s*)(?:-{3,}|\*{3,}|_{3,})\s*$/.exec(text);
  if (horizontalRule) {
    addConcealUnlessRevealed(
      builder,
      lineFrom,
      horizontalRule[1].length,
      text.length,
      revealRanges,
      horizontalRuleMarker,
      { revealStart: horizontalRule[1].length, revealEnd: text.length },
    );
    return;
  }
  addInlineMarkerConceals(builder, lineFrom, text, 0, revealRanges);
}

function addInlineMarkerConceals(
  builder: RangeSetBuilder<Decoration>,
  lineFrom: number,
  text: string,
  minIndex: number,
  revealRanges: Array<{ from: number; to: number }>,
): void {
  const ranges = [
    ...getPairedMarkerConceals(text, /\*\*([^*\n]+)\*\*/g, 2, minIndex, revealRanges),
    ...getPairedMarkerConceals(text, /`([^`\n]+)`/g, 1, minIndex, revealRanges),
  ].sort((a, b) => a.from - b.from || a.to - b.to);

  for (const range of ranges) {
    builder.add(lineFrom + range.from, lineFrom + range.to, range.decoration);
  }
}

function getPairedMarkerConceals(
  text: string,
  regex: RegExp,
  markerLength: number,
  minIndex: number,
  revealRanges: Array<{ from: number; to: number }>,
): Array<{ from: number; to: number; decoration: Decoration }> {
  const ranges: Array<{ from: number; to: number; decoration: Decoration }> = [];
  for (const match of text.matchAll(regex)) {
    const start = match.index;
    if (start == null || start < minIndex) continue;
    const end = start + match[0].length;
    const shouldReveal = rangeTouchesAnyReveal(
      start + markerLength,
      end - markerLength,
      revealRanges,
    );
    if (shouldReveal) continue;
    ranges.push(
      { from: start, to: start + markerLength, decoration: emptyMarkdownMarker },
      { from: end - markerLength, to: end, decoration: emptyMarkdownMarker },
    );
  }
  return ranges;
}

function getLineRevealRanges(
  view: EditorView,
  lineFrom: number,
  lineTo: number,
): Array<{ from: number; to: number }> {
  if (!view.hasFocus) return [];
  const out: Array<{ from: number; to: number }> = [];
  for (const range of view.state.selection.ranges) {
    const from = Math.max(Math.min(range.anchor, range.head), lineFrom);
    const to = Math.min(Math.max(range.anchor, range.head), lineTo);
    if (range.empty) {
      if (range.anchor >= lineFrom && range.anchor <= lineTo) {
        const local = range.anchor - lineFrom;
        out.push({ from: local, to: local });
      }
    } else if (from <= to) {
      out.push({ from: from - lineFrom, to: to - lineFrom });
    }
  }
  return out;
}

function addConcealUnlessRevealed(
  builder: RangeSetBuilder<Decoration>,
  lineFrom: number,
  from: number,
  to: number,
  revealRanges: Array<{ from: number; to: number }>,
  conceal: Decoration,
  revealArea: { revealStart: number; revealEnd: number },
): void {
  if (rangeTouchesAnyReveal(revealArea.revealStart, revealArea.revealEnd, revealRanges)) return;
  builder.add(lineFrom + from, lineFrom + to, conceal);
}

function rangeTouchesAnyReveal(
  from: number,
  to: number,
  revealRanges: Array<{ from: number; to: number }>,
): boolean {
  return revealRanges.some((range) => {
    if (range.from === range.to) return range.from >= from && range.from < to;
    return range.from < to && range.to > from;
  });
}

function toggleMarkdownStrong(view: EditorView): boolean {
  const transaction = view.state.changeByRange((range) => {
    const doc = view.state.doc;
    const from = Math.min(range.anchor, range.head);
    const to = Math.max(range.anchor, range.head);
    const line = doc.lineAt(from);
    const lineText = line.text;
    const overlappedStrong = findOverlappingStrong(lineText, from, to, line.from);
    if (overlappedStrong) {
      const selectionFrom = range.empty
        ? clamp(range.from - 2, overlappedStrong.openFrom, overlappedStrong.closeFrom - 2)
        : Math.max(from - 2, overlappedStrong.openFrom);
      const selectionTo = range.empty
        ? selectionFrom
        : Math.min(to - 2, overlappedStrong.closeFrom - 2);
      return {
        changes: [
          { from: overlappedStrong.closeFrom, to: overlappedStrong.closeTo },
          { from: overlappedStrong.openFrom, to: overlappedStrong.openTo },
        ],
        range: range.empty
          ? EditorSelection.cursor(selectionFrom)
          : EditorSelection.range(selectionFrom, selectionTo),
      };
    }

    if (!range.empty) {
      return {
        changes: [
          { from: to, insert: '**' },
          { from, insert: '**' },
        ],
        range: EditorSelection.range(from + 2, to + 2),
      };
    }

    const word = findMarkdownStrongTarget(doc, range.from);
    if (word) {
      return {
        changes: [
          { from: word.to, insert: '**' },
          { from: word.from, insert: '**' },
        ],
        range: EditorSelection.range(word.from + 2, word.to + 2),
      };
    }

    return {
      changes: { from: range.from, insert: '****' },
      range: EditorSelection.cursor(range.from + 2),
    };
  });

  view.dispatch(transaction, { userEvent: 'input' });
  return true;
}

function insertMarkdownTableShortcut(view: EditorView): boolean {
  const selection = view.state.selection.main;
  if (!selection.empty) return false;
  return insertMarkdownTable(view, selection.from, { requireSlashCommand: true });
}

function insertMarkdownTable(
  view: EditorView,
  pos: number,
  opts?: { requireSlashCommand?: boolean },
): boolean {
  const line = view.state.doc.lineAt(pos);
  const table = '| Header 1 | Header 2 |\n| --- | --- |\n|  |  |\n|  |  |';
  const trimmed = line.text.trim();

  if (opts?.requireSlashCommand && trimmed !== '/table') return false;

  const prevLine = line.number > 1 ? view.state.doc.line(line.number - 1).text : '';
  const nextLine = line.number < view.state.doc.lines ? view.state.doc.line(line.number + 1).text : '';
  const prefix = trimmed.length === 0 && isMarkdownTableSourceLine(prevLine) ? '\n' : '';
  const suffix = trimmed.length === 0 && isMarkdownTableSourceLine(nextLine) ? '\n' : '';
  const insert =
    trimmed === '/table'
      ? { from: line.from, to: line.to, text: table }
      : trimmed.length === 0
        ? { from: line.from, to: line.to, text: `${prefix}${table}${suffix}` }
        : {
            from: line.to,
            to: line.to,
            text: `${line.to < view.state.doc.length ? '\n\n' : '\n'}${table}${isMarkdownTableSourceLine(nextLine) ? '\n' : ''}`,
          };

  view.dispatch({
    changes: { from: insert.from, to: insert.to, insert: insert.text },
    selection: EditorSelection.cursor(insert.from + insert.text.length),
    userEvent: 'input',
  });
  return true;
}

function isMarkdownTableSourceLine(text: string): boolean {
  return /^\s*\|.*\|\s*$/.test(text);
}

function findOverlappingStrong(
  text: string,
  from: number,
  to: number,
  lineFrom: number,
): { openFrom: number; openTo: number; closeFrom: number; closeTo: number } | null {
  for (const match of text.matchAll(/\*\*([^*\n]+)\*\*/g)) {
    const start = match.index;
    if (start == null) continue;
    const openFrom = lineFrom + start;
    const openTo = lineFrom + start + 2;
    const closeFrom = lineFrom + start + match[0].length - 2;
    const closeTo = lineFrom + start + match[0].length;
    if (from === to) {
      if (from >= openTo && from <= closeFrom) {
        return { openFrom, openTo, closeFrom, closeTo };
      }
    } else if (from < closeTo && to > openFrom) {
      return { openFrom, openTo, closeFrom, closeTo };
    }
  }
  return null;
}

function findMarkdownStrongTarget(
  doc: EditorState['doc'],
  pos: number,
): { from: number; to: number } | null {
  const line = doc.lineAt(pos);
  let from = pos;
  let to = pos;
  const text = line.text;
  let local = pos - line.from;

  if (local > 0 && (local === text.length || isMarkdownStrongBoundary(text[local]))) {
    local -= 1;
  }
  if (local < 0 || local >= text.length || isMarkdownStrongBoundary(text[local])) {
    return null;
  }

  from = line.from + local;
  to = line.from + local + 1;
  while (from > line.from && !isMarkdownStrongBoundary(doc.sliceString(from - 1, from))) {
    from--;
  }
  while (to < line.to && !isMarkdownStrongBoundary(doc.sliceString(to, to + 1))) {
    to++;
  }
  return from < to ? { from, to } : null;
}

function isMarkdownStrongBoundary(char: string | undefined): boolean {
  return !char || /[\s\p{P}\p{S}]/u.test(char);
}

const markdownFormattingKeymap = Prec.high(keymap.of([
  {
    key: 'Mod-z',
    run: (view) => runHistoryCommandPreservingScroll(view, undo),
  },
  {
    key: 'Mod-Shift-z',
    run: (view) => runHistoryCommandPreservingScroll(view, redo),
  },
  {
    key: 'Mod-y',
    run: (view) => runHistoryCommandPreservingScroll(view, redo),
  },
  {
    key: 'Enter',
    run: insertMarkdownTableShortcut,
  },
  {
    key: 'Mod-b',
    run: toggleMarkdownStrong,
  },
]));

type PlaintextEditorInitialConfig = {
  doc: string;
  initialScrollTop: number | undefined;
  initialScrollLine: number | null | undefined;
  initialScrollOffset: number | null | undefined;
  language: string | undefined;
  isMarkdown: boolean;
  useCodeChrome: boolean;
  skipHighlight: boolean;
  skipWrap: boolean;
};

interface ViewportTopAnchor {
  line: number | null;
  offset: number | null;
}

function getViewportTopAnchor(view: EditorView): ViewportTopAnchor {
  try {
    const top = view.scrollDOM.scrollTop;
    const block = view.lineBlockAtHeight(top);
    return {
      line: view.state.doc.lineAt(block.from).number,
      offset: Math.max(0, top - block.top),
    };
  } catch {
    return { line: null, offset: null };
  }
}

function getViewportTopLine(view: EditorView): number | null {
  return getViewportTopAnchor(view).line;
}

function scrollViewToLine(view: EditorView, line: number): void {
  const doc = view.state.doc;
  if (line < 1 || line > doc.lines) return;
  const pos = doc.line(line).from;
  view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'start' }) });
}

function getSelectionLineRange(view: EditorView): PlaintextEditorSelectionLineRange | null {
  if (!view.hasFocus) return null;
  const selection = view.state.selection.main;
  if (selection.empty) return null;
  const from = Math.min(selection.from, selection.to);
  const to = Math.max(selection.from, selection.to);
  const doc = view.state.doc;
  let startPos = from;
  let endPos = to;
  while (startPos < endPos && doc.sliceString(startPos, startPos + 1) === '\n') {
    startPos += 1;
  }
  while (endPos > startPos && doc.sliceString(endPos - 1, endPos) === '\n') {
    endPos -= 1;
  }
  if (startPos >= endPos) return null;
  const startLine = doc.lineAt(startPos).number;
  const endLine = doc.lineAt(endPos - 1).number;
  return { startLine, endLine: Math.max(startLine, endLine) };
}

function getSelectionText(view: EditorView): string | null {
  if (!view.hasFocus) return null;
  const selection = view.state.selection.main;
  if (selection.empty) return null;
  const from = Math.min(selection.from, selection.to);
  const to = Math.max(selection.from, selection.to);
  return view.state.doc.sliceString(from, to);
}

function adjustEditorFontSize(view: EditorView, delta: -1 | 1): boolean {
  const root = document.documentElement;
  const rootOverride = Number.parseFloat(
    root.style.getPropertyValue('--app-editor-font-size'),
  );
  const savedOverride = Number.parseFloat(
    String(window.electronAPI?.appearanceSettings?.getSync?.()?.editorFontSize ?? ''),
  );
  const computed = Number.parseFloat(getComputedStyle(view.contentDOM).fontSize);
  const current = [rootOverride, savedOverride, computed].find(Number.isFinite);
  const next = clampAppearanceCodeSize(
    (current ?? DEFAULT_APPEARANCE_SETTINGS.codeSize) + delta,
  );
  const previous = root.style.getPropertyValue('--app-editor-font-size');
  const apply = (value: string | null) => {
    for (const target of [root, document.body]) {
      if (value === null) target.style.removeProperty('--app-editor-font-size');
      else target.style.setProperty('--app-editor-font-size', value);
    }
  };
  apply(`${next}px`);
  persistEditorFontSize(next, () => apply(previous || null));
  return true;
}

function persistEditorFontSize(next: number, rollback: () => void): void {
  pendingEditorFontSizeWrite = next;
  if (editorFontSizeWriteRunning) return;
  editorFontSizeWriteRunning = true;
  queueMicrotask(() => {
    void (async () => {
      while (pendingEditorFontSizeWrite !== null) {
        const value = pendingEditorFontSizeWrite;
        pendingEditorFontSizeWrite = null;
        const persist = window.electronAPI?.appearanceSettings?.setPatch;
        if (!persist) continue;
        try {
          await persist({ editorFontSize: value });
        } catch (error: unknown) {
          if (pendingEditorFontSizeWrite === null) rollback();
          window.electronAPI?.logToMain?.(
            'error',
            'renderer/plaintext-editor',
            `editor font size persist failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      editorFontSizeWriteRunning = false;
    })();
  });
}

export const PlaintextEditor = forwardRef<PlaintextEditorHandle, PlaintextEditorProps>(
  function PlaintextEditor(
    {
      initialValue,
      onChange,
      readOnly = false,
      wordWrap,
      showLineNumbers,
      className,
      language,
      initialScrollTop,
      initialScrollLine,
      initialScrollOffset,
      imageBaseDir,
      imageRemoteOrigin = null,
      onScroll,
      changedLines,
      onSave,
    },
    ref,
  ) {
    const isDarkMode = useIsDarkMode();
    const { t, i18n: i18nInst } = useTranslation();
    const currentLocale = i18nInst.language;
    const editorChrome = getPlaintextEditorChrome(language);
    const isMarkdown = editorChrome === 'markdown';
    const isMarkdownRef = useRef(isMarkdown);
    isMarkdownRef.current = isMarkdown;
    const initialConfigRef = useRef<PlaintextEditorInitialConfig | null>(null);
    if (initialConfigRef.current === null) {
      const initialEditorChrome = getPlaintextEditorChrome(language);
      const docFlags = detectLargeDoc(initialValue);
      initialConfigRef.current = {
        doc: initialValue,
        initialScrollTop,
        initialScrollLine,
        initialScrollOffset,
        language,
        isMarkdown: initialEditorChrome === 'markdown',
        useCodeChrome: initialEditorChrome === 'code',
        skipHighlight: docFlags.largeDoc,
        skipWrap: initialEditorChrome === 'code' || docFlags.longLine,
      };
    }

    const cmContainerRef = useRef<HTMLDivElement>(null);
    const cmViewRef = useRef<EditorView | null>(null);
    const docValueRef = useRef(initialConfigRef.current.doc);
    const scrollTopRef = useRef(initialConfigRef.current.initialScrollTop ?? 0);
    const scrollLineRef = useRef<number | null>(
      initialConfigRef.current.initialScrollLine ?? null,
    );
    const scrollOffsetRef = useRef<number | null>(
      initialConfigRef.current.initialScrollOffset ?? null,
    );
    const readOnlyRef = useRef(readOnly);
    readOnlyRef.current = readOnly;

    const matchesRef = useRef<DocSearchRange[]>([]);

    const wrapCompartment = useRef(new Compartment()).current;
    const lineNumbersCompartment = useRef(new Compartment()).current;
    const editableCompartment = useRef(new Compartment()).current;
    const languageCompartment = useRef(new Compartment()).current;
    const tableLabelsCompartment = useRef(new Compartment()).current;
    const mermaidLocaleCompartment = useRef(new Compartment()).current;
    const imageBaseDirCompartment = useRef(new Compartment()).current;
    const imageRemoteOriginCompartment = useRef(new Compartment()).current;
    const languageRef = useRef(language);
    languageRef.current = language;
    const appliedLanguageRef = useRef<{
      view: EditorView;
      key: string | null;
      dark: boolean;
    } | null>(null);

    const imageBaseDirRef = useRef(imageBaseDir ?? '');
    imageBaseDirRef.current = imageBaseDir ?? '';
    const imageRemoteOriginRef = useRef<RemoteMediaOrigin | null>(imageRemoteOrigin);
    imageRemoteOriginRef.current = imageRemoteOrigin;

    const tableMenuLabels = useMemo<TableMenuLabels>(
      () => ({
        'add-row-above': t('ccAgent.workdirBrowse.fileBody.tableMenu.addRowAbove'),
        'add-row-below': t('ccAgent.workdirBrowse.fileBody.tableMenu.addRowBelow'),
        'delete-row': t('ccAgent.workdirBrowse.fileBody.tableMenu.deleteRow'),
        'add-column-left': t('ccAgent.workdirBrowse.fileBody.tableMenu.addColumnLeft'),
        'add-column-right': t('ccAgent.workdirBrowse.fileBody.tableMenu.addColumnRight'),
        'delete-column': t('ccAgent.workdirBrowse.fileBody.tableMenu.deleteColumn'),
        'delete-table': t('ccAgent.workdirBrowse.fileBody.tableMenu.deleteTable'),
      }),
      [t],
    );
    const tableMenuLabelsRef = useRef(tableMenuLabels);
    tableMenuLabelsRef.current = tableMenuLabels;

    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onScrollRef = useRef(onScroll);
    onScrollRef.current = onScroll;
    const changedLinesRef = useRef<ReadonlySet<number>>(changedLines ?? EMPTY_CHANGED_LINES);
    changedLinesRef.current = changedLines ?? EMPTY_CHANGED_LINES;
    const onSaveRef = useRef(onSave);
    onSaveRef.current = onSave;

    const search = useMemo<PlaintextEditorSearchHandle>(
      () => ({
        findAll: (query: string): number => {
          const view = cmViewRef.current;
          if (!view) return 0;
          if (!query) {
            matchesRef.current = [];
            view.dispatch({ effects: setDocSearchRangesEffect.of([]) });
            return 0;
          }
          const doc = view.state.doc;
          const cursor = new SearchCursor(doc, query, 0, doc.length, (s) => s.toLowerCase());
          const scanned: DocSearchRange[] = [];
          while (!cursor.next().done) {
            scanned.push({ from: cursor.value.from, to: cursor.value.to, active: false });
          }
          const out = filterVisibleDocSearchRanges(
            scanned,
            collectDocSearchHiddenRanges(doc, isMarkdownRef.current),
          );
          matchesRef.current = out;
          view.dispatch({ effects: setDocSearchRangesEffect.of(out) });
          return out.length;
        },
        setActive: (index: number): void => {
          const view = cmViewRef.current;
          if (!view) return;
          const matches = matchesRef.current;
          if (index < 0 || index >= matches.length) return;
          view.dispatch({
            effects: [
              EditorView.scrollIntoView(matches[index].from, { y: 'center' }),
              setDocSearchRangesEffect.of(
                matches.map((r, i) => ({ from: r.from, to: r.to, active: i === index })),
              ),
            ],
          });
        },
        indexOfLine: (line: number): number => {
          const view = cmViewRef.current;
          if (!view) return 0;
          return docSearchIndexOfLine(
            matchesRef.current,
            (from) => view.state.doc.lineAt(from).number,
            line,
          );
        },
        clear: (): void => {
          matchesRef.current = [];
          const view = cmViewRef.current;
          if (!view) return;
          view.dispatch({ effects: setDocSearchRangesEffect.of([]) });
        },
      }),
      [],
    );

    useImperativeHandle(
      ref,
      () => ({
        getValue: () => cmViewRef.current?.state.doc.toString() ?? '',
        insertMarkdownTableAt: (coords) => {
          const view = cmViewRef.current;
          if (!view || !isMarkdown || readOnly) return;
          const pos = coords
            ? view.posAtCoords({ x: coords.x, y: coords.y }, false)
            : null;
          insertMarkdownTable(view, pos ?? view.state.selection.main.from);
          view.focus();
        },
        setValue: (next: string) => {
          const view = cmViewRef.current;
          if (!view) return;
          const cur = view.state.doc.toString();
          if (cur === next) return;
          view.dispatch({ changes: { from: 0, to: cur.length, insert: next } });
        },
        search,
        getViewportTopLine: () =>
          cmViewRef.current ? getViewportTopLine(cmViewRef.current) : null,
        scrollToLine: (line: number) => {
          const view = cmViewRef.current;
          if (!view) return;
          scrollViewToLine(view, line);
        },
        getSelectionText: () => {
          const view = cmViewRef.current;
          return view ? getSelectionText(view) : null;
        },
        getSelectionLineRange: () => {
          const view = cmViewRef.current;
          return view ? getSelectionLineRange(view) : null;
        },
      }),
      [isMarkdown, readOnly, search],
    );

    useEffect(() => {
      if (!cmContainerRef.current) return;
      const initialConfig = initialConfigRef.current;
      if (!initialConfig) return;
      const initialLanguage = languageRef.current ?? initialConfig.language;
      const initialLanguageKey = resolveCodeMirrorLanguageKey(initialLanguage);
      const cachedLangExtension = initialConfig.skipHighlight
        ? null
        : getLoadedCodeMirrorLanguage(initialLanguage);
      const highlightExtensions =
        !initialConfig.skipHighlight && cachedLangExtension !== null
          ? [
              cachedLangExtension,
              syntaxHighlighting(isDarkMode ? githubDarkHighlight : githubLightHighlight),
            ]
          : [];
      // Canvas needs a resolved colour; read the token and fall back to its registered
      // role default instead of a literal so both themes keep their own value.
      const changedLineColor =
        getComputedStyle(document.documentElement).getPropertyValue('--diff-add-fg').trim() ||
        String(colorRegistry.resolveDefault('diff-add-fg', isDarkMode ? 'dark' : 'light') ?? '');
      const codeMinimap = createCodeMinimap(changedLineColor);
      // 按降级 flag + chrome 模式拼 extension 列表:
      //   - skipWrap → 不挂 lineWrapping。
      //   - skipHighlight 或没有 parser → 不挂 langExtension + syntaxHighlighting,
      //     这样 Lezer 不会被触发, init 时间从 2-5s 跌回 50-100ms。
      //   - code chrome → 始终挂 lineNumbers gutter,即使 parser 缺失。
      const extensions = [
        history(),
        Prec.highest(keymap.of([
          {
            key: 'Mod-s',
            run: () => {
              const save = onSaveRef.current;
              if (!save) return false;
              save();
              return true;
            },
          },
          {
            key: 'Mod-=',
            run: (view) => adjustEditorFontSize(view, 1),
          },
          {
            key: 'Mod-+',
            run: (view) => adjustEditorFontSize(view, 1),
          },
          {
            key: 'Mod-Shift-+',
            run: (view) => adjustEditorFontSize(view, 1),
          },
          {
            key: 'Mod--',
            run: (view) => adjustEditorFontSize(view, -1),
          },
          {
            key: 'Mod-Subtract',
            run: (view) => adjustEditorFontSize(view, -1),
          },
        ])),
        keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
        wrapCompartment.of(
          initialConfig.skipWrap || wordWrap === false ? [] : EditorView.lineWrapping,
        ),
        lineNumbersCompartment.of(
          (showLineNumbers ?? initialConfig.useCodeChrome) ? lineNumbers() : [],
        ),
        ...(initialConfig.useCodeChrome ? [codeMinimap, minimapMarkLabels] : []),
        ...(initialConfig.useCodeChrome ? [hexColorPreviewPlugin] : []),
        ...(initialConfig.useCodeChrome ? [gitChangedLinesField] : []),
        languageCompartment.of(highlightExtensions),
        ...(isDiffLanguage(initialConfig.language) ? [diffLineHighlight] : []),
        ...(initialConfig.isMarkdown
          ? [
              docSearchRangesField,
              markdownTableDecorationField,
              tableLabelsCompartment.of(tableMenuLabelsFacet.of(tableMenuLabelsRef.current)),
              markdownFormattingKeymap,
              markdownLivePreviewPlugin,
              markdownMermaidDecorationField,
              markdownImageDecorationField,
              imageBaseDirCompartment.of(imageBaseDirFacet.of(imageBaseDirRef.current)),
              imageRemoteOriginCompartment.of(
                imageRemoteOriginFacet.of(imageRemoteOriginRef.current),
              ),
              mermaidLocaleCompartment.of([
                mermaidLocaleFacet.of(currentLocale),
                imageLocaleFacet.of(currentLocale),
              ]),
              markdownMouseSelection,
            ]
          : []),
        initialConfig.isMarkdown
          ? isDarkMode
            ? markdownDarkEditorTheme
            : markdownLightEditorTheme
          : initialConfig.useCodeChrome
          ? isDarkMode
            ? githubDarkEditorTheme
            : githubLightEditorTheme
          : isDarkMode
            ? plainDarkEditorTheme
            : plainLightEditorTheme,
        searchHighlightField,
        editableCompartment.of(EditorView.editable.of(!readOnlyRef.current)),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          const next = u.state.doc.toString();
          docValueRef.current = next;
          onChangeRef.current?.(next);
        }),
      ];
      const state = EditorState.create({ doc: docValueRef.current, extensions });
      const view = new EditorView({ state, parent: cmContainerRef.current });
      cmViewRef.current = view;
      view.dispatch({
        effects: setGitChangedLinesEffect.of(changedLinesRef.current),
      });
      appliedLanguageRef.current =
        cachedLangExtension !== null
          ? { view, key: initialLanguageKey, dark: isDarkMode }
          : null;
      // 还原跨 mount 滚动位置。Markdown live-preview/table widgets 会在
      // mount 后几帧内持续改变 height map；恢复期间触发的 scroll event 是
      // 程序化中间态，不能写回 store，否则下一次切回会随机使用这些半成品
      // 位置。这里用同一个目标 anchor 连续校准几帧，最后只提交稳定后的实际
      // viewport anchor。
      const restoreTargetLine = scrollLineRef.current;
      const restoreTargetOffset = scrollOffsetRef.current;
      const restoreTargetTop = scrollTopRef.current;
      const shouldRestore = restoreTargetLine !== null || restoreTargetTop > 0;
      let suppressScrollEmit = shouldRestore;
      let restoreFrame: number | null = null;
      let restoreFramesRemaining = shouldRestore ? 8 : 0;
      let userInterruptedRestore = false;

      const readCurrentScrollAnchor = () => {
        const top = view.scrollDOM.scrollTop;
        const anchor = getViewportTopAnchor(view);
        scrollTopRef.current = top;
        scrollLineRef.current = anchor.line;
        scrollOffsetRef.current = anchor.offset;
        return { top, line: anchor.line, offset: anchor.offset };
      };

      const finishRestore = () => {
        suppressScrollEmit = false;
        const anchor = readCurrentScrollAnchor();
        onScrollRef.current?.(anchor.top, anchor.line, anchor.offset);
      };

      const cancelRestoreForUserInput = () => {
        if (!suppressScrollEmit) return;
        userInterruptedRestore = true;
        restoreFramesRemaining = 0;
        if (restoreFrame !== null) {
          window.cancelAnimationFrame(restoreFrame);
          restoreFrame = null;
        }
        finishRestore();
      };

      const restoreInitialScroll = () => {
        const setRestoredScrollTop = (top: number) => {
          view.scrollDOM.scrollTop = top;
          view.requestMeasure();
        };
        if (restoreTargetLine !== null) {
          try {
            const doc = view.state.doc;
            if (restoreTargetLine >= 1 && restoreTargetLine <= doc.lines) {
              const line = doc.line(restoreTargetLine);
              const block = view.lineBlockAt(line.from);
              setRestoredScrollTop(block.top + (restoreTargetOffset ?? 0));
              return;
            }
          } catch {
          }
          if (restoreTargetTop > 0) setRestoredScrollTop(restoreTargetTop);
          return;
        }
        if (restoreTargetTop > 0) setRestoredScrollTop(restoreTargetTop);
      };

      const scheduleRestoreFrame = () => {
        if (userInterruptedRestore) return;
        if (restoreFramesRemaining <= 0) {
          finishRestore();
          return;
        }
        restoreFrame = window.requestAnimationFrame(() => {
          restoreFrame = null;
          if (userInterruptedRestore) return;
          restoreFramesRemaining -= 1;
          restoreInitialScroll();
          scheduleRestoreFrame();
        });
      };

      if (shouldRestore) {
        restoreInitialScroll();
        scheduleRestoreFrame();
      }

      const handleScroll = () => {
        const anchor = readCurrentScrollAnchor();
        if (suppressScrollEmit) return;
        onScrollRef.current?.(anchor.top, anchor.line, anchor.offset);
      };
      view.scrollDOM.addEventListener('scroll', handleScroll, { passive: true });
      view.scrollDOM.addEventListener('wheel', cancelRestoreForUserInput, { passive: true });
      view.scrollDOM.addEventListener('touchmove', cancelRestoreForUserInput, { passive: true });
      view.scrollDOM.addEventListener('pointerdown', cancelRestoreForUserInput, { passive: true });
      view.scrollDOM.addEventListener('keydown', cancelRestoreForUserInput);
      return () => {
        if (restoreFrame !== null) window.cancelAnimationFrame(restoreFrame);
        view.scrollDOM.removeEventListener('scroll', handleScroll);
        view.scrollDOM.removeEventListener('wheel', cancelRestoreForUserInput);
        view.scrollDOM.removeEventListener('touchmove', cancelRestoreForUserInput);
        view.scrollDOM.removeEventListener('pointerdown', cancelRestoreForUserInput);
        view.scrollDOM.removeEventListener('keydown', cancelRestoreForUserInput);
        view.destroy();
        cmViewRef.current = null;
        appliedLanguageRef.current = null;
      };
    }, [isDarkMode, editableCompartment, tableLabelsCompartment, languageCompartment]);

    useEffect(() => {
      const view = cmViewRef.current;
      const initialConfig = initialConfigRef.current;
      if (!view || !initialConfig || initialConfig.skipHighlight) return;
      const languageKey = resolveCodeMirrorLanguageKey(language);
      const applied = appliedLanguageRef.current;
      if (applied && applied.view === view && applied.key === languageKey && applied.dark === isDarkMode) {
        return;
      }
      if (!hasCodeMirrorLanguage(language)) {
        view.dispatch({ effects: languageCompartment.reconfigure([]) });
        appliedLanguageRef.current = { view, key: null, dark: isDarkMode };
        return;
      }
      const highlight = syntaxHighlighting(
        isDarkMode ? githubDarkHighlight : githubLightHighlight,
      );
      const cached = getLoadedCodeMirrorLanguage(language);
      if (cached !== null) {
        view.dispatch({ effects: languageCompartment.reconfigure([cached, highlight]) });
        appliedLanguageRef.current = { view, key: languageKey, dark: isDarkMode };
        return;
      }
      let cancelled = false;
      view.dispatch({ effects: languageCompartment.reconfigure([]) });
      appliedLanguageRef.current = null;
      void loadCodeMirrorLanguage(language)
        .then((loaded) => {
          if (cancelled || cmViewRef.current !== view) return;
          view.dispatch({
            effects: languageCompartment.reconfigure(loaded ? [loaded, highlight] : []),
          });
          appliedLanguageRef.current = {
            view,
            key: loaded ? languageKey : null,
            dark: isDarkMode,
          };
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, [language, isDarkMode, languageCompartment]);

    useEffect(() => {
      const view = cmViewRef.current;
      if (!view) return;
      view.dispatch({
        effects: setGitChangedLinesEffect.of(changedLines ?? EMPTY_CHANGED_LINES),
      });
    }, [changedLines]);

    // locale / t 变化时只换 Markdown table 菜单文案,不重建整棵 EditorView。
    useEffect(() => {
      const view = cmViewRef.current;
      if (!view || !isMarkdown) return;
      view.dispatch({
        effects: tableLabelsCompartment.reconfigure(tableMenuLabelsFacet.of(tableMenuLabels)),
      });
    }, [isMarkdown, tableMenuLabels, tableLabelsCompartment]);

    useEffect(() => {
      const view = cmViewRef.current;
      if (!view || !isMarkdown) return;
      view.dispatch({
        effects: mermaidLocaleCompartment.reconfigure([
          mermaidLocaleFacet.of(currentLocale),
          imageLocaleFacet.of(currentLocale),
        ]),
      });
    }, [isMarkdown, currentLocale, mermaidLocaleCompartment]);

    useEffect(() => {
      const view = cmViewRef.current;
      if (!view || !isMarkdown) return;
      view.dispatch({
        effects: imageBaseDirCompartment.reconfigure(
          imageBaseDirFacet.of(imageBaseDir ?? ''),
        ),
      });
    }, [isMarkdown, imageBaseDir, imageBaseDirCompartment]);

    const imageRemoteOriginKey = imageRemoteOrigin
      ? imageRemoteOrigin.kind === 'device'
        ? `device:${imageRemoteOrigin.deviceId}`
        : `ssh:${imageRemoteOrigin.remoteHostId}:${imageRemoteOrigin.workdir}`
      : '';
    useEffect(() => {
      const view = cmViewRef.current;
      if (!view || !isMarkdown) return;
      view.dispatch({
        effects: imageRemoteOriginCompartment.reconfigure(
          imageRemoteOriginFacet.of(imageRemoteOriginRef.current),
        ),
      });
    }, [isMarkdown, imageRemoteOriginKey, imageRemoteOriginCompartment]);

    useEffect(() => {
      const view = cmViewRef.current;
      if (!view) return;
      view.dispatch({
        effects: editableCompartment.reconfigure(EditorView.editable.of(!readOnly)),
      });
    }, [readOnly, editableCompartment]);

    useEffect(() => {
      cmViewRef.current?.dispatch({
        effects: [
          wrapCompartment.reconfigure(
            wordWrap === false || initialConfigRef.current?.skipWrap ? [] : EditorView.lineWrapping,
          ),
          lineNumbersCompartment.reconfigure(
            (showLineNumbers ?? initialConfigRef.current?.useCodeChrome) ? lineNumbers() : [],
          ),
        ],
      });
    }, [wordWrap, showLineNumbers, wrapCompartment, lineNumbersCompartment]);

    return (
      <div
        ref={cmContainerRef}
        className={cn('select-text flex min-h-0 flex-1 flex-col overflow-auto', className)}
      />
    );
  },
);
