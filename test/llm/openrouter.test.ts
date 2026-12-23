import { describe, expect, it } from 'vitest';
import type { ChatCompletionsClient } from '../../src/llm/openai-chat.js';
import { OPENROUTER_BASE_URL, OpenRouterProvider } from '../../src/llm/openrouter.js';
import { collect, collectUntilError } from './fakes.js';

function fakeClient(chunks: unknown[], failure?: Error) {
  const bodies: Record<string, unknown>[] = [];
  const client: ChatCompletionsClient = {
    chat: {
      completions: {
        create: async (body) => {
          bodies.push(body as unknown as Record<string, unknown>);
          return (async function* () {
            for (const chunk of chunks) yield chunk as never;
            if (failure !== undefined) throw failure;
          })();
        },
      },
    },
  };
  return { client, bodies };
}

const stream = (client: ChatCompletionsClient) =>
  new OpenRouterProvider(client, 'anthropic/claude-haiku-5.5').stream([{ role: 'user', content: 'hi' }], [], new AbortController().signal);

describe('OpenRouterProvider', () => {
  it('answersWithoutThinkingFromAnthropicFirstOnHostsThatDoNotKeepCallerData', async () => {
    const { client, bodies } = fakeClient([{ choices: [{ delta: { content: 'ok' } }] }]);
    await collect(stream(client));
    expect(bodies[0]).toMatchObject({
      model: 'anthropic/claude-haiku-5.5',
      stream: true,
      max_tokens: 1500,
      reasoning: { enabled: false },
      provider: { order: ['anthropic'], data_collection: 'deny' },
    });
    expect(bodies[0]).not.toHaveProperty('temperature');
  });

  it('streamsTextAndUsage', async () => {
    const { client } = fakeClient([
      { choices: [{ delta: { content: 'Hello' } }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
    ]);
    expect(await collect(stream(client))).toEqual([
      { type: 'text', delta: 'Hello' },
      { type: 'done', usage: { inputTokens: 10, outputTokens: 2 } },
    ]);
  });

  it('givesAMidStreamErrorItsHttpStatus', async () => {
    const { client } = fakeClient(
      [{ choices: [{ delta: { content: 'Hel' } }] }],
      Object.assign(new Error('Provider disconnected'), { status: undefined, code: 502 }),
    );
    const { error } = await collectUntilError(stream(client));
    expect(error).toMatchObject({ status: 502 });
  });

  it('treatsAnErrorChunkAsAFailure', async () => {
    const { client } = fakeClient([{ error: { code: 503, message: 'overloaded' }, choices: [{ delta: { content: '' } }] }]);
    const { error } = await collectUntilError(stream(client));
    expect(error).toMatchObject({ status: 503 });
  });

  it('treatsABlockedReplyAsAFailureInsteadOfSilence', async () => {
    const { client } = fakeClient([{ choices: [{ delta: { content: '' }, finish_reason: 'content_filter' }] }]);
    const { error } = await collectUntilError(stream(client));
    expect(String(error)).toContain('OpenRouter blocked the reply');
  });

  it.each(['', '{}'])('refusesAToolCallFromACutOffReply: arguments "%s"', async (args) => {
    const { client } = fakeClient([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'send_payment_link', arguments: args } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'length' }] },
    ]);
    const { events, error } = await collectUntilError(stream(client));
    expect(events).toEqual([]);
    expect(String(error)).toContain('OpenRouter was cut off before it finished a tool call');
  });

  it('keepsAToolCallFromAFinishedReply', async () => {
    const { client } = fakeClient([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'send_payment_link', arguments: '' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    expect((await collect(stream(client)))[0]).toEqual({ type: 'tool_calls', calls: [{ id: 't1', name: 'send_payment_link', args: {} }] });
  });

  it('buildsTheClientWithoutRetries', () => {
    const provider = OpenRouterProvider.fromConfig({ OPENROUTER_API_KEY: 'test-key', OPENROUTER_MODEL: 'm' });
    const client = (provider as unknown as { client: { maxRetries: number; baseURL: string } }).client;
    expect(client.maxRetries).toBe(0);
    expect(client.baseURL).toBe(OPENROUTER_BASE_URL);
  });
});
