// All rights reserved, TokenJunction LLC
// src/door.ts - the one door client for every Valhalla agent
//
// Conductor, Odin and Loki reach every model and every tool through
// POST /api/models/call and POST /api/models/tools on the Valos API. They hold
// one agent token each and no provider key, and this module never reads one.
//
// A failure is a value, not an exception, and it says which failure it is:
//
//   door_not_configured  no origin or no token for this agent
//   door_unreachable     no answer at all, or a 404 from a host that does not
//                        serve the route yet
//   door_timeout         the door did not answer inside the timeout
//   door_refused         the door answered and refused (401, 403, 400)
//   door_rate_limited    429, with the door's retry hint
//   door_error           the door answered 5xx or with a body we cannot use
//
// Only door_unreachable and door_timeout may be described as "the door is
// down". None of these failures may be answered by calling a provider directly:
// there is no provider key here to call with, and a fallback would bypass the
// quota that just refused the call.

export const DOOR_FAILURE_CODES = [
  'door_not_configured',
  'door_unreachable',
  'door_timeout',
  'door_refused',
  'door_rate_limited',
  'door_error',
] as const;

export type DoorFailureCode = (typeof DOOR_FAILURE_CODES)[number];

export type DoorFailure = {
  ok: false;
  code: DoorFailureCode;
  message: string;
  agent: string;
  status: number;
  retryAfterSeconds?: number;
};

export type DoorUsage = { input: number; output: number; total: number };

export type DoorModelResult = {
  ok: true;
  callId: string;
  text: string;
  provider: string;
  model: string;
  usage: DoorUsage;
  latencyMs: number;
  fallbackUsed: boolean;
  traceUrl: string;
};

export type DoorToolResult = {
  ok: true;
  callId: string;
  tool: string;
  servedFrom: string;
  cached: boolean;
  latencyMs: number;
  fenced: string;
  data: unknown;
  trust: unknown;
};

export type DoorTaskResult = {
  ok: boolean;
  callId: string;
  text: string;
  stopped: string;
  results: unknown[];
  report: unknown;
  raw: unknown;
};

export type DoorModelRequest = {
  intent?: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string }>;
  maxTokens?: number;
  dataClass?: 'public' | 'internal' | 'secret';
  callId?: string;
  parentCallId?: string;
};

/** The step bounds, mirroring config/tools.json on the door. The door is the
 * authority; these numbers let an agent stop before it is refused. */
export const AGENT_BOUNDS = {
  conductor: { maxToolCalls: 6, maxModelCalls: 3 },
  odin: { maxToolCalls: 6, maxModelCalls: 3 },
  thor: { maxToolCalls: 8, maxModelCalls: 4 },
  loki: { maxToolCalls: 4, maxModelCalls: 2 },
} as const;

export type DoorAgentId = keyof typeof AGENT_BOUNDS;

const DEFAULT_TIMEOUT_MS = 45_000;
const TOKEN_MIN_LENGTH = 16;

type Env = Record<string, string | undefined>;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asAgent(value: unknown): DoorAgentId | '' {
  const name = text(value).toLowerCase();
  return name in AGENT_BOUNDS ? (name as DoorAgentId) : '';
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** `<AGENT>_AGENT_TOKEN` wins, then the shared AGENT_TOKENS JSON. */
export function agentToken(agent: string, env: Env = process.env): string {
  const name = text(agent).toLowerCase();
  if (!name) return '';
  const override = text(env[`${name.toUpperCase()}_AGENT_TOKEN`]);
  if (override) return override;
  const raw = text(env.AGENT_TOKENS);
  if (!raw) return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return '';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  const entry = (parsed as Record<string, unknown>)[name];
  const token = typeof entry === 'string' ? text(entry) : text((entry as { token?: unknown })?.token);
  return token.length >= TOKEN_MIN_LENGTH && !/\s/.test(token) ? token : '';
}

/** `<AGENT>_MODEL_DOOR_URL`, then AGENT_MODEL_DOOR_URL. There is deliberately no
 * fallback to AGENT_API_URL: that is this service, not the door. */
export function doorOrigin(agent: string, env: Env = process.env): string {
  const name = text(agent).toLowerCase();
  const perAgent = trimSlash(text(env[`${name.toUpperCase()}_MODEL_DOOR_URL`]));
  if (perAgent) return perAgent;
  return trimSlash(text(env.AGENT_MODEL_DOOR_URL));
}

function usageFrom(value: unknown): DoorUsage {
  const usage = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const input = Number(usage.input);
  const output = Number(usage.output);
  const total = Number(usage.total);
  return {
    input: Number.isFinite(input) ? input : 0,
    output: Number.isFinite(output) ? output : 0,
    total: Number.isFinite(total)乌 ? total : 0,
  };
}

function failure(
  agent: string,
  code: DoorFailureCode,
  status: number,
  message: string,
  retryAfterSeconds?: number,
): DoorFailure {
  return {
    ok: false,
    code,
    status,
    agent,
    message,
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
  };
}

/** The sentence a person sees when the door is down. It names the agent, the
 * origin that did not answer, and states that there is no fallback. */
export function doorDownMessage(agent: string, origin: string, detail: string): string {
  const where = origin || 'an origin that is not configured';
  const name = agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : 'This agent';
  return `${name} cannot answer: the model door at ${where} is not answering (${detail}). ${name} holds no provider key and does not fall back to one.`;
}

export type DoorClient = ReturnType<typeof createDoorClient>;

export function createDoorClient(options: {
  agent: string;
  env?: Env;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): {
  agent: string;
  origin: string;
  configured: boolean;
  bounds: { maxToolCalls: number; maxModelCalls: number };
  callModel: (request: DoorModelRequest) => Promise<DoorModelResult | DoorFailure>;
  callTool: (
    tool: string,
    args?: Record<string, unknown>,
    meta?: { callId?: string; parentCallId?: string },
  ) => Promise<DoorToolResult | DoorFailure>;
  runTask: (request: DoorModelRequest) => Promise<DoorTaskResult | DoorFailure>;
  reportOutcome: (
    callId: string,
    outcome: 'accepted' | 'rejected' | 'failed',
    score?: number,
  ) => Promise<{ ok: boolean; code?: string }>;
} {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const name = asAgent(options.agent);
  const agent = name || text(options.agent).toLowerCase();
  const origin = doorOrigin(agent, env);
  const token = agentToken(agent, env);
  const timeoutMs =
    Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const bounds = name ? AGENT_BOUNDS[name] : { maxToolCalls: 0, maxModelCalls: 0 };

  async function post(
    path: string,
    body: unknown,
    what: string,
  ): Promise<
    | { ok: true; status: number; body: Record<string, unknown> }
    | { ok: false; status: number; failure: DoorFailure }
  > {
    if (!origin) {
      return {
        ok: false,
        status: 0,
        failure: failure(
          agent,
          'door_not_configured',
          0,
          `${agent} has no door origin: set AGENT_MODEL_DOOR_URL (or ${agent.toUpperCase()}_MODEL_DOOR_URL). No provider key is configured or used.`,
        ),
      };
    }
    if (!token) {
      return {
        ok: false,
        status: 0,
        failure: failure(
          agent,
          'door_not_configured',
          0,
          `${agent} has no agent token: set ${agent.toUpperCase()}_AGENT_TOKEN (or an AGENT_TOKENS entry). No provider key is configured or used.`,
        ),
      };
    }

    let response: Response;
    try {
      response = await fetchImpl(`${origin}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut =
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError');
      return {
        ok: false,
        status: 0,
        failure: failure(
          agent,
          timedOut ? 'door_timeout' : 'door_unreachable',
          0,
          doorDownMessage(
            agent,
            origin,
            timedOut ? `no answer in ${timeoutMs}ms` : 'connection failed',
          ),
        ),
      };
    }

    const status = Number(response.status) || 0;
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = await response.text();
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    if (status === 404) {
      return {
        ok: false,
        status,
        failure: failure(
          agent,
          'door_unreachable',
          status,
          doorDownMessage(agent, origin, `404 for ${what}; that deployment does not serve the door yet`),
        ),
      };
    }
    if (status === 401 || status === 403) {
      return {
        ok: false,
        status,
        failure: failure(
          agent,
          'door_refused',
          status,
          `the door refused ${agent}'s token (HTTP ${status}); the task stops here rather than using a provider key`,
        ),
      };
    }
    if (status === 429) {
      const retry = Number(parsed?.retry_after ?? response.headers.get('retry-after'));
      return {
        ok: false,
        status,
        failure: failure(
          agent,
          'door_rate_limited',
          status,
          `the door refused ${what} for ${agent}: its share for today is used up`,
          Number.isFinite(retry) && retry > 0 ? retry : undefined,
        ),
      };
    }
    if (status === 400 || status === 422) {
      const detail = text((parsed?.error as { message?: unknown })?.message) || `HTTP ${status}`;
      return {
        ok: false,
        status,
        failure: failure(agent, 'door_refused', status, `the door rejected ${what}: ${detail}`),
      };
    }
    if (status >= 500) {
      return {
        ok: false,
        status,
        failure: failure(
          agent,
          'door_error',
          status,
          `the door answered ${what} with HTTP ${status}; no provider key is used instead`,
        ),
      };
    }
    if (!response.ok || !parsed) {
      return {
        ok: false,
        status,
        failure: failure(
          agent,
          'door_error',
          status,
          `the door answered ${what} with an unusable body (HTTP ${status})`,
        ),
      };
    }
    if (parsed.error) {
      const detail =
        text((parsed.error as { message?: unknown })?.message) || 'the door returned an error';
      return {
        ok: false,
        status,
        failure: failure(agent, 'door_error', status || 502, detail),
      };
    }
    return { ok: true, status, body: parsed };
  }

  return {
    agent,
    origin,
    configured: Boolean(origin && token),
    bounds,
    async callModel(request) {
      const answer = await post(
        '/api/models/call',
        {
          agent,
          intent: request.intent || 'reason',
          messages: request.messages,
          max_tokens: request.maxTokens,
          data_class: request.dataClass || 'internal',
          call_id: request.callId,
          parent_call_id: request.parentCallId,
        },
        'a model call',
      );
      if (!answer.ok) return answer.failure;
      const body = answer.body;
      const toolCalls = Array.isArray(body.tool_calls) ? body.tool_calls : [];
      return {
        ok: true,
        callId: text(body.call_id),
        text: text(body.text),
        provider: text(body.provider),
        model: text(body.model),
        usage: usageFrom(body.usage),
        latencyMs: Number(body.latency_ms) || 0,
        fallbackUsed: body.fallback_used === true,
        traceUrl: text(body.trace_url),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      } as DoorModelResult;
    },
    async callTool(tool, args, meta) {
      const answer = await post(
        '/api/models/tools',
        {
          agent,
          tool,
          arguments: args || {},
          call_id: meta?.callId,
          parent_call_id: meta?.parentCallId,
        },
        `the ${tool} tool call`,
      );
      if (!answer.ok) return answer.failure;
      const body = answer.body;
      return {
        ok: true,
        callId: text(body.call_id),
        tool: text(body.tool) || tool,
        servedFrom: text(body.served_from),
        cached: body.cached === true,
        latencyMs: Number(body.latency_ms) || 0,
        fenced: text(body.fenced),
        data: body.data ?? null,
        trust: body.trust ?? null,
      };
    },
    async runTask(request) {
      const answer = await post(
        '/api/models/tools/task',
        {
          agent,
          intent: request.intent || 'reason',
          messages: request.messages,
          max_tokens: request.maxTokens,
          data_class: request.dataClass || 'internal',
          call_id: request.callId,
          parent_call_id: request.parentCallId,
        },
        'a bounded task',
      );
      if (!answer.ok) return answer.failure;
      const body = answer.body;
      return {
        ok: body.ok === true,
        callId: text(body.call_id) || text(body.task_id),
        text: text(body.text),
        stopped: text(body.stopped),
        results: Array.isArray(body.results) ? body.results : [],
        report: body.report ?? null,
        raw: body,
      };
    },
    async reportOutcome(callId, outcome, score) {
      const id = text(callId);
      if (!id) return { ok: false, code: 'call_id_required' };
      const answer = await post(
        `/api/models/call/${encodeURIComponent(id)}/outcome`,
        { outcome, ...(score === undefined ? {} : { score }) },
        'an outcome report',
      );
      return answer.ok ? { ok: true } : { ok: false, code: answer.failure.code };
    },
  };
}

/** A door failure as the one line an agent says instead of an answer. */
export function doorFailureLine(result: DoorFailure, agent: string): string {
  return `[${result.code}] ${result.message || doorDownMessage(agent, result.status ? 'the door' : '', 'no detail')}`;
}
