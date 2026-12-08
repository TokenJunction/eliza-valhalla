// All rights reserved, TokenJunction LLC
// src/memory.ts - what an agent remembers of earlier door calls
//
// The door already writes every call and its outcome. An agent that only sees
// the current message repeats work and forgets its own record, so this module
// reads that record back before a model is asked anything:
//
//   Atlas valos.model_calls   the door's own rows: agent, intent, provider,
//                             model, status, outcome, score, latency
//   Atlas valos.tool_calls    the tool ledger rows written against a call
//   Supabase valos_runs       the run log the door and Odin share
//
// It is read-only by design. The door owns the writes; an agent that wrote its
// own memory would have a second, quieter source of truth. A store that is not
// configured, or that fails, contributes a labelled note and no rows: recall is
// never the reason a task fails.

import { logger } from '@elizaos/core';
import { MongoClient } from 'mongodb';

const DB_NAME = 'valos';
const CALLS = 'model_calls';
const TOOL_CALLS = 'tool_calls';
const CONNECT_TIMEOUT_MS = 4000;
const MAX_ROWS = 20;

type Env = Record<string, string | undefined>;

export type RecalledCall = {
  call_id: string;
  agent: string;
  intent: string;
  provider: string;
  model: string;
  status: string;
  outcome: string;
  score: number | null;
  latency_ms: number | null;
  error_code: string;
  created_at: string;
};

export type RecalledToolCall = {
  call_id: string;
  tool: string;
  ok: boolean;
  source: string;
  at: string;
};

export type RecallResult = {
  agent: string;
  calls: RecalledCall[];
  toolCalls: RecalledToolCall[];
  sources: string[];
  notes: string[];
};

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const raw = text(value);
  return raw;
}

function numberOrNull(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function mapCall(row: Record<string, unknown>): RecalledCall {
  return {
    call_id: text(row.call_id),
    agent: text(row.agent),
    intent: text(row.intent),
    provider: text(row.provider),
    model: text(row.model),
    status: text(row.status),
    outcome: text(row.outcome),
    score: numberOrNull(row.score),
    latency_ms: numberOrNull(row.latency_ms),
    error_code: text(row.error_code),
    created_at: iso(row.created_at),
  };
}

export async function recallFromAtlas(
  agent: string,
  options: { env?: Env; limit?: number } = {},
): Promise<{ calls: RecalledCall[]; toolCalls: RecalledToolCall[]; source: string; note: string }> {
  const env = options.env ?? process.env;
  const limit = Math.min(Math.max(Number(options.limit) || 5, 1), MAX_ROWS);
  const uri = text(env.MONGODB_URI);
  if (!uri) {
    return {
      calls: [],
      toolCalls: [],
      source: 'atlas:not_configured',
      note: 'MONGODB_URI is not set, so Atlas valos.model_calls was not read',
    };
  }
  let client: MongoClient | null = null;
  try {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS });
    const db = client.db(DB_NAME);
    const [calls, toolCalls] = await Promise.all([
      db
        .collection(CALLS)
        .find({ agent })
        .sort({ created_at: -1 })
        .limit(limit)
        .toArray(),
      db
        .collection(TOOL_CALLS)
        .find({ agent })
        .sort({ at: -1 })
        .limit(limit)
        .toArray(),
    ]);
    return {
      calls: calls.map((row) => mapCall(row as Record<string, unknown>)),
      toolCalls: toolCalls.map((row) => ({
        call_id: text(row.call_id),
        tool: text(row.tool),
        ok: row.ok === true,
        source: text(row.source),
        at: iso(row.at),
      })),
      source: 'atlas',
      note: '',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ agent, error: message }, 'Atlas recall failed; continuing without it');
    return {
      calls: [],
      toolCalls: [],
      source: 'atlas:failed',
      note: `Atlas recall failed: ${message}`,
    };
  } finally {
    await client?.close().catch(() => undefined);
  }
}

/**
 * Supabase holds the run log the door and Odin share. It is queried over REST
 * with the server-only service key; the tables have RLS on with no client
 * policy, so this is the only way to read them.
 */
export async function recallFromSupabase(
  agent: string,
  options: { env?: Env; limit?: number; fetch?: typeof fetch } = {},
): Promise<{ calls: RecalledCall[]; source: string; note: string }> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const limit = Math.min(Math.max(Number(options.limit) || 5, 1), MAX_ROWS);
  const url = text(env.SUPABASE_URL).replace(/\/+$/, '');
  const key = text(env.SUPABASE_SERVICE_ROLE_KEY);
  if (!url || !key) {
    return {
      calls: [],
      source: 'supabase:not_configured',
      note: 'SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not set, so valos_runs was not read',
    };
  }
  try {
    const target =
      `${url}/rest/v1/valos_runs?agent_id=eq.${encodeURIComponent(agent)}` +
      `&select=id,agent_id,status,model_tier,error,created_at&order=created_at.desc&limit=${limit}`;
    const response = await fetchImpl(target, {
      headers: {
        apikey: key,
        authorization: `Bearer ${key}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return {
        calls: [],
        source: `supabase:http_${response.status}`,
        note: `valos_runs was not readable (HTTP ${response.status})`,
      };
    }
    const rows = (await response.json()) as Array<Record<string, unknown>>;
    return {
      calls: (Array.isArray(rows) ? rows : []).map((row) => ({
        call_id: text(row.id),
        agent: text(row.agent_id),
        intent: '',
        provider: '',
        model: text(row.model_tier),
        status: text(row.status),
        outcome: '',
        score: null,
        latency_ms: null,
        error_code: text(row.error),
        created_at: iso(row.created_at),
      })),
      source: 'supabase:valos_runs',
      note: '',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      calls: [],
      source: 'supabase:failed',
      note: `Supabase recall failed: ${message}`,
    };
  }
}

/** Both stores, in parallel, merged and newest first. */
export async function recallMemory(
  agent: string,
  options: { env?: Env; limit?: number; fetch?: typeof fetch } = {},
): Promise<RecallResult> {
  const name = text(agent).toLowerCase();
  const [atlas, supabase] = await Promise.all([
    recallFromAtlas(name, options),
    recallFromSupabase(name, options),
  ]);
  const calls = [...atlas.calls, ...supabase.calls]
    .filter((call) => call.call_id)
    .sort((left, right) => (right.created_at || '').localeCompare(left.created_at || ''))
    .slice(0, MAX_ROWS);
  return {
    agent: name,
    calls,
    toolCalls: atlas.toolCalls,
    sources: [atlas.source, supabase.source],
    notes: [atlas.note, supabase.note].filter(Boolean),
  };
}

/** A short, plain transcript of what this agent did before. */
export function recallSummary(recall: RecallResult, limit = 5): string {
  const lines = recall.calls.slice(0, limit).map((call) => {
    const verdict = call.outcome || call.status || 'unknown';
    const model = [call.provider, call.model].filter(Boolean).join('/');
    return `- ${call.created_at || 'undated'} ${call.intent || 'call'} ${model}: ${verdict}${call.error_code ? ` (${call.error_code})` : ''}${call.call_id ? ` [${call.call_id}]` : ''}`;
  });
  if (lines.length === 0) return 'No earlier door calls were found for this agent.';
  const sources = recall.sources.filter(Boolean).join(', ');
  return `Earlier door calls (${sources || 'no source'}):\n${lines.join('\n')}`;
}
