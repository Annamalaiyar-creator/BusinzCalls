import { getTranslations } from 'next-intl/server';
import { Check, CheckCheck, GitBranch, UserCheck } from 'lucide-react';

import { BrandMark } from './brand-mark';

/** Decorative brand side of the auth screens (desktop only). */
export async function AuthPanel() {
  const t = await getTranslations('AuthShell');

  return (
    <aside className="relative hidden flex-col justify-between overflow-hidden bg-[oklch(0.225_0.06_264)] p-12 text-white lg:flex xl:p-16">
      <div className="flex items-center gap-3 text-lg font-semibold tracking-tight">
        <BrandMark className="bg-white text-[oklch(0.505_0.22_262)]" />
        BusinzCalls
      </div>

      <div aria-hidden className="mx-auto w-full max-w-md space-y-3">
        <div className="w-4/5 rounded-2xl rounded-tl-md bg-white p-4 text-sm text-[oklch(0.21_0.035_264)]">
          {t('demoCustomer')}
        </div>
        <div className="flex items-center gap-2 py-1 text-xs text-white/75">
          <UserCheck className="size-3.5" />
          {t('demoAssigned')}
        </div>
        <div className="ml-auto w-4/5 rounded-2xl rounded-tr-md bg-[oklch(0.55_0.215_262)] p-4 text-sm text-white">
          {t('demoReply')}
          <CheckCheck className="mt-1 ml-auto size-4 text-white/80" />
        </div>
        <div className="mt-6 flex items-center gap-3 rounded-2xl border border-white/15 bg-white/8 p-4 text-sm">
          <span className="flex size-9 items-center justify-center rounded-lg bg-white/10">
            <GitBranch className="size-4" />
          </span>
          <span className="flex-1">{t('demoDeal')}</span>
          <Check className="size-4 text-[oklch(0.8_0.1_262)]" />
        </div>
      </div>

      <div className="max-w-md">
        <p className="text-3xl leading-tight font-semibold tracking-tight text-balance">
          {t('headline')}
        </p>
        <p className="mt-3 text-sm leading-relaxed text-white/75">
          {t('subhead')}
        </p>
      </div>
    </aside>
  );
}
