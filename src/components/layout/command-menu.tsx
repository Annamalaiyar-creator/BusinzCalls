'use client';

import { useEffect, useState, type KeyboardEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Search } from 'lucide-react';

import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { ALL_NAV_ITEMS } from './nav-items';

/** "Go to…" launcher: header button plus ⌘K / Ctrl+K. */
export function CommandMenu() {
  const t = useTranslations('Header');
  const tNav = useTranslations('Sidebar');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);

  const needle = query.trim().toLocaleLowerCase();
  const items = ALL_NAV_ITEMS.map((item) => ({
    ...item,
    label: tNav(item.labelKey),
  })).filter((item) => item.label.toLocaleLowerCase().includes(needle));

  const changeOpen = (next: boolean) => {
    setOpen(next);
    setQuery('');
    setSelected(0);
  };

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === 'k'
      ) {
        e.preventDefault();
        setOpen((value) => !value);
        setQuery('');
        setSelected(0);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const go = (href: string) => {
    changeOpen(false);
    router.push(href);
  };

  const onInputKey = (e: KeyboardEvent) => {
    // Enter / arrows belong to the IME while composing (e.g. Korean).
    if (e.nativeEvent.isComposing || items.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const next = (selected + step + items.length) % items.length;
      setSelected(next);
      document
        .getElementById(`command-${next}`)
        ?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      go(items[selected].href);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => changeOpen(true)}
        aria-label={t('search')}
        className="text-muted-foreground hover:text-foreground md:border-border md:bg-card flex h-9 items-center gap-2 rounded-lg px-2.5 text-sm transition-colors md:w-56 md:border md:shadow-xs"
      >
        <Search className="size-4" />
        <span className="hidden flex-1 text-left md:inline">{t('search')}</span>
        <kbd className="bg-muted hidden rounded px-1.5 py-0.5 font-sans text-[11px] md:inline">
          ⌘K
        </kbd>
      </button>

      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent
          showCloseButton={false}
          className="top-[20%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg"
        >
          <DialogTitle className="sr-only">{t('search')}</DialogTitle>
          <div className="flex items-center gap-3 border-b px-4">
            <Search className="text-muted-foreground size-4 shrink-0" />
            <input
              autoFocus
              role="combobox"
              aria-expanded
              aria-controls="command-list"
              aria-activedescendant={
                items.length > 0 ? `command-${selected}` : undefined
              }
              aria-label={t('search')}
              placeholder={t('searchPlaceholder')}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelected(0);
              }}
              onKeyDown={onInputKey}
              className="placeholder:text-muted-foreground/50 h-12 flex-1 bg-transparent text-base outline-none sm:text-sm"
            />
          </div>
          <ul
            id="command-list"
            role="listbox"
            aria-label={t('search')}
            className="max-h-80 overflow-y-auto p-2"
          >
            {items.map((item, index) => (
              <li
                key={item.href}
                id={`command-${index}`}
                role="option"
                aria-selected={index === selected}
                onMouseMove={() => setSelected(index)}
                onClick={() => go(item.href)}
                className={cn(
                  'flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 text-sm',
                  index === selected && 'bg-primary-soft text-primary'
                )}
              >
                <item.icon className="size-4" />
                {item.label}
              </li>
            ))}
          </ul>
          {items.length === 0 && (
            <p className="text-muted-foreground px-4 pt-2 pb-8 text-center text-sm">
              {t('searchEmpty')}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
