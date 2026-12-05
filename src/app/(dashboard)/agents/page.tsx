'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Bot, Mic, Sparkles, Settings2, BarChart3 } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { AiPlayground } from '@/components/agents/ai-playground';
import { VoiceTest } from '@/components/agents/voice-test';
import { AiUsageCard } from '@/components/agents/ai-usage';
import { AiConfig } from '@/components/settings/ai-config';
import { MultiAgentManager } from '@/components/agents/multi-agent-manager';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';

type Tab = 'agents' | 'playground' | 'voice' | 'setup' | 'usage';

export default function AgentsPage() {
  const t = useTranslations('Agents');
  const { accountRole } = useAuth();
  const canViewUsage = accountRole ? canEditSettings(accountRole) : false;
  const [tab, setTab] = useState<Tab>('playground');
  const [decided, setDecided] = useState(false);

  // Land first-time users on Setup, returning users on the Playground.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/ai/config');
        const data = await res.json().catch(() => ({}));
        if (!cancelled) setTab(data?.configured ? 'playground' : 'setup');
      } catch {
        if (!cancelled) setTab('setup');
      } finally {
        if (!cancelled) setDecided(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="space-y-6">
      <div className="border-border from-primary/10 via-card to-card flex flex-col gap-3 rounded-2xl border bg-gradient-to-br p-6 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-4">
          <div className="bg-primary/15 text-primary flex h-12 w-12 shrink-0 items-center justify-center rounded-xl">
            <Bot className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-foreground text-2xl font-semibold tracking-tight">
              {t('title')}
            </h1>
            <p className="text-muted-foreground mt-1 max-w-2xl text-sm">
              {t('description')}
            </p>
          </div>
        </div>
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          <Sparkles className="text-primary h-4 w-4" />
          <span>Bring your own key · no per-seat fees</span>
        </div>
      </div>

      {decided && (
        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as Tab)}
          className="mt-2"
        >
          <div className="[scrollbar-width:none] overflow-x-auto">
            <TabsList className="h-auto gap-2 bg-transparent p-0">
              <TabsTrigger
                value="agents"
                className="border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground data-active:border-[#B7E4B0] data-active:bg-[#E7FCE3] data-active:text-[#14532D] dark:data-active:border-emerald-500/40 dark:data-active:bg-emerald-500/20 dark:data-active:text-emerald-300 rounded-full border px-4 py-1.5 text-sm font-medium shadow-none transition-colors"
              >
                <Bot className="mr-1.5 h-3.5 w-3.5" /> AI Agents
              </TabsTrigger>
              <TabsTrigger
                value="playground"
                className="border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground data-active:border-[#B7E4B0] data-active:bg-[#E7FCE3] data-active:text-[#14532D] dark:data-active:border-emerald-500/40 dark:data-active:bg-emerald-500/20 dark:data-active:text-emerald-300 rounded-full border px-4 py-1.5 text-sm font-medium shadow-none transition-colors"
              >
                <Sparkles className="mr-1.5 h-3.5 w-3.5" /> {t('tabPlayground')}
              </TabsTrigger>
              <TabsTrigger
                value="voice"
                className="border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground data-active:border-[#B7E4B0] data-active:bg-[#E7FCE3] data-active:text-[#14532D] dark:data-active:border-emerald-500/40 dark:data-active:bg-emerald-500/20 dark:data-active:text-emerald-300 rounded-full border px-4 py-1.5 text-sm font-medium shadow-none transition-colors"
              >
                <Mic className="mr-1.5 h-3.5 w-3.5" /> {t('tabVoice')}
              </TabsTrigger>
              <TabsTrigger
                value="setup"
                className="border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground data-active:border-[#B7E4B0] data-active:bg-[#E7FCE3] data-active:text-[#14532D] dark:data-active:border-emerald-500/40 dark:data-active:bg-emerald-500/20 dark:data-active:text-emerald-300 rounded-full border px-4 py-1.5 text-sm font-medium shadow-none transition-colors"
              >
                <Settings2 className="mr-1.5 h-3.5 w-3.5" /> {t('tabSetup')}
              </TabsTrigger>
              {canViewUsage && (
                <TabsTrigger
                  value="usage"
                  className="border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground data-active:border-[#B7E4B0] data-active:bg-[#E7FCE3] data-active:text-[#14532D] dark:data-active:border-emerald-500/40 dark:data-active:bg-emerald-500/20 dark:data-active:text-emerald-300 rounded-full border px-4 py-1.5 text-sm font-medium shadow-none transition-colors"
                >
                  <BarChart3 className="mr-1.5 h-3.5 w-3.5" /> {t('tabUsage')}
                </TabsTrigger>
              )}
            </TabsList>
          </div>

          <TabsContent value="agents" className="mt-4">
            <MultiAgentManager />
          </TabsContent>

          <TabsContent value="playground" className="mt-4">
            <AiPlayground onGoToSetup={() => setTab('setup')} />
          </TabsContent>

          <TabsContent value="voice" className="mt-4">
            <VoiceTest />
          </TabsContent>

          <TabsContent value="setup" className="mt-4">
            <AiConfig />
          </TabsContent>

          {canViewUsage && (
            <TabsContent value="usage" className="mt-4">
              <AiUsageCard />
            </TabsContent>
          )}
        </Tabs>
      )}
    </div>
  );
}
