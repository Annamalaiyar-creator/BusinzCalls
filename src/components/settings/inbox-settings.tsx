'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { parseReplyTarget } from '@/lib/settings/reply-target';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardFooter } from '@/components/ui/card';
import { SettingsRow } from './settings-row';
import { SettingsPanelHead } from './settings-panel-head';

export function InboxSettings() {
  const { accountId, canEditSettings, profileLoading } = useAuth();
  const t = useTranslations('Settings.inbox');
  const [saved, setSaved] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    createClient()
      .from('accounts')
      .select('reply_target_minutes')
      .eq('id', accountId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error || !data) {
          toast.error(t('loadFailed'));
          return;
        }
        setSaved(data.reply_target_minutes);
        setDraft(String(data.reply_target_minutes));
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, t]);

  const parsed = parseReplyTarget(draft);
  const dirty = parsed !== null && parsed !== saved;

  async function handleSave() {
    if (!accountId || parsed === null || !dirty) return;
    setSaving(true);
    const { error } = await createClient()
      .from('accounts')
      .update({ reply_target_minutes: parsed })
      .eq('id', accountId);
    setSaving(false);
    if (error) {
      toast.error(t('saveFailed'));
      return;
    }
    setSaved(parsed);
    toast.success(t('saveSuccess'));
  }

  const disabled = !canEditSettings || profileLoading || saved === null;

  return (
    <section>
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <Card className="gap-0 py-0">
        <SettingsRow
          label={t('replyTarget')}
          htmlFor="reply-target"
          hint={t('replyTargetDesc')}
        >
          <p className="text-muted-foreground text-xs">{t('minutesLabel')}</p>
          <Input
            id="reply-target"
            className="max-w-40"
            type="number"
            inputMode="numeric"
            min={1}
            max={1440}
            step={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={disabled}
            aria-invalid={draft !== '' && parsed === null}
            aria-describedby="reply-target-hint"
          />
          <p id="reply-target-hint" className="text-muted-foreground text-xs">
            {draft !== '' && parsed === null
              ? t('invalid')
              : canEditSettings
                ? t('hint')
                : t('adminOnlyHint')}
          </p>
        </SettingsRow>
        {canEditSettings && (
          <CardFooter className="justify-end px-5">
            <Button onClick={handleSave} disabled={saving || !dirty}>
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
    </section>
  );
}
