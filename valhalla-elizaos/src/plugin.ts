import {
  ChannelType,
  createUniqueUuid,
  logger,
  type IAgentRuntime,
  type Memory,
  type Plugin,
  type RouteResponse,
} from '@elizaos/core';
import { VALHALLA_ROLE_IDS, resolveCharacterId, type ValhallaRoleId } from './character.ts';
import { beginUse, endUse, ensureRuntime } from './runtime-registry.ts';

type ChatBody = {
  text?: unknown;
  agent?: unknown;
  sessionId?: unknown;
  history?: unknown;
};

type ChatHistoryItem = { role: 'user' | 'assistant'; content: string };

const MAX_TEXT = 4000;
const MAX_HISTORY = 8;

function readHistory(value: unknown): ChatHistoryItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is { role: 'user' | 'assistant'; content: string } => {
      if (!item || typeof item !== 'object') return false;
      const candidate = item as { role?: unknown; content?: unknown };
      return (
        (candidate.role === 'user' || candidate.role === 'assistant') &&
        typeof candidate.content === 'string' &&
        candidate.content.trim().length > 0
      );
    })
    .slice(-MAX_HISTORY)
    .map((item) => ({ role: item.role, content: item.content.slice(0, 500) }));
}

function readSessionKey(body: ChatBody, text: string, history: ChatHistoryItem[]): string {
  const supplied = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (supplied) return supplied.slice(0, 128);
  const firstUser = history.find((item) => item.role === 'user');
  return (firstUser?.content || text).trim().slice(0, 280);
}

type ErrorRecord = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  detail?: unknown;
  hint?: unknown;
  severity?: unknown;
  schema?: unknown;
  table?: unknown;
  column?: unknown;
  constraint?: unknown;
  routine?: unknown;
  cause?: unknown;
};

const DATABASE_ERROR_FIELDS = [
  'code',
  'severity',
  'schema',
  'table',
  'column',
  'constraint',
  'detail',
  'hint',
  'routine',
] as const;

/**
 * Drizzle keeps the SQL it ran in `message` and the driver's error in `cause`,
 * so logging only `message` on a failed boot hides what the database actually
 * objected to. Walk the cause chain once and keep the driver's fields.
 */
function describeBootError(error: unknown): {
  errorChain: string[];
  database?: Record<string, string>;
} {
  const errorChain: string[] = [];
  const database: Record<string, string> = {};
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && !seen.has(current); depth += 1) {
    seen.add(current);
    if (typeof current !== 'object') {
      errorChain.push(String(current));
      break;
    }
    const record = current as ErrorRecord;
    const name = typeof record.name === 'string' ? record.name : 'Error';
    const message = typeof record.message === 'string' ? record.message : String(current);
    const described = DATABASE_ERROR_FIELDS.filter((field) => {
      const value = record[field];
      return value !== undefined && value !== null && value !== '';
    }).map((field) => `${field}=${String(record[field])}`);
    errorChain.push(
      described.length > 0 ? `${name}: ${message} (${described.join(', ')})` : `${name}: ${message}`,
    );
    for (const field of DATABASE_ERROR_FIELDS) {
      const value = record[field];
      if (value !== undefined && value !== null && value !== '') {
        database[field] = String(value);
      }
    }
    current = record.cause;
  }
  return Object.keys(database).length > 0 ? { errorChain, database } : { errorChain };
}

async function handleChat(body: ChatBody, response: RouteResponse) {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) {
    response.status(400).json({ ok: false, error: 'text_required' });
    return;
  }
  if (text.length > MAX_TEXT) {
    response.status(413).json({ ok: false, error: 'text_too_long' });
    return;
  }

  const requested =
    typeof body.agent === 'string' ? body.agent.trim().toLowerCase() : '';
  const role: ValhallaRoleId =
    (VALHALLA_ROLE_IDS as readonly string[]).includes(requested)
      ? (requested as ValhallaRoleId)
      : resolveCharacterId(text);
  let runtime: IAgentRuntime;
  try {
    // Boots the role on first use. Concurrent requests share one boot.
    runtime = await ensureRuntime(role);
  } catch (error) {
    const { errorChain, database } = describeBootError(error);
    logger.error(
      {
        src: 'valhalla-os-chat',
        agent: role,
        error: error instanceof Error ? error.message : String(error),
        errorChain: errorChain.join(' <- '),
        ...(database?.code ? { dbCode: database.code } : {}),
        ...(database?.severity ? { dbSeverity: database.severity } : {}),
        ...(database?.table ? { dbTable: database.table } : {}),
        ...(database?.column ? { dbColumn: database.column } : {}),
        ...(database?.constraint ? { dbConstraint: database.constraint } : {}),
        ...(database?.detail ? { dbDetail: database.detail } : {}),
        ...(database?.hint ? { dbHint: database.hint } : {}),
        ...(database?.routine ? { dbRoutine: database.routine } : {}),
      },
      'Agent failed to boot on demand',
    );
    response.status(503).json({ ok: false, error: 'agent_boot_failed', agent: role });
    return;
  }
  if (!runtime.messageService) {
    response.status(503).json({ ok: false, error: 'model_not_ready', agent: role });
    return;
  }

  const history = readHistory(body.history);
  const sessionKey = readSessionKey(body, text, history);
  const entityId = createUniqueUuid(runtime, `valhalla-os:visitor:${sessionKey}`);
  const roomId = createUniqueUuid(runtime, `valhalla-os:room:${role}:${sessionKey}`);
  const worldId = createUniqueUuid(runtime, `valhalla-os:world:${role}`);

  // Marks the role busy so an idle sweep cannot dispose it mid-answer.
  beginUse(role);
  try {
    const existingRoom = await runtime.getRoom(roomId);
    await runtime.ensureConnection({
      entityId,
      roomId,
      worldId,
      worldName: 'Valhalla OS',
      userName: 'Valhalla OS visitor',
      name: 'Valhalla OS visitor',
      source: 'valhalla-os',
      type: ChannelType.DM,
      channelId: roomId,
      metadata: { valhallaRole: role },
    });

    const context =
      !existingRoom && history.length > 0
        ? `Earlier conversation:\n${history.map((item) => `${item.role}: ${item.content}`).join('\n')}\n\nCurrent user message:\n${text}`
        : text;

    const message: Memory = {
      entityId,
      roomId,
      agentId: runtime.agentId,
      content: { text: context, source: 'valhalla-os' },
      metadata: { type: 'message', source: 'valhalla-os' },
    };

    const result = await runtime.messageService.handleMessage(runtime, message, undefined, {
      timeoutDuration: 45_000,
    });
    const reply =
      typeof result.responseContent?.text === 'string' ? result.responseContent.text.trim() : '';
    if (!reply) {
      response.status(502).json({ ok: false, error: 'empty_model_reply', agent: role });
      return;
    }

    response.status(200).json({
      ok: true,
      reply,
      content: reply,
      agent: role,
      agentName: runtime.character.name,
      provider: 'elizaos',
      mode: 'paper',
    });
  } catch (error) {
    runtime.logger.error(
      { src: 'valhalla-os-chat', agent: role, error: error instanceof Error ? error.message : String(error) },
      'Chat request failed'
    );
    response.status(502).json({ ok: false, error: 'model_request_failed', agent: role });
  } finally {
    endUse(role);
  }
}

export const valhallaStatusPlugin: Plugin = {
  name: 'api',
  description: 'Public Valhalla health and safe role chat bridge',
  routes: [
    {
      name: 'valhalla-chat',
      path: '/valhalla/chat',
      type: 'POST',
      public: true,
      handler: async (request, response) => {
        await handleChat((request as { body?: ChatBody }).body ?? {}, response);
      },
    },
    {
      name: 'valhalla-health',
      path: '/valhalla/health',
      type: 'GET',
      public: true,
      handler: async (_request, response) => {
        response.status(200).json({
          status: 'ok',
          service: 'valhalla-elizaos',
          mode: 'paper',
          capabilities: {
            trading: 'disabled',
            privateKeyStorage: 'disabled',
            socialDispatch: 'disabled',
            vaultActions: 'disabled',
            zeusIdleJobs: 'disabled',
            perUserSandboxProvisioning: 'not_configured',
            codingProposals: 'propose_only',
            codingApproval: 'human_only',
            codingDeploy: 'disabled',
            clerkSkills: 'bundled',
            clerkMcpTools: 'read_only',
            clerkMcpMutations: 'disabled',
          },
        });
      },
    },
  ],
};

export default valhallaStatusPlugin;
