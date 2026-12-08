// All rights reserved, TokenJunction LLC
// src/door-plugin.ts - one plugin, three agents, one door
//
// Conductor, Odin and Loki are given the same plugin, built for their role. It
// supplies:
//
//   models      every text model goes to POST /api/models/call with that
//               agent's token. There is no provider key in this file and no
//               provider plugin on the character.
//   embeddings  a local, deterministic embedder, so the SQL adapter does not
//               need a provider key either. Recall quality comes from memory.ts
//               (Atlas and Supabase), not from these vectors.
//   providers   VALHALLA_RECALL, the earlier calls and outcomes of this agent.
//   actions     KNOWLEDGE_SEARCH and TOOL_BELT, both through the tool door,
//               both bounded by the agent's step limits.
//
// A door that is down produces one typed line, never a provider call.

import {
  logger,
  ModelType,
  type Action,
  type IAgentRuntime,
  type Plugin,
  type Provider,
} from '@elizaos/core';
import {
  AGENT_BOUNDS,
  createDoorClient,
  doorFailureLine,
  type DoorClient,
  type DoorFailure,
} from './door.ts';
import { recallMemory, recallSummary } from './memory.ts';
import type { ValhallaRoleId } from './character.ts';

type Env = Record<string, string | undefined>;

const TOOL_NAMES = [
  'web.search',
  'knowledge.search',
  'radio.now_playing',
  'radio.channels',
  'radio.search',
  'market.odds',
  'market.kalshi',
  'chain.solana',
] as const;

const MAX_EMBEDDING_CHARS = 8000;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function doorFor(role: ValhallaRoleId, env: Env, fetchImpl?: typeof fetch): DoorClient {
  return createDoorClient({ agent: role, env, fetch: fetchImpl });
}

type GenerateParams = {
  prompt?: string;
  system?: string;
  messages?: Array<{ role?: string; content?: unknown }>;
  maxTokens?: number;
  max_tokens?: number;
  stream?: boolean;
};

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** ElizaOS asks in one of two shapes: a prompt string, or chat messages. */
function toDoorMessages(
  role: ValhallaRoleId,
  runtime: IAgentRuntime,
  params: GenerateParams,
): Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string }> {
  const out: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string }> = [];
  const system = text(params.system) || text(runtime.character?.system);
  if (system) out.push({ role: 'system', content: system });
  if (Array.isArray(params.messages) && params.messages.length > 0) {
    for (const message of params.messages) {
      const role = text(message?.role).toLowerCase();
      const clean = messageText(message?.content);
      if (!clean) continue;
      out.push({
        role:
          role === 'assistant' || role === 'system' || role === 'tool'
            ? (role as 'assistant' | 'system' | 'tool')
            : 'user',
        content: clean,
      });
    }
  }
  if (out.length === 0 || (out.length === 1 && out[0].role === 'system')) {
    const prompt = text(params.prompt);
    if (prompt) out.push({ role: 'user', content: prompt });
  }
  if (out.length === 0) out.push({ role: 'user', content: `${role} was asked to answer with no prompt.` });
  return out;
}

function intentFor(modelType: string): string {
  if (modelType === ModelType.TEXT_REASONING_LARGE || modelType === ModelType.TEXT_REASONING_SMALL) {
    return 'reason';
  }
  if (modelType === ModelType.OBJECT_LARGE || modelType === ModelType.OBJECT_SMALL) return 'fast';
  return 'fast';
}

/**
 * A local, deterministic embedding. It hashes word trigrams into a fixed-width
 * vector, so two texts that share words are near each other. It is not a
 * semantic model and it is not described as one; it exists so the SQL adapter
 * can write memory without any provider key. The width matches
 * EMBEDDING_DIMENSION, which is what the database column is built from.
 */
export function localEmbedding(input: string, dimension = 3072): number[] {
  const vector = new Array<number>(dimension).fill(0);
  const words = text(input).toLowerCase().slice(0, MAX_EMBEDDING_CHARS).split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length === 0) return vector;
  for (let index = 0; index < words.length; index += 1) {
    const gram = [words[index], words[index + 1] || '', words[index + 2] || ''].join(' ');
    let hash = 2166136261;
    for (let cursor = 0; cursor < gram.length; cursor += 1) {
      hash ^= gram.charCodeAt(cursor);
      hash = Math.imul(hash, 16777619);
    }
    const slot = Math.abs(hash) % dimension;
    vector[slot] += hash % 2 === 0 ? 1 : -1;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

function embeddingDimension(runtime: IAgentRuntime): number {
  const configured = Number(runtime.character?.settings?.EMBEDDING_DIMENSION);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 3072;
}

/** How many tool and model calls this task has already made. The door counts
 * for real; this only stops an agent before it is refused. */
const stepCounters = new Map<string, { toolCalls: number; modelCalls: number }>();

function taskCounter(_runtime: IAgentRuntime, role: ValhallaRoleId, taskKey: string) {
  const key = `valhalla:steps:${role}:${taskKey}`;
  return {
    read(): { toolCalls: number; modelCalls: number } {
      const cached = stepCounters.get(key);
      return cached
        ? { toolCalls: Number(cached.toolCalls) || 0, modelCalls: Number(cached.modelCalls) || 0 }
        : { toolCalls: 0, modelCalls: 0 };
    },
    add(kind: 'tool' | 'model'): { toolCalls: number; modelCalls: number } {
      const current = this.read();
      const next = {
        toolCalls: current.toolCalls + (kind === 'tool' ? 1 : 0),
        modelCalls: current.modelCalls + (kind === 'model' ? 1 : 0),
      };
      stepCounters.set(key, next);
      return next;
    },
  };
}

function memoryProvider(role: ValhallaRoleId): Provider {
  return {
    name: 'VALHALLA_RECALL',
    description: 'Earlier door calls and their outcomes for this agent, from Atlas and Supabase',
    position: 1,
    get: async (runtime) => {
      const recall = await recallMemory(role, { env: process.env });
      const summary = recallSummary(recall);
      return {
        text: summary,
        values: {
          recalledCalls: recall.calls.length,
          recallSources: recall.sources.join(','),
        },
        data: {
          calls: recall.calls,
          toolCalls: recall.toolCalls,
          sources: recall.sources,
          notes: recall.notes,
        },
      };
    },
  };
}

function parseToolInvocation(input: string): { tool: string; args: Record<string, unknown> } | null {
  const match = input.match(/tool\s*[=:]\s*([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)/i);
  if (!match) return null;
  const tool = match[1].toLowerCase();
  if (!(TOOL_NAMES as readonly string[]).includes(tool)) return null;
  const argsStart = input.indexOf('{', match.index ?? 0);
  if (argsStart === -1) return { tool, args: {} };
  const argsEnd = input.lastIndexOf('}');
  if (argsEnd <= argsStart) return { tool, args: {} };
  try {
    const parsed = JSON.parse(input.slice(argsStart, argsEnd + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { tool, args: parsed as Record<string, unknown> }
      : { tool, args: {} };
  } catch {
    return { tool, args: {} };
  }
}

function queryFrom(input: string): string {
  const quoted = input.match(/["“]([^"”]{2,200})["”]/);
  if (quoted) return quoted[1].trim();
  const after = input.match(/(?:search|find|look up|recall|knowledge)\s+(?:for\s+)?(.{2,200})/i);
  return (after ? after[1] : input).trim().slice(0, 200);
}

export function createValhallaDoorPlugin(options: {
  role: ValhallaRoleId;
  env?: Env;
  fetch?: typeof fetch;
}): Plugin {
  const role = options.role;
  const env: Env = options.env ?? (process.env as Env);
  const fetchImpl = options.fetch;
  const bounds = AGENT_BOUNDS[role as keyof typeof AGENT_BOUNDS] ?? AGENT_BOUNDS.loki;

  const knowledgeSearch: Action = {
    name: 'KNOWLEDGE_SEARCH',
    similes: ['SEARCH_KNOWLEDGE', 'RECALL_KNOWLEDGE', 'LOOK_UP'],
    description:
      "Search our own stores through the tool door's knowledge.search: Atlas valos collections, Supabase rows and the R2 archive. Results come back fenced as untrusted data.",
    validate: async () => true,
    handler: async (runtime, message) => {
      const input = text(message?.content?.text) || 'knowledge';
      const taskKey = text(message?.roomId) || input.slice(0, 32);
      const counter = taskCounter(runtime, role, taskKey);
      if (counter.read().toolCalls >= bounds.maxToolCalls) {
        return {
          text: `${role} has used its ${bounds.maxToolCalls} tool calls for this task; stopping rather than exceeding its bound.`,
          success: false,
        };
      }
      counter.add('tool');
      const answer = await doorFor(role, env, fetchImpl).callTool('knowledge.search', {
        query: queryFrom(input),
        limit: 5,
      });
      if (answer.ok === false) {
        logger.warn({ role, code: answer.code }, 'knowledge.search did not answer');
        return { text: doorFailureLine(answer, role), success: false, data: { code: answer.code } };
      }
      return {
        text: answer.fenced || 'knowledge.search returned no fenced result.',
        success: true,
        data: { callId: answer.callId, tool: answer.tool, servedFrom: answer.servedFrom },
      };
    },
    examples: [],
  };

  const toolBelt: Action = {
    name: 'TOOL_BELT',
    similes: ['CALL_TOOL', 'USE_TOOL'],
    description: `Call one tool through the door. Say "tool=<name> {...json arguments}". Available: ${TOOL_NAMES.join(', ')}. Bounded to ${bounds.maxToolCalls} tool calls per task.`,
    validate: async (_runtime, message) =>
      parseToolInvocation(text(message?.content?.text)) !== null,
    handler: async (runtime, message) => {
      const input = text(message?.content?.text);
      const invocation = parseToolInvocation(input);
      if (!invocation) {
        return {
          text: `No registered tool was named. Use "tool=<name> {...}", one of: ${TOOL_NAMES.join(', ')}.`,
          success: false,
        };
      }
      const taskKey = text(message?.roomId) || input.slice(0, 32);
      const counter = taskCounter(runtime, role, taskKey);
      if (counter.read().toolCalls >= bounds.maxToolCalls) {
        return {
          text: `${role} has used its ${bounds.maxToolCalls} tool calls for this task; stopping rather than exceeding its bound.`,
          success: false,
        };
      }
      counter.add('tool');
      const answer = await doorFor(role, env, fetchImpl).callTool(invocation.tool, invocation.args);
      if (answer.ok === false) {
        logger.warn({ role, tool: invocation.tool, code: answer.code }, 'tool door call failed');
        return { text: doorFailureLine(answer, role), success: false, data: { code: answer.code } };
      }
      return {
        text: answer.fenced || 'the tool returned no fenced result.',
        success: true,
        data: { callId: answer.callId, tool: answer.tool, servedFrom: answer.servedFrom },
      };
    },
    examples: [],
  };

  return {
    name: `valhalla-door-${role}`,
    description: `The one model door and tool belt for ${role}: no provider key, typed failures, bounded steps`,
    actions: [knowledgeSearch, toolBelt],
    providers: [memoryProvider(role)],
    models: {
      [ModelType.TEXT_SMALL]: async (runtime, params: GenerateParams) => {
        const answer = await doorFor(role, env, fetchImpl).callModel({
          intent: intentFor(ModelType.TEXT_SMALL),
          messages: toDoorMessages(role, runtime, params),
          maxTokens: Number(params?.maxTokens ?? params?.max_tokens) || undefined,
        });
        if (answer.ok === false) return doorFailureLine(answer, role);
        return answer.text;
      },
      [ModelType.TEXT_LARGE]: async (runtime, params: GenerateParams) => {
        const answer = await doorFor(role, env, fetchImpl).callModel({
          intent: intentFor(ModelType.TEXT_LARGE),
          messages: toDoorMessages(role, runtime, params),
          maxTokens: Number(params?.maxTokens ?? params?.max_tokens) || undefined,
        });
        if (answer.ok === false) return doorFailureLine(answer, role);
        return answer.text;
      },
      [ModelType.TEXT_REASONING_SMALL]: async (runtime, params: GenerateParams) => {
        const answer = await doorFor(role, env, fetchImpl).callModel({
          intent: 'reason',
          messages: toDoorMessages(role, runtime, params),
          maxTokens: Number(params?.maxTokens ?? params?.max_tokens) || undefined,
        });
        if (answer.ok === false) return doorFailureLine(answer, role);
        return answer.text;
      },
      [ModelType.TEXT_REASONING_LARGE]: async (runtime, params: GenerateParams) => {
        const answer = await doorFor(role, env, fetchImpl).callModel({
          intent: 'reason',
          messages: toDoorMessages(role, runtime, params),
          maxTokens: Number(params?.maxTokens ?? params?.max_tokens) || undefined,
        });
        if (answer.ok === false) return doorFailureLine(answer, role);
        return answer.text;
      },
      [ModelType.TEXT_COMPLETION]: async (runtime, params: GenerateParams) => {
        const answer = await doorFor(role, env, fetchImpl).callModel({
          intent: 'fast',
          messages: toDoorMessages(role, runtime, params),
          maxTokens: Number(params?.maxTokens ?? params?.max_tokens) || undefined,
        });
        if (answer.ok === false) return doorFailureLine(answer, role);
        return answer.text;
      },
      [ModelType.TEXT_EMBEDDING]: async (runtime, params: unknown) => {
        const input =
          typeof params === 'string'
            ? params
            : text((params as { text?: unknown })?.text) || text((params as { prompt?: unknown })?.prompt);
        return localEmbedding(input, embeddingDimension(runtime));
      },
      [ModelType.OBJECT_SMALL]: async (runtime, params: GenerateParams) => {
        const answer = await doorFor(role, env, fetchImpl).callModel({
          intent: 'fast',
          messages: toDoorMessages(role, runtime, params),
        });
        if (answer.ok === false) {
          throw new Error(doorFailureLine(answer, role));
        }
        try {
          return JSON.parse(answer.text) as Record<string, unknown>;
        } catch {
          return { text: answer.text, call_id: answer.callId };
        }
      },
      [ModelType.OBJECT_LARGE]: async (runtime, params: GenerateParams) => {
        const answer = await doorFor(role, env, fetchImpl).callModel({
          intent: 'reason',
          messages: toDoorMessages(role, runtime, params),
        });
        if (answer.ok === false) {
          throw new Error(doorFailureLine(answer, role));
        }
        try {
          return JSON.parse(answer.text) as Record<string, unknown>;
        } catch {
          return { text: answer.text, call_id: answer.callId };
        }
      },
    },
  };
}

/** The one line an agent prints when its door is down, exported for tests. */
export function describeDoorFailure(failure: DoorFailure, agent: string): string {
  return doorFailureLine(failure, agent);
}

export { TOOL_NAMES };
