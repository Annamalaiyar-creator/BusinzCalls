'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { BarChart3, Bot, MessageSquare, Mic, Settings2, Sparkles } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { AiPlayground } from '@/components/agents/ai-playground';
import { VoiceTest } from '@/components/agents/voice-test';
import { AiUsageCard } from '@/components/agents/ai-usage';
import { AiConfig } from '@/components/settings/ai-config';
import { AiKeyPoolCard } from '@/components/settings/ai-key-pool';
import { MultiAgentManager } from '@/components/agents/multi-agent-manager';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';

type Tab = 'agents' | 'playground' | 'voice' | 'setup' | 'usage';

export default function AgentsPage() {
  const t = useTranslations('Agents');
  const { accountRole } = useAuth();
  const canViewUsage = accountRole ? canEditSettings(accountRole) : false;
  const [tab, setTab] = useState<Tab>('agents');
  const [decided, setDecided] = useState(false);

  // Land first-time users on Setup, returning users on AI Agents.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/ai/config');
        const data = await res.json().catch(() => ({}));
        if (!cancelled) setTab(data?.configured ? 'agents' : 'setup');
      } catch {
        if (!cancelled) setTab('agents');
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
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            {t('title')}
          </h1>
          <p className="text-muted-foreground mt-1 max-w-2xl text-sm">
            {t('description')}
          </p>
        </div>
        <div className="bg-primary/10 text-primary inline-flex items-center gap-1.5 self-start rounded-full px-3 py-1 text-xs font-medium sm:self-auto">
          <Sparkles className="h-3.5 w-3.5" />
          <span>BYO Key · Free &amp; Local Models Supported</span>
        </div>
      </div>

      {decided && (
        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as Tab)}
          className="mt-2"
        >
          <div className="[scrollbar-width:none] overflow-x-auto">
            <TabsList className="bg-muted/60 border-border inline-flex h-auto gap-1 rounded-xl border p-1">
              <TabsTrigger
                value="agents"
                className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
              >
                <Bot className="mr-1.5 h-3.5 w-3.5" />
                AI Agents
              </TabsTrigger>
              <TabsTrigger
                value="playground"
                className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
              >
                <MessageSquare className="mr-1.5 h-3.5 w-3.5" />
                {t('tabPlayground')}
              </TabsTrigger>
              <TabsTrigger
                value="voice"
                className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
              >
                <Mic className="mr-1.5 h-3.5 w-3.5" />
                {t('tabVoice')}
              </TabsTrigger>
              <TabsTrigger
                value="setup"
                className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
              >
                <Settings2 className="mr-1.5 h-3.5 w-3.5" />
                {t('tabSetup')}
              </TabsTrigger>
              {canViewUsage && (
                <TabsTrigger
                  value="usage"
                  className="data-active:bg-background data-active:text-foreground data-active:shadow-xs rounded-lg px-3.5 py-1.5 text-sm font-medium"
                >
                  <BarChart3 className="mr-1.5 h-3.5 w-3.5" />
                  {t('tabUsage')}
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
            {canViewUsage && <AiKeyPoolCard />}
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
