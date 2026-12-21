import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { Bookmark, Check, Hash, Pencil, Pin, Plus, Trash2, X } from 'lucide-react';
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
  toDocument: (text: string) => JSONContent;
}

const emptyDraft = { content: '', tag: '' };

export function QuickPromptButton({ editor, disabled = false, toDocument }: QuickPromptButtonProps) {
  const prompts = useSyncExternalStore(subscribeQuickPrompts, getQuickPrompts, getQuickPrompts);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<QuickPrompt | null | undefined>(undefined);
  const [draft, setDraft] = useState(emptyDraft);
  const [tagOpen, setTagOpen] = useState(false);

  const ordered = useMemo(
    () => [...prompts].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
    [prompts],
  );
  const beginEdit = useCallback((prompt?: QuickPrompt) => {
    setEditing(prompt ?? null);
    setDraft(prompt ? { content: prompt.content, tag: prompt.tag } : emptyDraft);
    setTagOpen(false);
  }, []);
  const insert = useCallback((prompt: QuickPrompt) => {
    if (!editor || editor.isDestroyed || !editor.isEditable) return;
    editor.commands.setContent(toDocument(prompt.content));
    editor.commands.focus('end');
    setOpen(false);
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

  const trigger = (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => setOpen((value) => !value)}
      aria-label="提示词"
      aria-expanded={open && !disabled}
      className={cn(
        'flex h-[30px] shrink-0 items-center gap-1 rounded-full border border-transparent px-2.5',
        'bg-transparent text-[var(--composer-pill-icon)] transition-colors',
        'hover:border-[var(--border-default)] hover:bg-[var(--composer-pill-bg)]',
        open && 'border-[var(--border-default)] bg-[var(--composer-pill-bg)]',
        'disabled:cursor-not-allowed disabled:opacity-50',
      )}
    >
      <Bookmark size={14} className="shrink-0" />
      <span className="text-13 font-normal">提示词</span>
    </button>
  );

  const panel = editing !== undefined ? (
    <div className="flex min-h-[420px] flex-col gap-2 p-1">
      <div className="flex items-center justify-between px-1 text-14 font-medium" style={{ color: 'var(--cmd-palette-item-text)' }}>
        <span>{editing ? '编辑提示词' : '添加提示词'}</span>
        <button type="button" onClick={() => setEditing(undefined)} aria-label="关闭" className="rounded p-1 opacity-70 hover:opacity-100"><X size={15} /></button>
      </div>
      <div className="flex min-h-[300px] flex-1 flex-col overflow-hidden rounded-lg border" style={{ borderColor: 'var(--border-default)' }}>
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
            {existingTags.map((tag) => (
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
      <Button variant="cta" size="sm" compact disabled={!draft.content.trim()} onClick={save}>保存提示词</Button>
    </div>
  ) : (
    <div {...menuPanelAttrs} className="relative flex flex-col gap-0.5">
      <MenuHighlightLayer />
      <div className="flex items-center justify-between px-3 pb-1.5 pt-1 text-13" style={{ color: 'var(--text-secondary)' }}>
        <span>我的提示词</span>
        <button type="button" onClick={() => beginEdit()} className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-12 hover:bg-[var(--surface-hover)]" style={{ color: 'var(--text-primary)' }}>
          <Plus size={14} />添加
        </button>
      </div>
      {ordered.length === 0 && (
        <div className="px-3 py-6 text-center text-13" style={{ color: 'var(--text-secondary)' }}>
          还没有提示词，先添加一个常用提示词吧
        </div>
      )}
      {ordered.map((prompt) => (
        <div
          key={prompt.id}
          {...menuRowAttrs()}
          className={cn(COMPOSER_MENU_ROW, 'group flex w-full items-center gap-3 px-3 py-2')}
        >
          <button type="button" onClick={() => insert(prompt)} className="flex min-w-0 flex-1 items-start gap-3 text-left">
            <Bookmark size={17} className="mt-0.5 shrink-0" fill={prompt.pinned ? 'currentColor' : 'none'} />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-14">
                <span className="min-w-0 truncate">{prompt.title}</span>
                {prompt.tag && <span className="shrink-0 rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 text-[var(--text-secondary)]">{prompt.tag}</span>}
              </span>
              <span className="mt-1 block line-clamp-2 whitespace-pre-wrap text-12 font-normal leading-relaxed text-[var(--text-secondary)]">{prompt.content}</span>
            </span>
          </button>
          <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
            <button type="button" onClick={() => toggleQuickPromptPinned(prompt.id)} aria-label={prompt.pinned ? '取消置顶' : '置顶'} className="rounded-md p-1 hover:bg-[var(--surface-hover)]"><Pin size={13} fill={prompt.pinned ? 'currentColor' : 'none'} /></button>
            <button type="button" onClick={() => beginEdit(prompt)} aria-label="编辑" className="rounded-md p-1 hover:bg-[var(--surface-hover)]"><Pencil size={13} /></button>
            <button type="button" onClick={() => deleteQuickPrompt(prompt.id)} aria-label="删除" className="rounded-md p-1 hover:bg-[var(--surface-hover)]"><Trash2 size={13} /></button>
          </span>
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
