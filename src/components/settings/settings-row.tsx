import type { ReactNode } from 'react';

import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

/**
 * One setting inside a card: what it is on the left, its control on the
 * right. Stacks on narrow screens. Consecutive rows get a divider.
 */
export function SettingsRow({
  label,
  htmlFor,
  hint,
  children,
  className,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'border-border grid gap-2 px-5 py-5 not-first:border-t md:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] md:gap-8',
        className
      )}
    >
      <div className="md:pt-2">
        <Label htmlFor={htmlFor} className="text-foreground">
          {label}
        </Label>
        {hint ? (
          <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
            {hint}
          </p>
        ) : null}
      </div>
      <div className="min-w-0 space-y-2">{children}</div>
    </div>
  );
}
