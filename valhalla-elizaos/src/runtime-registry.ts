import type { IAgentRuntime } from '@elizaos/core';
import type { ValhallaRoleId } from './character.ts';

const runtimes = new Map<ValhallaRoleId, IAgentRuntime>();
const booting = new Map<ValhallaRoleId, Promise<IAgentRuntime>>();

// Agent construction lives in index.ts, so this module stays free of plugin imports.
let boot: ((roleId: ValhallaRoleId) => Promise<IAgentRuntime>) | null = null;

export function setRuntimeFactory(
  factory: (roleId: ValhallaRoleId) => Promise<IAgentRuntime>,
): void {
  boot = factory;
}

export function registerRuntime(roleId: ValhallaRoleId, runtime: IAgentRuntime): void {
  runtimes.set(roleId, runtime);
}

/** Synchronous peek. Diagnostics only: this never starts a boot. */
export function getRuntime(roleId: ValhallaRoleId): IAgentRuntime | null {
  return runtimes.get(roleId) ?? null;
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
  if (resident) return resident;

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
