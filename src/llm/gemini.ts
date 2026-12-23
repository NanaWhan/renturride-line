import { GoogleGenAI, type Content, type GenerateContentParameters, type GenerateContentResponse } from '@google/genai';
import type { Config } from '../config.js';
import type { ChatMessage, LlmProvider, StreamEvent, ToolCall, ToolSpec } from './types.js';

export interface GenAiClient {
  models: { generateContentStream(params: GenerateContentParameters): Promise<AsyncIterable<GenerateContentResponse>> };
}

const SKIP_SIGNATURE = 'skip_thought_signature_validator';

export function toGeminiContents(messages: ChatMessage[]): { system: string | undefined; contents: Content[] } {
  const system: string[] = [];
  const contents: Content[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      system.push(m.content);
    } else if (m.role === 'tool') {
      const part = { functionResponse: { id: m.toolCallId, name: m.name, response: { result: m.content } } };
      const previous = contents.at(-1);
      if (previous?.role === 'user' && previous.parts?.every((p) => p.functionResponse)) previous.parts.push(part);
      else contents.push({ role: 'user', parts: [part] });
    } else if ('toolCalls' in m) {
      const fromAnotherModel = !m.toolCalls.some((c) => c.signature);
      contents.push({
        role: 'model',
        parts: m.toolCalls.map((c, i) => ({
          functionCall: { id: c.id, name: c.name, args: c.args },
          ...(c.signature ? { thoughtSignature: c.signature } : {}),
          ...(fromAnotherModel && i === 0 ? { thoughtSignature: SKIP_SIGNATURE } : {}),
        })),
      });
    } else {
      contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] });
    }
  }
  return { system: system.length > 0 ? system.join('\n\n') : undefined, contents };
}

export class GeminiProvider implements LlmProvider {
  readonly name = 'gemini' as const;

  constructor(
    private readonly client: GenAiClient,
    private readonly model: string,
  ) {}

  static fromConfig(cfg: Pick<Config, 'GEMINI_API_KEY' | 'GEMINI_MODEL'>): GeminiProvider {
    return new GeminiProvider(new GoogleGenAI({ apiKey: cfg.GEMINI_API_KEY }), cfg.GEMINI_MODEL);
  }

  async *stream(messages: ChatMessage[], tools: ToolSpec[], signal: AbortSignal): AsyncIterable<StreamEvent> {
    const { system, contents } = toGeminiContents(messages);
    const chunks = await this.client.models.generateContentStream({
      model: this.model,
      contents,
      config: {
        ...(system !== undefined ? { systemInstruction: system } : {}),
        ...(tools.length > 0
          ? {
              tools: [
                {
                  functionDeclarations: tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    parametersJsonSchema: t.parameters,
                  })),
                },
              ],
            }
          : {}),
        abortSignal: signal,
      },
    });

    const calls: ToolCall[] = [];
    let usage = { inputTokens: 0, outputTokens: 0 };
    for await (const chunk of chunks) {
      if (chunk.usageMetadata) {
        usage = {
          inputTokens: chunk.usageMetadata.promptTokenCount ?? 0,
          outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
        };
      }
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        if (part.thought) continue;
        if (part.text) yield { type: 'text', delta: part.text };
        if (part.functionCall) {
          const name = part.functionCall.name;
          if (!name) throw new Error('Gemini returned a function call with no name');
          calls.push({
            id: part.functionCall.id ?? `gemini_call_${calls.length}`,
            name,
            args: part.functionCall.args ?? {},
            ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
          });
        }
      }
    }
    if (calls.length > 0) yield { type: 'tool_calls', calls };
    yield { type: 'done', usage };
  }
}
