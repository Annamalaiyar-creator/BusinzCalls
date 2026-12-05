'use client';

import { useState } from 'react';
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
  const [tab, setTab] = useState<Tab>('agents');

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-foreground text-2xl font-semibold tracking-tight">
            {t('title')}
          </h1>
          <p className="text-muted-foreground mt-1 max-w-2xl text-sm">
            {t('description')}
          </p>
        </div>
        <div className="border-border bg-card-2 text-muted-foreground inline-flex items-center gap-1.5 self-start rounded-full border px-3 py-1 text-xs font-medium sm:self-auto">
          <Sparkles className="text-primary h-3.5 w-3.5" />
          <span>Bring your own key · no per-seat fees</span>
        </div>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
        <div className="[scrollbar-width:none] overflow-x-auto">
          <TabsList className="bg-muted/70 border-border/70 border p-1">
            <TabsTrigger value="agents">
              <Bot className="mr-1.5 h-3.5 w-3.5" /> AI Agents
            </TabsTrigger>
            <TabsTrigger value="playground">
              <Sparkles className="mr-1.5 h-3.5 w-3.5" /> {t('tabPlayground')}
            </TabsTrigger>
            <TabsTrigger value="voice">
              <Mic className="mr-1.5 h-3.5 w-3.5" /> {t('tabVoice')}
            </TabsTrigger>
            <TabsTrigger value="setup">
              <Settings2 className="mr-1.5 h-3.5 w-3.5" /> {t('tabSetup')}
            </TabsTrigger>
            {canViewUsage && (
              <TabsTrigger value="usage">
                <BarChart3 className="mr-1.5 h-3.5 w-3.5" /> {t('tabUsage')}
              </TabsTrigger>
            )}
          </TabsList>
        </div>

        <TabsContent value="agents" className="mt-5">
          <MultiAgentManager />
        </TabsContent>

        <TabsContent value="playground" className="mt-5">
          <AiPlayground onGoToSetup={() => setTab('setup')} />
        </TabsContent>

        <TabsContent value="voice" className="mt-5">
          <VoiceTest />
        </TabsContent>

        <TabsContent value="setup" className="mt-5">
          <AiConfig />
        </TabsContent>

        {canViewUsage && (
          <TabsContent value="usage" className="mt-5">
            <AiUsageCard />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
