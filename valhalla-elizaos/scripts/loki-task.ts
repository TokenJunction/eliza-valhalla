#!/usr/bin/env bun
// All rights reserved, TokenJunction LLC
// scripts/loki-task.ts - run one real Loki task from a terminal
//
//   AGENT_MODEL_DOOR_URL=http://127.0.0.1:3024 \
//   LOKI_AGENT_TOKEN=<token> \
//   bun scripts/loki-task.ts --question "The deploy is fine because /health returns 200."
//
// It prints the door call id, the knowledge.search call id, the provider the
// door chose, and Loki's review. If the door is down it prints the typed
// failure and exits non-zero; nothing falls back to a provider key.

import { runLokiTask } from '../src/loki-task.ts';

function argument(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? '' : (process.argv[index + 1] ?? '');
}

const question =
  argument('question') ||
  process.argv.slice(2).filter((entry) => !entry.startsWith('--')).join(' ') ||
  'The deployment is healthy because GET /health returned 200.';

const result = await runLokiTask(question, { env: process.env });

if (result.ok) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        agent: result.agent,
        call_id: result.callId,
        model: result.model,
        provider: result.provider,
        knowledge_call_id: result.knowledge.callId,
        knowledge_hits: result.knowledge.hits,
        knowledge_sources: result.knowledge.sources,
        recall_sources: result.recall.sources,
        recalled_calls: result.recall.calls,
        bounds: result.bounds,
        trace_url: result.traceUrl,
        review: result.text,
      },
      null,
      2,
    ),
  );
} else {
  console.error(
    JSON.stringify(
      {
        ok: false,
        agent: result.agent,
        code: result.code,
        message: result.message,
        status: result.status,
        knowledge: result.knowledge,
        recall_sources: result.recall.sources,
      },
      null,
      2,
    ),
  );
  process.exit(1);
}
