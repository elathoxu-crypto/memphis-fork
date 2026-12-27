import { afterEach, describe, expect, it, vi } from 'vitest';

import { runTurnRuntime } from '../../src/gateway/turn-runtime.js';
import { type ChatState, runChatTurn } from '../../src/infra/cli/chat-turn.js';

vi.mock('../../src/gateway/turn-runtime.js', () => ({ runTurnRuntime: vi.fn() }));

function fixture(): ChatState {
  vi.stubEnv('OLLAMA_NUM_CTX', '8192');
  vi.stubEnv('OLLAMA_URL', 'http://127.0.0.1:11434');
  vi.mocked(runTurnRuntime).mockResolvedValue({
    provider: 'ollama',
    model: 'fixture',
    output: 'answer',
    messages: [{ role: 'assistant', content: 'answer' }],
  } as Awaited<ReturnType<typeof runTurnRuntime>>);
  return {
    provider: { name: 'ollama', defaultModel: () => 'fixture' } as ChatState['provider'],
    messages: [
      { role: 'user', content: 'older question' },
      { role: 'assistant', content: 'older answer' },
    ],
    systemPrompt: 'catalog '.repeat(8000),
    offlineSystemPrompt: 'Explicit instruction',
    tools: [{ name: 'example', description: 'fixture', inputSchema: { type: 'object' } }],
    toolExecutor: vi.fn(),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('CLI local context', () => {
  it('uses the existing offline prompt before dispatch and preserves instructions and messages', async () => {
    const state = fixture();
    const previous = structuredClone(state.messages);
    const result = await runChatTurn(state, 'the current question');
    expect(runTurnRuntime).toHaveBeenCalledTimes(1);
    const input = vi.mocked(runTurnRuntime).mock.calls[0]![0];
    expect(input.systemPrompt).toContain('Explicit instruction');
    expect(input.systemPrompt).not.toContain('catalog');
    expect(input.messages).toEqual(previous);
    expect(input.input).toBe('the current question');
    expect(input.tools).toEqual([]);
    expect(input.toolExecutor).toBeUndefined();
    expect(input).not.toHaveProperty('localCliAuthority', expect.anything());
    expect(state.messages).toEqual([{ role: 'assistant', content: 'answer' }]);
    expect(state.tools).toHaveLength(1);
    expect(state.toolExecutor).not.toHaveBeenCalled();
    expect(result.degradation?.degraded).toBe(true);
  });

  it.each(['fits', 'remote', 'custom', 'active tool'] as const)(
    'preserves the original policy and capabilities for %s',
    async (kind) => {
      const state = fixture();
      if (kind === 'fits') state.systemPrompt = 'ordinary policy';
      if (kind === 'remote') vi.stubEnv('OLLAMA_URL', 'https://example.invalid');
      if (kind === 'custom') delete state.offlineSystemPrompt;
      if (kind === 'active tool')
        state.messages.push({ role: 'tool', tool_call_id: 'call-1', content: 'output' });
      await runChatTurn(state, 'question');
      const sent = vi.mocked(runTurnRuntime).mock.calls[0]![0];
      expect(sent.systemPrompt).toBe(state.systemPrompt);
      expect(sent.tools).toBe(state.tools);
      expect(sent.toolExecutor).toBeDefined();
    },
  );

  it('refuses oversized operator instructions before attempting a provider', async () => {
    const state = fixture();
    state.offlineSystemPrompt = 'explicit '.repeat(9000);
    const result = await runChatTurn(state, 'question');
    expect(result.failure?.code).toBe('VALIDATION_ERROR');
    expect(runTurnRuntime).not.toHaveBeenCalled();
    expect(state.messages).toHaveLength(2);
  });
});
