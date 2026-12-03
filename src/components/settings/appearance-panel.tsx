'use client';

import { Check, Moon, Sun } from 'lucide-react';

import { useTheme } from '@/hooks/use-theme';
import { MODES, THEMES, type Mode, type ThemeId } from '@/lib/themes';
import { cn } from '@/lib/utils';
import { useTranslations } from 'next-intl';
import { Card } from '@/components/ui/card';
import { SettingsPanelHead } from './settings-panel-head';

/**
 * Appearance panel — light/dark mode + accent-color picker.
 *
 * Two independent controls: a mode toggle (light / dark) and the
 * accent grid. Either applies + persists immediately. No save button:
 * each change is a single attribute swap on <html>, there's nothing
 * to roll back.
 *
 * Persistence: localStorage only (device-scoped). The boot script in
 * layout.tsx replays both choices before first paint on subsequent
 * loads.
 */
export function AppearancePanel() {
  const { theme, setTheme, mode, setMode } = useTheme();
  const t = useTranslations('Settings.appearance');

  return (
    <section>
      <SettingsPanelHead title={t('title')} description={t('description')} />

      <Card className="gap-0 py-0">
        <div className="p-5">
          <h3 className="text-foreground mb-4 text-sm font-semibold">
            {t('mode')}
          </h3>
          <div
            role="radiogroup"
            aria-label={t('colorMode')}
            className="grid gap-4 sm:grid-cols-2"
          >
            {MODES.map((m) => (
              <ModeCard
                key={m}
                mode={m}
                isActive={m === mode}
                onPick={() => setMode(m)}
              />
            ))}
          </div>
        </div>

        <div className="border-border border-t p-5">
          <h3 className="text-foreground mb-4 text-sm font-semibold">
            {t('accentColor')}
          </h3>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {THEMES.map((tObj) => (
              <ThemeCard
                key={tObj.id}
                id={tObj.id}
                name={t(`themes.${tObj.id}.name`)}
                tagline={t(`themes.${tObj.id}.tagline`)}
                swatch={tObj.swatch}
                isActive={tObj.id === theme}
                onPick={() => setTheme(tObj.id)}
              />
            ))}
          </div>
        </div>
      </Card>
    </section>
  );
}

/** Miniature of the app in the given mode, using the current accent. */
function ModePreview({ mode }: { mode: Mode }) {
  const light = mode === 'light';
  const page = light ? 'oklch(0.985 0.003 264)' : 'oklch(0.175 0.022 264)';
  const card = light ? 'oklch(1 0 0)' : 'oklch(0.235 0.027 264)';
  const line = light ? 'oklch(0.89 0.01 264)' : 'oklch(0.35 0.03 264)';
  const side = light ? 'oklch(0.225 0.06 264)' : 'oklch(0.14 0.02 264)';
  return (
    <span
      aria-hidden
      className="border-border flex h-32 w-full overflow-hidden rounded-lg border"
      style={{ background: page }}
    >
      <span
        className="flex w-1/4 flex-col gap-1.5 p-2"
        style={{ background: side }}
      >
        <span className="bg-primary mb-1 size-3 rounded" />
        <span className="bg-primary h-2 rounded-sm" />
        {[0, 1, 2].map((i) => (
          <span key={i} className="h-2 rounded-sm bg-white/15" />
        ))}
      </span>
      <span className="flex flex-1 flex-col gap-2 p-3">
        <span className="flex items-center justify-between">
          <span className="h-2 w-2/5 rounded-sm" style={{ background: line }} />
          <span className="bg-primary h-3 w-8 rounded-sm" />
        </span>
        <span className="grid grid-cols-3 gap-2">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="h-8 rounded border"
              style={{ background: card, borderColor: line }}
            />
          ))}
        </span>
        <span
          className="flex flex-1 items-end gap-1.5 rounded border px-2 pt-2"
          style={{ background: card, borderColor: line }}
        >
          {[45, 70, 55, 90, 65].map((h) => (
            <span
              key={h}
              className="bg-primary flex-1 rounded-t-sm"
              style={{ height: `${h}%` }}
            />
          ))}
        </span>
      </span>
    </span>
  );
}

function ModeCard({
  mode,
  isActive,
  onPick,
}: {
  mode: Mode;
  isActive: boolean;
  onPick: () => void;
}) {
  const t = useTranslations('Settings.appearance');
  const isLight = mode === 'light';
  const Icon = isLight ? Sun : Moon;
  return (
    <button
      type="button"
      role="radio"
      onClick={onPick}
      aria-checked={isActive}
      aria-label={t('useMode', { mode: t(`modes.${mode}`) })}
      className={cn(
        'focus-visible:ring-ring flex flex-col gap-3 rounded-xl border p-3 text-left transition-colors outline-none focus-visible:ring-2',
        isActive
          ? 'border-primary bg-primary-soft ring-primary ring-1'
          : 'border-border hover:bg-muted/50'
      )}
    >
      <ModePreview mode={mode} />
      <span className="flex items-center gap-2 px-1">
        <Icon className="size-4" aria-hidden />
        <span className="text-foreground flex-1 text-sm font-medium capitalize">
          {t(`modes.${mode}`)}
        </span>
        {isActive && <Check className="text-primary size-4" aria-hidden />}
      </span>
    </button>
  );
}

function ThemeCard({
  id,
  name,
  tagline,
  swatch,
  isActive,
  onPick,
}: {
  id: ThemeId;
  name: string;
  tagline: string;
  swatch: string;
  isActive: boolean;
  onPick: () => void;
}) {
  const t = useTranslations('Settings.appearance');
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={isActive}
      aria-label={t('useTheme', { name })}
      className={cn(
        'focus-visible:ring-ring flex items-start gap-3 rounded-xl border p-4 text-left transition-colors outline-none focus-visible:ring-2',
        isActive
          ? 'border-primary bg-primary-soft ring-primary ring-1'
          : 'border-border hover:bg-muted/50'
      )}
    >
      <span
        aria-hidden
        className="flex size-9 shrink-0 items-center justify-center rounded-lg text-white"
        style={{ background: swatch }}
      >
        {isActive && <Check className="size-4" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-foreground block text-sm font-medium">
          {name}
        </span>
        <span className="text-muted-foreground mt-0.5 block text-xs leading-relaxed">
          {tagline}
        </span>
      </span>
      <span className="sr-only">{t('themeId', { id })}</span>
    </button>
  );
}
