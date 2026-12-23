import { describe, expect, it } from 'vitest';
import { GROQ_BASE_URL, GroqProvider } from '../../src/llm/groq.js';
import type { ChatCompletionsClient } from '../../src/llm/openai-chat.js';
import type { ChatMessage, ToolSpec } from '../../src/llm/types.js';
import { collect, collectUntilError } from './fakes.js';

function fakeClient(chunks: unknown[]) {
  const requests: { body: Record<string, unknown>; options: { signal?: AbortSignal } }[] = [];
  const client: ChatCompletionsClient = {
    chat: {
      completions: {
        create: async (body, options) => {
          requests.push({ body: body as unknown as Record<string, unknown>, options });
          return (async function* () {
            for (const chunk of chunks) yield chunk as never;
          })();
        },
      },
    },
  };
  return { client, requests };
}

const searchTool: ToolSpec = {
  name: 'search_cars',
  description: 'Find cars',
  parameters: { type: 'object', properties: { area: { type: 'string' } } },
};

describe('GroqProvider', () => {
  it('mapsToolCallChunksToOneToolCallsEvent', async () => {
    const { client } = fakeClient([
      { choices: [{ delta: { content: 'Let me check.' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search_cars', arguments: '{"ar' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ea":"Osu"}' } }] } }] },
      { choices: [], usage: { prompt_tokens: 120, completion_tokens: 15 } },
    ]);
    const events = await collect(new GroqProvider(client, 'openai/gpt-oss-120b').stream([], [searchTool], new AbortController().signal));
    expect(events).toEqual([
      { type: 'text', delta: 'Let me check.' },
      { type: 'tool_calls', calls: [{ id: 'call_1', name: 'search_cars', args: { area: 'Osu' } }] },
      { type: 'done', usage: { inputTokens: 120, outputTokens: 15 } },
    ]);
  });

  it('sendsModelToolsMessagesAndSignal', async () => {
    const { client, requests } = fakeClient([{ choices: [{ delta: { content: 'ok' } }] }]);
    const signal = new AbortController().signal;
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are an AI assistant.' },
      { role: 'user', content: 'Car in Osu' },
      { role: 'assistant', toolCalls: [{ id: 'call_1', name: 'search_cars', args: { area: 'Osu' } }] },
      { role: 'tool', toolCallId: 'call_1', name: 'search_cars', content: '[]' },
    ];
    await collect(new GroqProvider(client, 'openai/gpt-oss-120b').stream(messages, [searchTool], signal));
    const [request] = requests;
    expect(request?.options.signal).toBe(signal);
    expect(request?.body).toMatchObject({
      model: 'openai/gpt-oss-120b',
      stream: true,
      stream_options: { include_usage: true },
      tools: [{ type: 'function', function: { name: 'search_cars', description: 'Find cars', parameters: searchTool.parameters } }],
      messages: [
        { role: 'system', content: 'You are an AI assistant.' },
        { role: 'user', content: 'Car in Osu' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_cars', arguments: '{"area":"Osu"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '[]' },
      ],
    });
  });

  it('omitsToolsWhenNoneGiven', async () => {
    const { client, requests } = fakeClient([]);
    await collect(new GroqProvider(client, 'm').stream([{ role: 'user', content: 'hi' }], [], new AbortController().signal));
    expect(requests[0]?.body).not.toHaveProperty('tools');
  });

  it('rejectsInvalidToolArguments', async () => {
    const { client } = fakeClient([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search_cars', arguments: '{"area":' } }] } }] },
    ]);
    const { error } = await collectUntilError(new GroqProvider(client, 'm').stream([], [searchTool], new AbortController().signal));
    expect(String(error)).toContain('invalid arguments for tool search_cars');
  });

  it('buildsTheSdkClientWithoutRetriesSoFallbackSeesRateLimitsAtOnce', () => {
    const provider = GroqProvider.fromConfig({ GROQ_API_KEY: 'test-key', GROQ_MODEL: 'm' });
    const client = (provider as unknown as { client: { maxRetries: number; baseURL: string } }).client;
    expect(client.maxRetries).toBe(0);
    expect(client.baseURL).toBe(GROQ_BASE_URL);
  });

  it('reportsZeroUsageWhenProviderSendsNone', async () => {
    const { client } = fakeClient([{ choices: [{ delta: { content: 'hi' } }] }]);
    const events = await collect(new GroqProvider(client, 'm').stream([], [], new AbortController().signal));
    expect(events.at(-1)).toEqual({ type: 'done', usage: { inputTokens: 0, outputTokens: 0 } });
  });

  it('usesLowReasoningEffortForGptOssModelsOnly', async () => {
    const oss = fakeClient([{ choices: [{ delta: { content: 'ok' } }] }]);
    await collect(new GroqProvider(oss.client, 'openai/gpt-oss-120b').stream([], [], new AbortController().signal));
    expect(oss.requests[0]?.body).toMatchObject({ reasoning_effort: 'low' });

    const other = fakeClient([{ choices: [{ delta: { content: 'ok' } }] }]);
    await collect(new GroqProvider(other.client, 'llama-3.3-70b-versatile').stream([], [], new AbortController().signal));
    expect(other.requests[0]?.body).not.toHaveProperty('reasoning_effort');
  });
});
