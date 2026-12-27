import type { DegradationInfo, RuntimeTelemetry } from '../../core/types.js';
import type { MemoryClient } from '../../gateway/chat-types.js';
import type { ConversationContextService } from '../../gateway/conversation-context-service.js';
import {
  assertOfflineRequestFits,
  buildOfflineFallbackPrompt,
  type OfflineFallbackCandidate,
} from '../../gateway/offline-local-fallback.js';
import { runTurnRuntime } from '../../gateway/turn-runtime.js';
import type { ChatMessage, ChatToolCall, ChatToolDefinition } from '../../providers/index.js';
import {
  configuredOllamaNumCtx,
  isLoopbackOllamaUrl,
  OLLAMA_DEFAULT_NUM_CTX,
} from '../../providers/ollama-context.js';
import { projectPublicOperationError } from '../../providers/public-error-projection.js';
import type { RuntimeProvider } from '../../providers/runtime.js';
import { estimatePromptTokens } from '../runtime/turn-telemetry.js';

export type ChatState = {
  cognitiveRuntimeEnabled?: boolean;
  provider: RuntimeProvider;
  offlineFallback?: OfflineFallbackCandidate;
  offlineSystemPrompt?: string;
  userId?: string;
  conversationId?: string;
  conversationContext?: ConversationContextService;
  memory?: MemoryClient;
  model?: string;
  systemPrompt?: string;
  tools?: ChatToolDefinition[];
  toolExecutor?: (call: ChatToolCall) => Promise<string>;
  persistSession?: (entry: {
    userText: string;
    assistantReply: string;
    messages: ChatMessage[];
  }) => Promise<void> | void;
  messages: ChatMessage[];
};

const MAX_MESSAGES = 40;

function trimMessages(messages: ChatMessage[]): void {
  while (messages.length > MAX_MESSAGES + 1) {
    const idx = messages[0]?.role === 'system' ? 1 : 0;
    messages.splice(idx, 1);
  }
}

export type ChatTurnResult = {
  /** Explicit failure, never inferred from text that a model could also return. */
  failure?: ReturnType<typeof projectPublicOperationError>;
  telemetry?: RuntimeTelemetry;
  degradation?: DegradationInfo;
  provider: string;
  model: string;
  timingMs: number;
  output: string;
};

// Only a CLI runtime with a separately retained operator prompt can switch
// to the existing text-only mode. Never discard arbitrary system messages,
// replay a failed request, or reduce limits on an active tool exchange.
function localTextPrompt(state: ChatState, input: string): string | undefined {
  const env = process.env;
  if (
    state.provider.name !== 'ollama' ||
    state.offlineSystemPrompt === undefined ||
    !state.systemPrompt ||
    !isLoopbackOllamaUrl(env.OLLAMA_URL) ||
    state.messages.some(
      (m) => m.role === 'tool' || (m.role === 'assistant' && m.tool_calls?.length),
    )
  )
    return undefined;
  const limit = configuredOllamaNumCtx(env) ?? OLLAMA_DEFAULT_NUM_CTX;
  if (estimatePromptTokens({ systemPrompt: state.systemPrompt }) <= limit) return undefined;
  const model = state.model ?? state.provider.defaultModel();
  const prompt = buildOfflineFallbackPrompt(model, state.offlineSystemPrompt);
  assertOfflineRequestFits(prompt, [...state.messages, { role: 'user', content: input }], 256, env);
  return prompt;
}

export async function runChatTurn(state: ChatState, input: string): Promise<ChatTurnResult> {
  const startedAt = Date.now();
  trimMessages(state.messages);
  try {
    const localPrompt = localTextPrompt(state, input);
    // In text-only mode remove the executor and its authority, not just
    // the advertised tools. Keep the caller's history and explicit prompt.
    const tools = localPrompt ? [] : state.tools;
    const execute = localPrompt ? undefined : state.toolExecutor;
    const result = await runTurnRuntime({
      input,
      messages: state.messages,
      provider: state.provider,
      offlineFallback: state.offlineFallback,
      offlineSystemPrompt: state.offlineSystemPrompt,
      model: state.model,
      memory: state.memory,
      memoryUserId: state.userId,
      conversationId: state.conversationId,
      conversationContext: state.conversationContext,
      systemPrompt: localPrompt ?? state.systemPrompt,
      tools,
      toolExecutor: execute ? { listTools: () => tools ?? [], execute } : undefined,
      cognitiveRuntimeEnabled: state.cognitiveRuntimeEnabled,
      surface: 'cli.chat',
      persistSession: state.persistSession,
    });

    state.messages = result.messages;
    trimMessages(state.messages);
    if (localPrompt) {
      console.warn(
        'Ollama działa w trybie tekstowym bez narzędzi. Instrukcje agenta przekraczają limit modelu.',
      );
    }
    const degradation =
      result.degradation ??
      (localPrompt
        ? {
            degraded: true,
            actualProvider: result.provider,
            reason:
              'Local text-only mode. The agent instructions exceed the model context. No tools are available.',
          }
        : undefined);
    return {
      provider: result.provider,
      model: result.model,
      timingMs: result.timingMs,
      output: result.output,
      ...(result.telemetry?.basalPromptClassification || degradation
        ? { telemetry: result.telemetry }
        : {}),
      ...(degradation ? { degradation } : {}),
    };
  } catch (err) {
    const failure = projectPublicOperationError(err);
    let model = state.model ?? 'unknown';
    if (state.model === undefined) {
      try {
        model = state.provider.defaultModel();
      } catch {
        /* No verified model. */
      }
    }
    return {
      provider: state.provider.name,
      model,
      failure,
      timingMs: Date.now() - startedAt,
      output: `error: [${failure.code}] ${failure.message}`,
    };
  }
}

export async function runChatOnce(state: ChatState, input: string): Promise<string> {
  const result = await runChatTurn(state, input);
  return `[provider=${result.provider} model=${result.model} timing=${result.timingMs}ms]\n${result.output}`;
}
