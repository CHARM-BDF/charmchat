import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChatService, getMaxIterations } from './chat.js';
import { TaintKeyProvenanceTracker } from './provenance.js';
import type {
  ChatMessage,
  LLMProvider,
  SSEEvent,
  StreamEvent,
  ToolDefinition,
} from '../types/index.js';
import type { LLMService } from './llm/index.js';
import type { MCPService } from './mcp.js';
import type { StorageService } from './storage.js';

function createMockHarness(
  turns: Array<(messages: ChatMessage[], options?: { toolChoice?: 'auto' | 'none' }) => StreamEvent[]>,
  toolHandler: (name: string, args: Record<string, unknown>) => Promise<unknown>
) {
  let turnIdx = 0;
  const recordedCalls: Array<{
    messages: ChatMessage[];
    tools?: ToolDefinition[];
    options?: { model?: string; toolChoice?: 'auto' | 'none' };
  }> = [];

  const provider: LLMProvider = {
    async *stream(messages, tools, options) {
      recordedCalls.push({
        messages: messages.map(m => ({ ...m })),
        tools,
        options,
      });
      const turn = turns[turnIdx++];
      if (!turn) {
        yield { type: 'delta', content: 'fallback' };
        yield { type: 'done' };
        return;
      }
      for (const ev of turn(messages, options)) {
        yield ev;
      }
    },
  };

  const llmService = {
    createProvider: () => provider,
  } as unknown as LLMService;

  const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const mcpService = {
    getTools: (): ToolDefinition[] => [
      { name: 'pubmed__search', description: 'Search PubMed', inputSchema: { type: 'object' } },
      { name: 'python__execute_python', description: 'Run Python', inputSchema: { type: 'object' } },
    ],
    callTool: async (name: string, args: Record<string, unknown>) => {
      mcpCalls.push({ name, args });
      return toolHandler(name, args);
    },
  } as unknown as MCPService;

  const storage = {
    loadSettings: () => ({ apiKeys: {} }),
  } as unknown as StorageService;

  return {
    chatService: new ChatService(llmService, mcpService, storage),
    recordedCalls,
    mcpCalls,
  };
}

async function collect(gen: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const out: SSEEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe('getMaxIterations', () => {
  it('defaults to 20 and respects override and env', () => {
    const prev = process.env.MAX_ITERATIONS;
    try {
      delete process.env.MAX_ITERATIONS;
      assert.equal(getMaxIterations(), 20);
      assert.equal(getMaxIterations(5), 5);
      process.env.MAX_ITERATIONS = '15';
      assert.equal(getMaxIterations(), 15);
      assert.equal(getMaxIterations(7), 7);
      process.env.MAX_ITERATIONS = 'invalid';
      assert.equal(getMaxIterations(), 20);
    } finally {
      if (prev === undefined) delete process.env.MAX_ITERATIONS;
      else process.env.MAX_ITERATIONS = prev;
    }
  });
});

describe('ChatService smooth max-iterations', () => {
  it('warns before the limit and runs a tool-less synthesis turn instead of erroring', async () => {
    const { chatService, recordedCalls } = createMockHarness(
      [
        // Turn 1: calls tool
        () => [
          { type: 'tool_call', toolCall: { id: 'tc1', name: 'pubmed__search', arguments: { q: 'a' } } },
          { type: 'done' },
        ],
        // Turn 2: calls tool
        () => [
          { type: 'tool_call', toolCall: { id: 'tc2', name: 'pubmed__search', arguments: { q: 'b' } } },
          { type: 'done' },
        ],
        // Turn 3 (maxIterations=3): calls tool
        () => [
          { type: 'tool_call', toolCall: { id: 'tc3', name: 'pubmed__search', arguments: { q: 'c' } } },
          { type: 'done' },
        ],
        // Wrap-up synthesis turn (toolChoice: 'none')
        (_msgs, opts) => {
          assert.equal(opts?.toolChoice, 'none');
          return [
            { type: 'delta', content: 'Synthesized final answer from gathered evidence.' },
            { type: 'done' },
          ];
        },
      ],
      async (_name, args) => ({ content: [{ type: 'text', text: `Paper result for ${args.q}` }] })
    );

    const events = await collect(
      chatService.run([{ role: 'user', content: 'Investigate' }], 'anthropic', { maxIterations: 3 })
    );

    assert.equal(recordedCalls.length, 4);
    // After turn 1 (2 remaining) and turn 2 (1 remaining), budget warning appended to last tool message
    const turn2LastMsg = recordedCalls[1].messages[recordedCalls[1].messages.length - 1];
    assert.match(turn2LastMsg.content, /2 tool-calling turns remaining/);
    const turn3LastMsg = recordedCalls[2].messages[recordedCalls[2].messages.length - 1];
    assert.match(turn3LastMsg.content, /1 tool-calling turn remaining/);
    // Before wrap-up turn, limit reached note appended
    const wrapUpLastMsg = recordedCalls[3].messages[recordedCalls[3].messages.length - 1];
    assert.match(wrapUpLastMsg.content, /Tool call limit \(3 rounds\) reached/);
    assert.equal(recordedCalls[3].options?.toolChoice, 'none');

    // Ends with done, NOT error
    const errorEvents = events.filter(e => e.event === 'error');
    const doneEvents = events.filter(e => e.event === 'done');
    assert.equal(errorEvents.length, 0);
    assert.equal(doneEvents.length, 1);
    assert.equal(doneEvents[0].data.content, 'Synthesized final answer from gathered evidence.');
  });

  it('skips duplicate identical tool calls and instructs model to reuse prior evidence', async () => {
    const { chatService, recordedCalls, mcpCalls } = createMockHarness(
      [
        () => [
          { type: 'tool_call', toolCall: { id: 'tc1', name: 'pubmed__search', arguments: { b: 2, a: 1 } } },
          { type: 'done' },
        ],
        // Exact same args in different key order
        () => [
          { type: 'tool_call', toolCall: { id: 'tc2', name: 'pubmed__search', arguments: { a: 1, b: 2 } } },
          { type: 'done' },
        ],
        () => [
          { type: 'delta', content: 'Done.' },
          { type: 'done' },
        ],
      ],
      async () => ({ content: [{ type: 'text', text: 'PMID:12345678 found.' }] })
    );

    const events = await collect(
      chatService.run([{ role: 'user', content: 'Search' }], 'anthropic', { maxIterations: 5 })
    );

    assert.equal(mcpCalls.length, 1);
    const turn3LastMsg = recordedCalls[2].messages[recordedCalls[2].messages.length - 1];
    assert.match(turn3LastMsg.content, /\[DUPLICATE CALL\]/);
    assert.equal(events.filter(e => e.event === 'done').length, 1);
  });

  it('flags MCP error-prefixed infra failures without minting taint keys and blocks retries', async () => {
    const { chatService, recordedCalls, mcpCalls } = createMockHarness(
      [
        () => [
          { type: 'tool_call', toolCall: { id: 'tc1', name: 'python__execute_python', arguments: { code: 'print(1)' } } },
          { type: 'done' },
        ],
        // Model ignores warning and retries identical call
        () => [
          { type: 'tool_call', toolCall: { id: 'tc2', name: 'python__execute_python', arguments: { code: 'print(1)' } } },
          { type: 'done' },
        ],
        () => [
          { type: 'delta', content: 'Python is unavailable.' },
          { type: 'done' },
        ],
      ],
      async () => ({
        content: [
          {
            type: 'text',
            text: "Execution failed: Error: Docker image 'my-python-mcp' not found.",
          },
        ],
      })
    );

    const events = await collect(
      chatService.run([{ role: 'user', content: 'Run python' }], 'anthropic', { maxIterations: 5 })
    );

    assert.equal(mcpCalls.length, 1);
    const turn2LastMsg = recordedCalls[1].messages[recordedCalls[1].messages.length - 1];
    assert.match(turn2LastMsg.content, /\[TOOL ERROR\]/);
    assert.match(turn2LastMsg.content, /Do not retry/);
    assert.doesNotMatch(turn2LastMsg.content, /\[ev-[0-9a-f]{6}\]/);

    const toolResults = events.filter(e => e.event === 'tool_result');
    assert.equal(toolResults[0].data.isError, true);
  });
});

describe('TaintKeyProvenanceTracker prose empty detection', () => {
  it('treats short prose no-results messages as [NO DATA]', () => {
    const tracker = new TaintKeyProvenanceTracker();
    const r1 = tracker.addEvidence(
      { id: '1', name: 'pubmed__search', arguments: {} },
      'No results found for the given query'
    );
    assert.equal(r1.key, null);
    assert.match(r1.annotatedResult, /^\[NO DATA\]/);

    const r2 = tracker.addEvidence(
      { id: '2', name: 'tooluniverse__search_clinical_trials', arguments: {} },
      'No studies found for the given query parameters. Please examine your input and try different parameters.'
    );
    assert.equal(r2.key, null);
    assert.match(r2.annotatedResult, /^\[NO DATA\]/);

    const r3 = tracker.addEvidence(
      { id: '3', name: 'pubmed__search', arguments: {} },
      'PMID:11322890 — Androgens stimulate TMPRSS2 expression.'
    );
    assert.ok(r3.key?.startsWith('ev-'));
  });
});
