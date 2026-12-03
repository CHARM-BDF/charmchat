import { v4 as uuidv4 } from 'uuid';
import type {
  ChatMessage,
  SSEEvent,
  Artifact,
  ProviderName,
  ToolCall,
} from '../types/index.js';
import { LLMService } from './llm/index.js';
import { MCPService } from './mcp.js';
import { StorageService } from './storage.js';
import { TaintKeyProvenanceTracker, TAINT_KEY_SYSTEM_PROMPT, stripProvenanceBlock } from './provenance.js';
import { isByokMode, isByokProvider, scrubKeys } from './byok.js';

const SYSTEM_PROMPT = `You are a helpful assistant. When you want to show code, diagrams, or rich content, wrap them in artifact tags:

<artifact type="code" title="example.py" language="python">
print("hello")
</artifact>

<artifact type="mermaid" title="Flow diagram">
graph TD
    A --> B
</artifact>

<artifact type="markdown" title="Summary">
# Results
...
</artifact>

Supported types: code, markdown, mermaid, html

When using tools, batch independent tool calls in parallel in a single turn rather than calling them one by one, and stop calling tools once you have enough evidence to answer the user's question.`;

const DEFAULT_MAX_ITERATIONS = 20;

export function getMaxIterations(override?: number): number {
  if (override !== undefined && Number.isInteger(override) && override > 0) {
    return override;
  }
  const envVal = parseInt(process.env.MAX_ITERATIONS || '', 10);
  if (Number.isInteger(envVal) && envVal > 0) {
    return envVal;
  }
  return DEFAULT_MAX_ITERATIONS;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function isInfraToolError(errorText: string): boolean {
  return (
    /docker image .* not found/i.test(errorText) ||
    /failed to run docker/i.test(errorText) ||
    /server not found:/i.test(errorText) ||
    /unknown tool:/i.test(errorText) ||
    /api key (?:is )?(?:missing|required|not (?:set|configured))/i.test(errorText) ||
    /\b(?:econnrefused|enotfound)\b/i.test(errorText)
  );
}

export class ChatService {
  private llmService: LLMService;
  private mcpService: MCPService;
  private storage: StorageService;

  constructor(llmService: LLMService, mcpService: MCPService, storage: StorageService) {
    this.llmService = llmService;
    this.mcpService = mcpService;
    this.storage = storage;
  }

  private *finalizeResponse(
    fullText: string,
    tracker: TaintKeyProvenanceTracker
  ): Generator<SSEEvent> {
    // Verify provenance from the structured <provenance> block
    const provenanceReport = tracker.verifyStructuredClaims(fullText);

    // Strip the <provenance> block from the displayed content
    const displayText = stripProvenanceBlock(fullText);

    // Parse artifacts from the cleaned text
    const artifacts = parseArtifacts(displayText);
    for (const artifact of artifacts) {
      yield {
        event: 'artifact',
        data: {
          id: artifact.id,
          type: artifact.type,
          title: artifact.title,
          content: artifact.content,
          ...(artifact.language ? { language: artifact.language } : {}),
        },
      };
    }

    if (provenanceReport.hasEvidence || provenanceReport.claims.length > 0) {
      yield {
        event: 'provenance',
        data: provenanceReport as unknown as Record<string, unknown>,
      };
    }

    yield {
      event: 'done',
      data: {
        content: displayText,
        artifacts: artifacts.map(a => a.id),
        ...(provenanceReport.hasEvidence || provenanceReport.claims.length > 0
          ? { provenanceReport }
          : {}),
      },
    };
  }

  async *run(
    messages: ChatMessage[],
    provider: ProviderName,
    options?: {
      model?: string;
      blockedServers?: string[];
      blockedTools?: string[];
      apiKey?: string;
      maxIterations?: number;
    }
  ): AsyncGenerator<SSEEvent> {
    let apiKey: string | undefined;
    if (isByokMode() && isByokProvider(provider)) {
      // BYOK: only the per-request key, never storage.
      apiKey = options?.apiKey;
    } else {
      // Default: per-request key overrides storage if provided.
      apiKey = options?.apiKey || this.storage.loadSettings().apiKeys[provider];
    }
    const llmProvider = this.llmService.createProvider(provider, apiKey);
    const tools = this.mcpService.getTools(options?.blockedServers, options?.blockedTools);
    const maxIterations = getMaxIterations(options?.maxIterations);

    const tracker = new TaintKeyProvenanceTracker();

    const allMessages: ChatMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT + TAINT_KEY_SYSTEM_PROMPT },
      ...messages,
    ];

    const seenCalls = new Map<
      string,
      { evidenceKey: string | null; isError: boolean; permanentError: boolean; count: number }
    >();
    const toolErrorCounts = new Map<string, number>();

    let iteration = 0;

    while (iteration < maxIterations) {
      iteration++;
      let fullText = '';
      const pendingToolCalls: ToolCall[] = [];
      let rawContent: unknown[] | undefined;

      for await (const event of llmProvider.stream(
        allMessages,
        tools.length > 0 ? tools : undefined,
        { model: options?.model }
      )) {
        if (event.type === 'delta' && event.content) {
          fullText += event.content;
          yield {
            event: 'delta',
            data: { content: event.content },
          };
        } else if (event.type === 'tool_call' && event.toolCall) {
          pendingToolCalls.push(event.toolCall);
          yield {
            event: 'tool_call',
            data: {
              id: event.toolCall.id,
              name: event.toolCall.name,
              arguments: event.toolCall.arguments,
            },
          };
        } else if (event.type === 'error') {
          yield {
            event: 'error',
            data: { error: scrubKeys(event.error || 'Unknown error') },
          };
          return;
        } else if (event.type === 'done') {
          rawContent = event.rawContent;
        }
      }

      // If no tool calls, we're done
      if (pendingToolCalls.length === 0) {
        yield* this.finalizeResponse(fullText, tracker);
        return;
      }

      // Execute tool calls
      // Add assistant message with tool calls to history
      allMessages.push({
        role: 'assistant',
        content: fullText,
        toolCalls: pendingToolCalls,
        ...(rawContent ? { rawContent } : {}),
      });

      for (const tc of pendingToolCalls) {
        const callKey = `${tc.name}:${stableStringify(tc.arguments)}`;
        const prior = seenCalls.get(callKey);
        if (prior && (!prior.isError || prior.permanentError || prior.count >= 2)) {
          const dupMsg = prior.evidenceKey
            ? `[DUPLICATE CALL] You already ran "${tc.name}" with these exact arguments earlier (see [${prior.evidenceKey}]). Reuse the previous result instead of repeating identical calls.`
            : `[DUPLICATE CALL] You already ran "${tc.name}" with these exact arguments and it returned ${prior.isError ? 'an error' : 'no data'}. Do not retry identical arguments; move on or synthesize your answer.`;
          yield {
            event: 'tool_result',
            data: {
              toolCallId: tc.id,
              name: tc.name,
              result: dupMsg,
              isError: prior.isError || undefined,
            },
          };
          allMessages.push({
            role: 'tool',
            content: dupMsg,
            toolCallId: tc.id,
          });
          continue;
        }

        const traceStartTime = Date.now();
        try {
          const result = await this.mcpService.callTool(tc.name, tc.arguments) as {
            content?: { type: string; text?: string; data?: string; mimeType?: string; isError?: boolean }[];
            artifacts?: { type: string; title: string; content: unknown }[];
            isError?: boolean;
          };

          // Extract text and images from MCP content blocks
          let textParts: string[] = [];
          const images: { data: string; mimeType: string }[] = [];

          if (result?.content && Array.isArray(result.content)) {
            for (const block of result.content) {
              if (block.type === 'text' && block.text) {
                textParts.push(block.text);
              } else if (block.type === 'image' && block.data && block.mimeType) {
                images.push({ data: block.data, mimeType: block.mimeType });
              }
            }
          } else {
            textParts.push(typeof result === 'string' ? result : JSON.stringify(result));
          }

          const resultStr = textParts.join('\n');

          // Detect MCP-flagged or error-prefixed tool failures so we don't mint
          // bogus taint keys or let the model loop on broken tools
          let isToolError =
            result?.isError === true ||
            (Array.isArray(result?.content) && result.content.some(b => b.isError === true));

          if (!isToolError && typeof resultStr === 'string') {
            const lower = resultStr.trimStart().toLowerCase();
            if (
              lower.startsWith('error:') ||
              lower.startsWith('error calling') ||
              lower.startsWith('execution failed:')
            ) {
              isToolError = true;
            }
          }

          if (isToolError) {
            const errCount = (toolErrorCounts.get(tc.name) || 0) + 1;
            toolErrorCounts.set(tc.name, errCount);
            const permanent = isInfraToolError(resultStr) || errCount >= 2;
            seenCalls.set(callKey, {
              evidenceKey: null,
              isError: true,
              permanentError: permanent,
              count: (prior?.count || 0) + 1,
            });

            const llmError = permanent
              ? `[TOOL ERROR] ${resultStr}\nDo not retry "${tc.name}" — it is unavailable or repeatedly failing. Continue with other tools or note the limitation in your answer.`
              : `[TOOL ERROR] ${resultStr}`;

            yield {
              event: 'tool_result',
              data: {
                toolCallId: tc.id,
                name: tc.name,
                result: resultStr,
                isError: true,
              },
            };

            allMessages.push({
              role: 'tool',
              content: llmError,
              toolCallId: tc.id,
            });
            continue;
          }

          // Send images as artifacts to the frontend
          for (const img of images) {
            const artifactId = uuidv4();
            yield {
              event: 'artifact',
              data: {
                id: artifactId,
                type: 'image',
                title: `Output from ${tc.name.split('__').pop() || tc.name}`,
                content: `data:${img.mimeType};base64,${img.data}`,
              },
            };
          }

          // Forward MCP tool artifacts to the frontend
          if (result?.artifacts && Array.isArray(result.artifacts)) {
            for (const art of result.artifacts) {
              const artifactId = uuidv4();
              yield {
                event: 'artifact',
                data: {
                  id: artifactId,
                  type: art.type,
                  title: art.title,
                  content: typeof art.content === 'string' ? art.content : JSON.stringify(art.content),
                },
              };
            }
          }

          // Taint the result with an evidence key for provenance tracking
          const { key: evidenceKey, annotatedResult } = tracker.addEvidence(tc, resultStr);
          seenCalls.set(callKey, {
            evidenceKey,
            isError: false,
            permanentError: false,
            count: (prior?.count || 0) + 1,
          });

          // Frontend sees the original unkeyed result
          yield {
            event: 'tool_result',
            data: {
              toolCallId: tc.id,
              name: tc.name,
              result: resultStr,
            },
          };

          yield {
            event: 'trace_entry',
            data: {
              id: uuidv4(),
              tool: tc.name,
              args: tc.arguments,
              result: resultStr,
              timestamp: new Date(traceStartTime).toISOString(),
              durationMs: Date.now() - traceStartTime,
              evidenceKey,
            },
          };

          // LLM sees the taint-keyed result
          allMessages.push({
            role: 'tool',
            content: annotatedResult,
            toolCallId: tc.id,
          });
        } catch (err) {
          const errorStr = `Error calling tool ${tc.name}: ${String(err)}`;
          const errCount = (toolErrorCounts.get(tc.name) || 0) + 1;
          toolErrorCounts.set(tc.name, errCount);
          const permanent = isInfraToolError(errorStr) || errCount >= 2;
          seenCalls.set(callKey, {
            evidenceKey: null,
            isError: true,
            permanentError: permanent,
            count: (prior?.count || 0) + 1,
          });

          const llmError = permanent
            ? `${errorStr}\nDo not retry "${tc.name}" — it is unavailable or repeatedly failing. Continue with other tools or note the limitation in your answer.`
            : errorStr;

          yield {
            event: 'tool_result',
            data: {
              toolCallId: tc.id,
              name: tc.name,
              result: errorStr,
              isError: true,
            },
          };

          allMessages.push({
            role: 'tool',
            content: llmError,
            toolCallId: tc.id,
          });
        }
      }

      // Append budget awareness to the last tool result so we preserve strict
      // assistant/tool message alternation across all providers.
      const lastMsg = allMessages[allMessages.length - 1];
      const remainingToolTurns = maxIterations - iteration;
      if (lastMsg?.role === 'tool') {
        if (remainingToolTurns > 0 && remainingToolTurns <= 2) {
          const turnsLabel =
            remainingToolTurns === 1
              ? '1 tool-calling turn remaining'
              : `${remainingToolTurns} tool-calling turns remaining`;
          lastMsg.content +=
            `\n\n[System note: You have ${turnsLabel} before tool calls are disabled. ` +
            `Batch any essential remaining queries together or provide your final answer now.]`;
        } else if (remainingToolTurns === 0) {
          lastMsg.content +=
            `\n\n[System note: Tool call limit (${maxIterations} rounds) reached. Do not call any more tools. ` +
            `Synthesize your final answer now from the evidence already gathered, clearly noting any gaps or tools that failed.]`;
        }
      }

      // Continue the loop to get more LLM output
    }

    // Tool-calling budget exhausted: run one final synthesis turn with tools disabled
    // so the user still receives an answer from the evidence already collected.
    let finalText = '';
    for await (const event of llmProvider.stream(
      allMessages,
      tools.length > 0 ? tools : undefined,
      { model: options?.model, toolChoice: 'none' }
    )) {
      if (event.type === 'delta' && event.content) {
        finalText += event.content;
        yield {
          event: 'delta',
          data: { content: event.content },
        };
      } else if (event.type === 'error') {
        yield {
          event: 'error',
          data: { error: scrubKeys(event.error || 'Unknown error') },
        };
        return;
      }
    }

    if (finalText.trim().length > 0) {
      yield* this.finalizeResponse(finalText, tracker);
      return;
    }

    // Fallback if the wrap-up synthesis produced no text
    yield {
      event: 'error',
      data: { error: 'Maximum tool call iterations reached' },
    };
  }
}

function parseArtifacts(text: string): Artifact[] {
  const artifacts: Artifact[] = [];
  const regex = /<artifact\s+type="([^"]+)"\s+title="([^"]*)"(?:\s+language="([^"]*)")?\s*>([\s\S]*?)<\/artifact>/g;

  let match;
  while ((match = regex.exec(text)) !== null) {
    artifacts.push({
      id: uuidv4(),
      type: match[1],
      title: match[2],
      content: match[4].trim(),
      ...(match[3] ? { language: match[3] } : {}),
    });
  }

  return artifacts;
}
