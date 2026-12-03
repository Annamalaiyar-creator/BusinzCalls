import type { AiConfig } from '@/lib/ai/types';

/**
 * The model on this machine that Voice test can use without any AI setup.
 * Fixed on the server so a request can't choose the host or pick one of
 * Ollama's cloud models. `streamReply` still refuses it unless the operator
 * allow-listed localhost (AI_PROVIDER_ALLOWED_PRIVATE_HOSTS).
 */
export const LOCAL_TEST_MODEL = 'qwen2.5:7b';

/** `saved` contributes the business context only, never its key or URL. */
export function localTestConfig(saved: AiConfig | null): AiConfig {
  return {
    provider: 'openai_compatible',
    model: LOCAL_TEST_MODEL,
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'ollama',
    systemPrompt: saved?.systemPrompt ?? null,
    isActive: false,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 1,
    handoffAgentId: null,
    // Keyword search only, so the question isn't sent out to be embedded.
    embeddingsApiKey: null,
  };
}

export function isLocalTestModel(config: AiConfig): boolean {
  const local = localTestConfig(null);
  return config.model === local.model && config.baseUrl === local.baseUrl;
}
