import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Bookmark, Check, Ellipsis, Hash, Info, Pin, Plus, Trash2, X } from 'lucide-react';
import type { Editor, JSONContent } from '@tiptap/core';

import { Button } from '@/components/ui/button';
import { MorphPopover } from '@/components/ui/morph-popover';
import { COMPOSER_MENU_ROW, MenuHighlightLayer, menuPanelAttrs, menuRowAttrs } from '@/components/ui/menu-row';
import { cn } from '@/lib/utils';
import {
  deleteQuickPrompt,
  getQuickPrompts,
  saveQuickPrompt,
  subscribeQuickPrompts,
  toggleQuickPromptPinned,
  type QuickPrompt,
} from '@/lib/quickPromptStore';

interface QuickPromptButtonProps {
  editor: Editor | null;
  disabled?: boolean;
  dense?: boolean;
  visualVariant?: 'default' | 'create-agent';
  toDocument: (text: string) => JSONContent;
}

const emptyDraft = { content: '', tag: '' };

export function QuickPromptButton({ editor, disabled = false, dense = false, visualVariant = 'default', toDocument }: QuickPromptButtonProps) {
  const prompts = useSyncExternalStore(subscribeQuickPrompts, getQuickPrompts, getQuickPrompts);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<QuickPrompt | null | undefined>(undefined);
  const [draft, setDraft] = useState(emptyDraft);
  const [tagOpen, setTagOpen] = useState(false);
  const [moreOpenId, setMoreOpenId] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState('全部');

  const ordered = useMemo(
    () => [...prompts].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
    [prompts],
  );
  const tagOptions = useMemo(
    () => Array.from(new Set(prompts.map((prompt) => prompt.tag.trim()).filter(Boolean))),
    [prompts],
  );
  const activeTag = selectedTag === '全部' || tagOptions.includes(selectedTag) ? selectedTag : '全部';
  const visiblePrompts = useMemo(
    () => activeTag === '全部' ? ordered : ordered.filter((prompt) => prompt.tag.trim() === activeTag),
    [activeTag, ordered],
  );
  const beginEdit = useCallback((prompt?: QuickPrompt) => {
    setEditing(prompt ?? null);
    setDraft(prompt ? { content: prompt.content, tag: prompt.tag } : emptyDraft);
    setTagOpen(false);
    setMoreOpenId(null);
  }, []);
  const insert = useCallback((prompt: QuickPrompt) => {
    if (!editor || editor.isDestroyed || !editor.isEditable) return;
    editor.commands.setContent(toDocument(prompt.content));
    editor.commands.focus('end');
    setOpen(false);
    setMoreOpenId(null);
  }, [editor, toDocument]);
  const save = useCallback(() => {
    if (!draft.content.trim()) return;
    saveQuickPrompt({ ...draft, id: editing?.id, pinned: editing?.pinned ?? false });
    setEditing(undefined);
    setDraft(emptyDraft);
    setTagOpen(false);
  }, [draft, editing]);

  const existingTags = useMemo(
    () => Array.from(new Set(prompts.map((prompt) => prompt.tag.trim()).filter(Boolean))),
    [prompts],
  );
  const visibleTags = useMemo(() => {
    const currentTag = draft.tag.trim();
    if (tagOpen || !currentTag || existingTags.includes(currentTag)) return existingTags;
    return [...existingTags, currentTag];
  }, [draft.tag, existingTags, tagOpen]);

  const trigger = (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => setOpen((value) => !value)}
      aria-label="提示词"
      aria-expanded={open && !disabled}
      className={cn(
        'flex min-w-0 items-center gap-1 overflow-hidden rounded-full border border-transparent',
        'h-[30px] min-w-[72px] max-w-full shrink px-2.5',
        'bg-transparent text-[var(--text-primary)] transition-[color,background-color,border-color,box-shadow] motion-reduce:transition-none',
        'hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg)]',
        open && 'border-[var(--border-default)] bg-[var(--composer-pill-bg)]',
        'disabled:pointer-events-none disabled:opacity-50',
      )}
    >
      <Bookmark size={visualVariant === 'create-agent' ? 11 : dense ? 13 : 14} className="shrink-0 text-current" />
      <span className={cn('min-w-0 truncate font-normal text-current', visualVariant === 'create-agent' || dense ? 'text-12' : 'text-13')}>提示词</span>
    </button>
  );

  const panel = editing !== undefined ? (
    <div className="flex min-h-[220px] flex-col gap-2 p-1">
      <div className="flex items-center justify-between px-1 text-14 font-medium" style={{ color: 'var(--cmd-palette-item-text)' }}>
        <span className="flex min-w-0 items-center gap-1">
          {editing && <button type="button" onClick={() => setEditing(undefined)} aria-label="返回提示词列表" className="rounded p-1 opacity-70 hover:opacity-100"><ArrowLeft size={15} /></button>}
          <span>{editing ? '提示词详情' : '添加提示词'}</span>
        </span>
        <div className="flex items-center gap-1">
          <Button variant="cta" size="xs" compact disabled={!draft.content.trim()} onClick={save}>保存</Button>
          <button type="button" onClick={() => setEditing(undefined)} aria-label="关闭" className="rounded p-1 opacity-70 hover:opacity-100"><X size={15} /></button>
        </div>
      </div>
      <div className="flex h-[150px] shrink-0 flex-col overflow-hidden rounded-lg border" style={{ borderColor: 'var(--border-default)' }}>
        <textarea
          autoFocus
          value={draft.content}
          onChange={(event) => setDraft({ ...draft, content: event.target.value })}
          placeholder="输入要重复使用的提示词"
          className="min-h-0 flex-1 resize-none bg-transparent px-3 py-2.5 text-13 leading-relaxed outline-none"
          style={{ color: 'var(--text-primary)' }}
        />
        <div className="flex min-h-[38px] shrink-0 items-center gap-2 border-t px-2" style={{ borderColor: 'var(--border-default)' }}>
          {tagOpen ? (
            <div className="inline-flex h-7 min-w-0 items-center gap-1 rounded-full border px-2" style={{ borderColor: 'var(--border-default)' }}>
              <Hash size={13} className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
              <input
                autoFocus
                value={draft.tag}
                onChange={(event) => setDraft({ ...draft, tag: event.target.value.replace(/^#/, '') })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    setTagOpen(false);
                  }
                }}
                placeholder="输入标签"
                className="min-w-0 w-24 bg-transparent text-12 outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
              <button type="button" onClick={() => setTagOpen(false)} aria-label="完成标签" className="rounded-full p-0.5 hover:bg-[var(--surface-hover)]"><Check size={13} /></button>
            </div>
          ) : (
            <button type="button" onClick={() => setTagOpen(true)} aria-label="添加标签" className="inline-flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"><Hash size={15} /></button>
          )}
          <div className="flex min-w-0 flex-1 items-center justify-start gap-1.5 overflow-x-auto">
            {visibleTags.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => {
                  setDraft({ ...draft, tag });
                  setTagOpen(false);
                }}
                className={cn(
                  'shrink-0 rounded-full border px-2.5 py-1 text-12 transition-colors',
                  draft.tag === tag
                    ? 'border-[var(--focus-ring)] bg-[var(--composer-pill-bg)] text-[var(--text-primary)]'
                    : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                )}
              >
                #{tag}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  ) : (
    <div {...menuPanelAttrs} className="relative flex flex-col gap-2">
      <MenuHighlightLayer />
      <div className="flex items-center justify-between px-3 pb-1.5 pt-1 text-13" style={{ color: 'var(--text-secondary)' }}>
        <span className="text-16 font-medium">管理提示词</span>
        <button type="button" onClick={() => beginEdit()} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-13 text-[var(--accent-cta-bg-pure)] hover:bg-[var(--surface-hover)]">
          <Plus size={14} />添加提示词
        </button>
      </div>
      <div className="flex min-w-0 gap-1.5 overflow-x-auto px-3 pb-1">
        {['全部', ...tagOptions].map((tag) => (
          <button
            key={tag}
            type="button"
            onClick={() => setSelectedTag(tag)}
            className={cn(
              'shrink-0 rounded-md px-2.5 py-1 text-12 transition-colors',
              activeTag === tag
                ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
            )}
          >
            {tag}
          </button>
        ))}
      </div>
      {visiblePrompts.length === 0 && (
        <div className="px-3 py-6 text-center text-13" style={{ color: 'var(--text-secondary)' }}>
          {activeTag === '全部' ? '还没有提示词，先添加一个常用提示词吧' : '这个标签下还没有提示词'}
        </div>
      )}
      {visiblePrompts.map((prompt) => (
        <div
          key={prompt.id}
          {...menuRowAttrs()}
          className={cn(COMPOSER_MENU_ROW, 'group relative flex w-full items-center rounded-xl border px-3 py-3', 'border-[var(--border-default)] bg-[var(--surface-elevated)] hover:bg-[var(--surface-hover-soft)]')}
        >
          <button type="button" onClick={() => insert(prompt)} className="min-w-0 flex-1 pr-8 text-left">
            <span className="line-clamp-2 whitespace-pre-wrap text-12 font-normal leading-relaxed text-[var(--cmd-palette-item-text)]">{prompt.content}</span>
            {prompt.tag && <span className="mt-2 inline-flex rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 text-[var(--text-secondary)]">#{prompt.tag}</span>}
          </button>
          <div className="absolute right-2 top-2">
            <button type="button" onClick={(event) => { event.stopPropagation(); setMoreOpenId((id) => id === prompt.id ? null : prompt.id); }} aria-label="更多操作" className="rounded-md p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"><Ellipsis size={16} /></button>
            {moreOpenId === prompt.id && (
              <div className="absolute right-0 top-9 z-10 min-w-[130px] rounded-lg border p-1 shadow-[var(--shadow-menu)]" style={{ backgroundColor: 'var(--menu-panel-surface)', borderColor: 'var(--border-default)' }}>
                <button type="button" onClick={() => { toggleQuickPromptPinned(prompt.id); setMoreOpenId(null); }} className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"><Pin size={14} />{prompt.pinned ? '取消置顶' : '置顶'}</button>
                <button type="button" onClick={() => { deleteQuickPrompt(prompt.id); setMoreOpenId(null); }} className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"><Trash2 size={14} />删除</button>
                <button type="button" onClick={() => { setMoreOpenId(null); beginEdit(prompt); }} className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-13 text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"><Info size={14} />详情</button>
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <MorphPopover
      open={open && !disabled}
      onOpenChange={(next) => setOpen(disabled ? false : next)}
      panelWidth={360}
      maxContentHeight={560}
      panelClassName="p-2"
      panelAriaLabel="提示词列表"
      startBg="var(--composer-pill-bg)"
      startBorderColor="var(--border-default)"
      trigger={trigger}
    >
      {panel}
    </MorphPopover>
  );
}
