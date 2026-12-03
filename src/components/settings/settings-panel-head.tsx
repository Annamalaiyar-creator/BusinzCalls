'use client';

import { useContext, type ReactNode } from 'react';

import { cn } from '@/lib/utils';
import { SettingsSectionContext } from './settings-section-context';
import { SECTION_META } from './settings-sections';

/**
 * Section header shown at the top of every settings panel — a title,
 * a one-line description, and an optional right-aligned action (e.g.
 * "New template", "Invite member"). Mirrors the mockup's `.panel-head`.
 */
export function SettingsPanelHead({
  title,
  description,
  action,
  className,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const section = useContext(SettingsSectionContext);
  const Icon = section ? SECTION_META[section].icon : null;

  return (
    <div
      className={cn(
        'mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between',
        className
      )}
    >
      <div className="flex min-w-0 items-start gap-4">
        {Icon ? (
          <span
            aria-hidden
            className="bg-primary text-primary-foreground hidden size-11 shrink-0 items-center justify-center rounded-xl shadow-xs sm:flex"
          >
            <Icon className="size-5" />
          </span>
        ) : null}
        <div className="min-w-0">
          <h2 className="text-foreground text-xl font-semibold tracking-tight">
            {title}
          </h2>
          {description ? (
            <p className="text-muted-foreground mt-1 max-w-[62ch] text-sm">
              {description}
            </p>
          ) : null}
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
