import { describe, expect, it } from 'vitest';
import { GeminiProvider, type GenAiClient } from '../../src/llm/gemini.js';
import type { ChatMessage, ToolSpec } from '../../src/llm/types.js';
import { collect } from './fakes.js';

function fakeClient(chunks: unknown[]) {
  const requests: Record<string, unknown>[] = [];
  const client: GenAiClient = {
    models: {
      generateContentStream: async (params) => {
        requests.push(params as unknown as Record<string, unknown>);
        return (async function* () {
          for (const chunk of chunks) yield chunk as never;
        })();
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

describe('GeminiProvider', () => {
  it('mapsFunctionCallsToOneToolCallsEvent', async () => {
    const { client } = fakeClient([
      { candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: 'Let me check.' }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { name: 'search_cars', args: { area: 'Osu' } } }] } }] },
      { candidates: [], usageMetadata: { promptTokenCount: 90, candidatesTokenCount: 12 } },
    ]);
    const events = await collect(new GeminiProvider(client, 'flash-lite').stream([], [searchTool], new AbortController().signal));
    expect(events).toEqual([
      { type: 'text', delta: 'Let me check.' },
      { type: 'tool_calls', calls: [{ id: 'gemini_call_0', name: 'search_cars', args: { area: 'Osu' } }] },
      { type: 'done', usage: { inputTokens: 90, outputTokens: 12 } },
    ]);
  });

  it('keepsProviderCallIdWhenGiven', async () => {
    const { client } = fakeClient([
      { candidates: [{ content: { parts: [{ functionCall: { id: 'fc-9', name: 'search_cars', args: {} } }] } }] },
    ]);
    const events = await collect(new GeminiProvider(client, 'm').stream([], [searchTool], new AbortController().signal));
    expect(events[0]).toEqual({ type: 'tool_calls', calls: [{ id: 'fc-9', name: 'search_cars', args: {} }] });
  });

  it('mapsRolesSystemPromptToolsAndSignal', async () => {
    const { client, requests } = fakeClient([]);
    const signal = new AbortController().signal;
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are an AI assistant.' },
      { role: 'user', content: 'Car in Osu' },
      { role: 'assistant', toolCalls: [{ id: 'fc-1', name: 'search_cars', args: { area: 'Osu' }, signature: 'sig-1' }] },
      { role: 'tool', toolCallId: 'fc-1', name: 'search_cars', content: '[]' },
      { role: 'assistant', content: 'No cars there.' },
    ];
    await collect(new GeminiProvider(client, 'flash-lite').stream(messages, [searchTool], signal));
    expect(requests[0]).toEqual({
      model: 'flash-lite',
      contents: [
        { role: 'user', parts: [{ text: 'Car in Osu' }] },
        { role: 'model', parts: [{ functionCall: { id: 'fc-1', name: 'search_cars', args: { area: 'Osu' } }, thoughtSignature: 'sig-1' }] },
        { role: 'user', parts: [{ functionResponse: { id: 'fc-1', name: 'search_cars', response: { result: '[]' } } }] },
        { role: 'model', parts: [{ text: 'No cars there.' }] },
      ],
      config: {
        systemInstruction: 'You are an AI assistant.',
        tools: [{ functionDeclarations: [{ name: 'search_cars', description: 'Find cars', parametersJsonSchema: searchTool.parameters }] }],
        abortSignal: signal,
      },
    });
  });

  it('omitsToolsAndSystemWhenAbsent', async () => {
    const { client, requests } = fakeClient([]);
    await collect(new GeminiProvider(client, 'm').stream([{ role: 'user', content: 'hi' }], [], new AbortController().signal));
    const config = requests[0]?.config as Record<string, unknown>;
    expect(config).not.toHaveProperty('tools');
    expect(config).not.toHaveProperty('systemInstruction');
  });

  it('keepsTheThoughtSignatureOfAFunctionCall', async () => {
    const { client } = fakeClient([
      {
        candidates: [
          { content: { parts: [{ functionCall: { id: 'fc-2', name: 'search_cars', args: {} }, thoughtSignature: 'c2lnLTI=' }] } },
        ],
      },
    ]);
    const events = await collect(new GeminiProvider(client, 'm').stream([], [searchTool], new AbortController().signal));
    expect(events[0]).toEqual({ type: 'tool_calls', calls: [{ id: 'fc-2', name: 'search_cars', args: {}, signature: 'c2lnLTI=' }] });
  });

  it('sendsParallelCallsBackAsFunctionCallsWhenGeminiMadeThem', async () => {
    const { client, requests } = fakeClient([]);
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Two areas' },
      {
        role: 'assistant',
        toolCalls: [
          { id: 'a', name: 'search_cars', args: { area: 'Osu' }, signature: 'sig-a' },
          { id: 'b', name: 'search_cars', args: { area: 'Tema' } },
        ],
      },
      { role: 'tool', toolCallId: 'a', name: 'search_cars', content: '[]' },
      { role: 'tool', toolCallId: 'b', name: 'search_cars', content: '[]' },
    ];
    await collect(new GeminiProvider(client, 'm').stream(messages, [searchTool], new AbortController().signal));
    expect((requests[0] as { contents: unknown[] }).contents).toEqual([
      { role: 'user', parts: [{ text: 'Two areas' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'a', name: 'search_cars', args: { area: 'Osu' } }, thoughtSignature: 'sig-a' },
          { functionCall: { id: 'b', name: 'search_cars', args: { area: 'Tema' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'a', name: 'search_cars', response: { result: '[]' } } },
          { functionResponse: { id: 'b', name: 'search_cars', response: { result: '[]' } } },
        ],
      },
    ]);
  });

  it('sendsToolCallsMadeByAnotherModelAsRealCallsWithTheSkipMarker', async () => {
    const { client, requests } = fakeClient([]);
    const messages: ChatMessage[] = [
      { role: 'user', content: 'Car in Osu' },
      { role: 'assistant', toolCalls: [{ id: 'call_groq', name: 'search_cars', args: { area: 'Osu' } }] },
      { role: 'tool', toolCallId: 'call_groq', name: 'search_cars', content: '[{"name":"Honda Civic"}]' },
      { role: 'user', content: 'Hold the Civic' },
    ];
    await collect(new GeminiProvider(client, 'm').stream(messages, [searchTool], new AbortController().signal));
    expect((requests[0] as { contents: unknown[] }).contents).toEqual([
      { role: 'user', parts: [{ text: 'Car in Osu' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'call_groq', name: 'search_cars', args: { area: 'Osu' } },
            thoughtSignature: 'skip_thought_signature_validator',
          },
        ],
      },
      {
        role: 'user',
        parts: [{ functionResponse: { id: 'call_groq', name: 'search_cars', response: { result: '[{"name":"Honda Civic"}]' } } }],
      },
      { role: 'user', parts: [{ text: 'Hold the Civic' }] },
    ]);
  });
});
