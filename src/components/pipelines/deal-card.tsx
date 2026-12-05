'use client';

import type { Deal, PipelineStage } from '@/types';
import { Calendar, Check, X } from 'lucide-react';
import { formatCurrency } from '@/lib/currency';
import { useLocale, useTranslations } from 'next-intl';

interface DealCardProps {
  deal: Deal;
  stage: PipelineStage | null;
  onEdit: (deal: Deal) => void;
  isOverlay?: boolean;
}

function formatDate(dateStr: string, locale: string) {
  return new Date(dateStr).toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function initials(name?: string, fallback?: string) {
  const source = (name || fallback || '?').trim();
  if (!source) return '?';
  return source.charAt(0).toUpperCase();
}

export function DealCard({ deal, stage, onEdit, isOverlay }: DealCardProps) {
  const t = useTranslations('Pipelines.card');
  const locale = useLocale();
  const contactLabel =
    deal.contact?.name || deal.contact?.phone || t('noContact');
  const assigneeLabel = deal.assignee?.full_name || null;

  return (
    <button
      type="button"
      onClick={(e) => {
        // `onClick` still fires after a non-drag tap because the PointerSensor
        // requires 5px movement before it counts as a drag.
        if (isOverlay) return;
        e.stopPropagation();
        onEdit(deal);
      }}
      className={`group border-border/80 bg-card relative w-full cursor-pointer rounded-xl border p-3 text-left shadow-xs transition-all ${
        isOverlay
          ? 'shadow-lg'
          : 'hover:border-border hover:shadow-sm'
      }`}
    >
      {/* Top row: status/stage pill + deal value */}
      <div className="flex items-center justify-between gap-2">
        {deal.status === 'won' ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-500/12 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
            <Check className="h-3 w-3" />
            {t('won')}
          </span>
        ) : deal.status === 'lost' ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-rose-500/12 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-400">
            <X className="h-3 w-3" />
            {t('lost')}
          </span>
        ) : (
          <span className="bg-muted text-muted-foreground inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-[10px] font-medium">
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: stage?.color ?? '#94a3b8' }}
            />
            {stage?.name ?? 'Open'}
          </span>
        )}
        <span className="text-foreground text-[13px] font-semibold">
          {formatCurrency(deal.value, deal.currency)}
        </span>
      </div>

      {/* Title */}
      <h4 className="text-foreground mt-2 text-[13px] leading-snug font-semibold break-words">
        {deal.title}
      </h4>

      {/* Optional notes preview */}
      {deal.notes && (
        <p className="text-muted-foreground mt-1 line-clamp-2 text-xs leading-relaxed">
          {deal.notes}
        </p>
      )}

      {/* Contact + Expected close date */}
      <div className="text-muted-foreground mt-2.5 flex items-center justify-between gap-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="bg-muted text-foreground flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full text-[9px] font-semibold">
            {initials(deal.contact?.name, deal.contact?.phone)}
          </span>
          <span className="truncate">{contactLabel}</span>
        </div>
        {deal.expected_close_date && (
          <span className="flex shrink-0 items-center gap-1">
            <Calendar className="h-3 w-3" />
            {formatDate(deal.expected_close_date, locale)}
          </span>
        )}
      </div>

      {/* Subtle footer with assignee */}
      {assigneeLabel && (
        <div className="border-border/50 mt-2.5 flex items-center justify-between border-t pt-2">
          <span
            title={assigneeLabel}
            className="bg-primary/12 text-primary flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-semibold"
          >
            {initials(assigneeLabel)}
          </span>
          <span className="text-muted-foreground truncate text-[11px]">
            {assigneeLabel}
          </span>
        </div>
      )}
    </button>
  );
}
