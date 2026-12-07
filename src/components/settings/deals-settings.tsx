'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { CURRENCIES } from '@/lib/currency';
import { Button } from '@/components/ui/button';
import { Card, CardFooter } from '@/components/ui/card';
import { useTranslations } from 'next-intl';
import { SettingsRow } from './settings-row';
import { SettingsPanelHead } from './settings-panel-head';
import { LeadAutomationCard } from './lead-automation-card';
import { QuotationAutomationCard } from './quotation-automation-card';

/**
 * Deals settings — account-wide default currency.
 *
 * One currency per account (issue #218): the chosen code seeds new
 * deals and formats every aggregated total. Existing deals keep their
 * own saved currency. Writes go straight to `accounts.default_currency`;
 * the `accounts_update` RLS policy (017) already restricts that to
 * admins+, so non-admins see a disabled, read-only control.
 */
export function DealsSettings() {
  const {
    accountId,
    defaultCurrency,
    canEditSettings,
    profileLoading,
    refreshProfile,
  } = useAuth();

  const [selected, setSelected] = useState(defaultCurrency);
  const [saving, setSaving] = useState(false);
  const t = useTranslations('Settings.deals');

  // Keep the select in sync once the profile (and its account default)
  // resolves, and after a save round-trips through refreshProfile.
  useEffect(() => {
    setSelected(defaultCurrency);
  }, [defaultCurrency]);

  const dirty = selected !== defaultCurrency;

  async function handleSave() {
    if (!accountId || !dirty) return;
    setSaving(true);
    const res = await fetch('/api/account', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ default_currency: selected }),
    });
    if (!res.ok) {
      toast.error(t('saveFailed'));
      setSaving(false);
      return;
    }
    // Pull the new value back into the auth context so the deal form
    // and every total pick it up without a full reload.
    await refreshProfile();
    setSaving(false);
    toast.success(t('saveSuccess'));
  }

  return (
    <section>
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <Card className="gap-0 py-0">
        <SettingsRow
          label={t('defaultCurrency')}
          htmlFor="default-currency"
          hint={t('defaultCurrencyDesc')}
        >
          <select
            id="default-currency"
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
            disabled={!canEditSettings || profileLoading}
            className="border-input bg-card text-foreground focus:border-primary focus:ring-primary h-9 w-full max-w-sm rounded-lg border px-3 text-sm outline-none focus:ring-1 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {CURRENCIES.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code} — {c.label}
              </option>
            ))}
          </select>
          {!canEditSettings && (
            <p className="text-muted-foreground text-xs">
              {t('adminOnlyHint')}
            </p>
          )}
        </SettingsRow>
        {canEditSettings && (
          <CardFooter className="justify-end px-5">
            <Button
              onClick={handleSave}
              disabled={saving || !dirty}
              className="bg-primary text-primary-foreground hover:bg-primary-hover"
            >
              {saving ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('saving')}
                </>
              ) : (
                t('save')
              )}
            </Button>
          </CardFooter>
        )}
      </Card>
      <div className="mt-6 space-y-6">
        <LeadAutomationCard />
        <QuotationAutomationCard />
      </div>
    </section>
  );
}
