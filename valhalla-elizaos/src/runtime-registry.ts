import { logger, type IAgentRuntime } from '@elizaos/core';
import type { ValhallaRoleId } from './character.ts';

type Resident = {
  runtime: IAgentRuntime;
  lastUsedAt: number;
  inFlight: number;
};

const runtimes = new Map<ValhallaRoleId, Resident>();
const booting = new Map<ValhallaRoleId, Promise<IAgentRuntime>>();

// Always-on roles stay resident. Evicting one would tear down the plugin routes
// it registered (the chat endpoint itself lives on zeus), so they are exempt.
const protectedRoles = new Set<ValhallaRoleId>();

// Agent construction lives in index.ts, so this module stays free of plugin imports.
let boot: ((roleId: ValhallaRoleId) => Promise<IAgentRuntime>) | null = null;

const DEFAULT_IDLE_MS = 15 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;

/** Read on every sweep so VALHALLA_RUNTIME_IDLE_MS can be changed in a test. */
function readIdleMs(): number {
  const raw = Number(process.env.VALHALLA_RUNTIME_IDLE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_IDLE_MS;
}

export function setRuntimeFactory(
  factory: (roleId: ValhallaRoleId) => Promise<IAgentRuntime>,
): void {
  boot = factory;
}

/** Roles that must never be evicted: they are the eagerly booted set. */
export function setProtectedRoles(roleIds: ValhallaRoleId[]): void {
  protectedRoles.clear();
  for (const roleId of roleIds) protectedRoles.add(roleId);
}

export function registerRuntime(roleId: ValhallaRoleId, runtime: IAgentRuntime): void {
  const existing = runtimes.get(roleId);
  runtimes.set(roleId, {
    runtime,
    lastUsedAt: existing?.lastUsedAt ?? Date.now(),
    inFlight: existing?.inFlight ?? 0,
  });
}

/** Synchronous peek. Diagnostics only: this never starts a boot. */
export function getRuntime(roleId: ValhallaRoleId): IAgentRuntime | null {
  return runtimes.get(roleId)?.runtime ?? null;
}

export function registeredRoles(): ValhallaRoleId[] {
  return [...runtimes.keys()];
}

export function isBooting(roleId: ValhallaRoleId): boolean {
  return booting.has(roleId);
}

/**
 * Return the role's runtime, booting it on first use.
 *
 * Concurrent callers for the same role share one boot. Without that, two cold
 * requests arriving together would each build a runtime, which costs exactly
 * the memory this design exists to save.
 */
export async function ensureRuntime(roleId: ValhallaRoleId): Promise<IAgentRuntime> {
  const resident = runtimes.get(roleId);
  if (resident) {
    resident.lastUsedAt = Date.now();
    return resident.runtime;
  }

  const pending = booting.get(roleId);
  if (pending) return pending;

  if (!boot) {
    throw new Error('runtime factory not set - call setRuntimeFactory() during boot');
  }

  const factory = boot;
  const attempt = factory(roleId)
    .then((runtime) => {
      registerRuntime(roleId, runtime);
      return runtime;
    })
    .finally(() => {
      booting.delete(roleId);
    });

  booting.set(roleId, attempt);
  return attempt;
}

/**
 * Mark a role as serving a request, so a sweep cannot dispose it mid-answer.
 * Pair every beginUse() with endUse() in a finally block.
 */
export function beginUse(roleId: ValhallaRoleId): void {
  const entry = runtimes.get(roleId);
  if (!entry) return;
  entry.inFlight += 1;
  entry.lastUsedAt = Date.now();
}

export function endUse(roleId: ValhallaRoleId): void {
  const entry = runtimes.get(roleId);
  if (!entry) return;
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  entry.lastUsedAt = Date.now();
}

/**
 * Dispose every unprotected runtime that has gone unused for longer than the
 * idle window. Returns the roles evicted, so a caller (or a test) can observe it.
 *
 * Disposal is best-effort: a runtime whose stop() throws is still dropped from
 * the registry, because keeping a half-stopped runtime resident is worse.
 */
export async function evictIdleRuntimes(now: number = Date.now()): Promise<ValhallaRoleId[]> {
  const idleMs = readIdleMs();
  if (idleMs <= 0) return [];

  const evicted: ValhallaRoleId[] = [];
  for (const [roleId, entry] of [...runtimes.entries()]) {
    if (protectedRoles.has(roleId)) continue;
    if (entry.inFlight > 0) continue;
    if (booting.has(roleId)) continue;

    const idleForMs = now - entry.lastUsedAt;
    if (idleForMs < idleMs) continue;

    runtimes.delete(roleId);
    evicted.push(roleId);

    const stop = (entry.runtime as unknown as { stop?: () => Promise<unknown> | unknown }).stop;
    if (typeof stop === 'function') {
      try {
        await stop.call(entry.runtime);
      } catch (error) {
        logger.warn(
          { role: roleId, error: error instanceof Error ? error.message : String(error) },
          'Evicted runtime threw on stop(); dropped from registry anyway',
        );
      }
    }

    logger.info(
      {
        role: roleId,
        idleMs: idleForMs,
        residentRoles: [...runtimes.keys()],
        heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      },
      'Evicted idle agent runtime',
    );
  }

  return evicted;
}

/**
 * Sweep in the background. unref() keeps the timer from holding the process
 * open during CLI runs and tests.
 */
export function startIdleSweeper(everyMs: number = SWEEP_EVERY_MS): () => void {
  const timer = setInterval(() => {
    void evictIdleRuntimes().catch((error: unknown) => {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'Idle runtime sweep failed',
      );
    });
  }, everyMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  logger.info(
    { idleMs: readIdleMs(), sweepEveryMs: everyMs, protectedRoles: [...protectedRoles] },
    'Idle agent runtime eviction enabled',
  );

  return () => clearInterval(timer);
}
