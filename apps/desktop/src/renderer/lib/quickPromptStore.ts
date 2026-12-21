export interface QuickPrompt {
  id: string;
  title: string;
  content: string;
  tag: string;
  pinned: boolean;
  updatedAt: number;
}

const STORAGE_KEY = 'cindy.quick-prompts.v1';

function readPrompts(): QuickPrompt[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is QuickPrompt =>
      item && typeof item.id === 'string' && typeof item.title === 'string' &&
      typeof item.content === 'string' && typeof item.tag === 'string' &&
      typeof item.pinned === 'boolean' && typeof item.updatedAt === 'number',
    );
  } catch {
    return [];
  }
}

let prompts = readPrompts();
const listeners = new Set<() => void>();

function notify(): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prompts)); } catch { void 0; }
  listeners.forEach((listener) => listener());
}

export function getQuickPrompts(): QuickPrompt[] {
  return prompts;
}

export function subscribeQuickPrompts(listener: () => void): () => void {
  listeners.add(listener);
  const storageHandler = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    prompts = readPrompts();
    listener();
  };
  window.addEventListener('storage', storageHandler);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', storageHandler);
  };
}

export function saveQuickPrompt(input: Omit<QuickPrompt, 'id' | 'updatedAt' | 'title'> & { id?: string; title?: string }): QuickPrompt {
  const next: QuickPrompt = {
    id: input.id ?? crypto.randomUUID(),
    title: input.title?.trim() || input.content.trim().slice(0, 30) || '未命名提示词',
    content: input.content,
    tag: input.tag.trim(),
    pinned: input.pinned,
    updatedAt: Date.now(),
  };
  prompts = [next, ...prompts.filter((item) => item.id !== next.id)];
  notify();
  return next;
}

export function deleteQuickPrompt(id: string): void {
  prompts = prompts.filter((item) => item.id !== id);
  notify();
}

export function toggleQuickPromptPinned(id: string): void {
  prompts = prompts.map((item) => item.id === id ? { ...item, pinned: !item.pinned, updatedAt: Date.now() } : item);
  notify();
}
