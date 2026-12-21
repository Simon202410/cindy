import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { Pencil, Pin, Plus, Sparkles, Trash2, X } from 'lucide-react';
import type { Editor, JSONContent } from '@tiptap/core';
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

export function QuickPromptButton({ editor, disabled = false, toDocument }: QuickPromptButtonProps) {
  const prompts = useSyncExternalStore(subscribeQuickPrompts, getQuickPrompts, getQuickPrompts);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<QuickPrompt | null | undefined>(undefined);
  const [draft, setDraft] = useState({ title: '', content: '', tag: '' });

  const ordered = useMemo(
    () => [...prompts].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
    [prompts],
  );
  const beginEdit = useCallback((prompt?: QuickPrompt) => {
    setEditing(prompt ?? null);
    setDraft(prompt ? { title: prompt.title, content: prompt.content, tag: prompt.tag } : { title: '', content: '', tag: '' });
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
    setDraft({ title: '', content: '', tag: '' });
  }, [draft, editing]);

  return (
    <div className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-label="提示词"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'inline-flex h-[30px] shrink-0 items-center gap-1 rounded-full border px-2 text-12',
          'border-[var(--border-default)] bg-[var(--composer-pill-bg)] text-[var(--composer-pill-icon)]',
          'hover:bg-[var(--model-trigger-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
          'disabled:cursor-not-allowed disabled:opacity-40',
        )}
      >
        <Sparkles size={14} aria-hidden />
        <span>提示词</span>
      </button>
      {open && (
        <div className="absolute bottom-full left-0 z-page-overlay mb-2 w-[min(360px,calc(100vw-24px))] overflow-hidden rounded-xl border shadow-[var(--shadow-menu)]" style={{ backgroundColor: 'var(--surface-elevated)', borderColor: 'var(--border-default)' }}>
          {editing !== undefined ? (
            <div className="flex flex-col gap-2 p-3">
              <div className="flex items-center justify-between text-13 font-medium" style={{ color: 'var(--text-primary)' }}>
                <span>{editing ? '编辑提示词' : '添加提示词'}</span>
                <button type="button" onClick={() => setEditing(undefined)} aria-label="关闭"><X size={15} /></button>
              </div>
              <input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder="名称" className="rounded-md border bg-transparent px-2 py-1.5 text-12 outline-none" style={{ borderColor: 'var(--border-default)', color: 'var(--text-primary)' }} />
              <input value={draft.tag} onChange={(event) => setDraft({ ...draft, tag: event.target.value })} placeholder="标签（可选）" className="rounded-md border bg-transparent px-2 py-1.5 text-12 outline-none" style={{ borderColor: 'var(--border-default)', color: 'var(--text-primary)' }} />
              <textarea autoFocus value={draft.content} onChange={(event) => setDraft({ ...draft, content: event.target.value })} placeholder="输入提示词内容" rows={5} className="resize-y rounded-md border bg-transparent px-2 py-1.5 text-12 outline-none" style={{ borderColor: 'var(--border-default)', color: 'var(--text-primary)' }} />
              <button type="button" disabled={!draft.content.trim()} onClick={save} className="rounded-md px-3 py-1.5 text-12 font-medium disabled:opacity-40" style={{ backgroundColor: 'var(--button-primary-bg)', color: 'var(--button-primary-text)' }}>保存</button>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between border-b px-3 py-2" style={{ borderColor: 'var(--border-default)' }}>
                <span className="text-13 font-medium" style={{ color: 'var(--text-primary)' }}>我的提示词</span>
                <button type="button" onClick={() => beginEdit()} className="inline-flex items-center gap-1 text-12" style={{ color: 'var(--text-secondary)' }}><Plus size={14} />添加</button>
              </div>
              <div className="max-h-72 overflow-y-auto p-1.5">
                {ordered.length === 0 && <p className="px-2 py-5 text-center text-12" style={{ color: 'var(--text-tertiary)' }}>还没有提示词，点击右上角添加</p>}
                {ordered.map((prompt) => (
                  <div key={prompt.id} className="group flex items-start gap-1 rounded-lg px-2 py-1.5 hover:bg-[var(--surface-hover)]">
                    <button type="button" onClick={() => insert(prompt)} className="min-w-0 flex-1 text-left">
                      <span className="flex items-center gap-1 text-12 font-medium" style={{ color: 'var(--text-primary)' }}>{prompt.pinned && <Pin size={11} fill="currentColor" aria-label="已置顶" />}{prompt.title}{prompt.tag && <span className="rounded px-1 text-10" style={{ backgroundColor: 'var(--surface-chip)', color: 'var(--text-tertiary)' }}>{prompt.tag}</span>}</span>
                      <span className="mt-0.5 block truncate text-11" style={{ color: 'var(--text-tertiary)' }}>{prompt.content}</span>
                    </button>
                    <span className="hidden shrink-0 items-center gap-0.5 group-hover:inline-flex">
                      <button type="button" onClick={() => toggleQuickPromptPinned(prompt.id)} aria-label={prompt.pinned ? '取消置顶' : '置顶'} className="rounded p-1" style={{ color: 'var(--text-tertiary)' }}><Pin size={13} /></button>
                      <button type="button" onClick={() => beginEdit(prompt)} aria-label="编辑"><Pencil size={13} /></button>
                      <button type="button" onClick={() => deleteQuickPrompt(prompt.id)} aria-label="删除"><Trash2 size={13} /></button>
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
