import { useTranslation } from 'react-i18next';

import { SearchInput } from '@/components/ui/search-input';
import gitChangesIcon from '@/assets/giticon.svg';
import { cn } from '@/lib/utils';

export interface FileFilterInputProps {
  placeholder?: string;
  value: string;
  onChange: (next: string) => void;
  changedOnly?: boolean;
  onToggleChangedOnly?: () => void;
}

export function FileFilterInput({
  value,
  onChange,
  placeholder,
  changedOnly = false,
  onToggleChangedOnly,
}: FileFilterInputProps) {
  const { t } = useTranslation();
  const label = placeholder ?? t('rightSidebar.fileBrowser.filterPlaceholder');
  return (
    <div className="shrink-0 px-3 pt-2">
        <SearchInput
          value={value}
          onChange={onChange}
          placeholder={label}
          aria-label={label}
          trailing={
            onToggleChangedOnly && (
              <button
                type="button"
                aria-label={t('rightSidebar.fileBrowser.changedOnly')}
                aria-pressed={changedOnly}
                title={t('rightSidebar.fileBrowser.changedOnly')}
                onClick={onToggleChangedOnly}
                className={cn(
                  'flex size-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-default)]',
                  'text-sidebar-action-icon transition-colors hover:bg-sidebar-item-active hover:text-sidebar-item-active-foreground',
                  'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
                  changedOnly && 'bg-sidebar-item-active text-sidebar-item-active-foreground',
                )}
              >
                <span
                  aria-hidden
                  className="size-[13px] bg-current"
                  style={{
                    maskImage: `url("${gitChangesIcon}")`,
                    maskPosition: 'center',
                    maskRepeat: 'no-repeat',
                    maskSize: 'contain',
                  }}
                />
              </button>
            )
          }
        />
    </div>
  );
}
