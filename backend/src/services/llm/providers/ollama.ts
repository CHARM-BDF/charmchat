import { Ollama, type Message as OllamaMessage } from 'ollama';
import { v4 as uuidv4 } from 'uuid';
import type { LLMProvider, StreamEvent, ChatMessage, ToolDefinition } from '../types.js';

export class OllamaProvider implements LLMProvider {
  private host: string;

  constructor(host?: string) {
    this.host = host || 'http://localhost:11434';
  }

  async *stream(
    messages: ChatMessage[],
    tools?: ToolDefinition[],
    options?: { model?: string; temperature?: number; maxTokens?: number; toolChoice?: 'auto' | 'none' }
  ): AsyncIterable<StreamEvent> {
    const client = new Ollama({ host: this.host });
    const model = options?.model || 'llama3.2';

    // Convert messages to Ollama format, preserving tool_calls and tool_name so
    // the model remembers which tools it called across iterations.
    const toolNames = new Map<string, string>();
    const ollamaMessages: OllamaMessage[] = messages.map(msg => {
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          toolNames.set(tc.id, tc.name);
        }
        return {
          role: 'assistant',
          content: msg.content,
          tool_calls: msg.toolCalls.map(tc => ({
            function: {
              name: tc.name,
              arguments: tc.arguments,
            },
          })),
        };
      }
      if (msg.role === 'tool') {
        const toolName = msg.toolCallId ? toolNames.get(msg.toolCallId) : undefined;
        return {
          role: 'tool',
          content: msg.content,
          ...(toolName ? { tool_name: toolName } : {}),
        };
      }
      return {
        role: msg.role as 'system' | 'user' | 'assistant' | 'tool',
        content: msg.content,
      };
    });

    // Convert tools to Ollama format (omit when toolChoice is 'none')
    const ollamaTools =
      tools?.length && options?.toolChoice !== 'none'
        ? tools.map(t => ({
            type: 'function' as const,
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          }))
        : undefined;

    try {
      const response = await client.chat({
        model,
        messages: ollamaMessages,
        stream: true,
        ...(ollamaTools ? { tools: ollamaTools } : {}),
        ...(options?.temperature !== undefined
          ? { options: { temperature: options.temperature } }
          : {}),
      });

      for await (const chunk of response) {
        if (chunk.message?.content) {
          yield { type: 'delta', content: chunk.message.content };
        }

        // Handle tool calls if present
        if (chunk.message?.tool_calls) {
          for (const tc of chunk.message.tool_calls) {
            yield {
              type: 'tool_call',
              toolCall: {
                id: `ollama_${uuidv4()}`,
                name: tc.function?.name || '',
                arguments: (tc.function?.arguments || {}) as Record<string, unknown>,
              },
            };
          }
        }

        if (chunk.done) {
          yield {
            type: 'done',
            usage: {
              promptTokens: chunk.prompt_eval_count || 0,
              completionTokens: chunk.eval_count || 0,
            },
          };
        }
      }
    } catch (error) {
      yield { type: 'error', error: String(error) };
    }
  }
}
