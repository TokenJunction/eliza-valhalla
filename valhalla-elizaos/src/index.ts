import {
  AgentRuntime,
  logger,
  type IAgentRuntime,
  type Project,
  type ProjectAgent,
} from '@elizaos/core';
import { character, characters, VALHALLA_ROLE_IDS, type ValhallaRoleId } from './character.ts';
import { cerberusPlugin } from './cerberus.ts';
import { valhallaStatusPlugin } from './plugin.ts';
import { solanaMintPlugin } from './solana-mint.ts';
import { aiRoomPlugin } from './ai-room.ts';
import { valkyrieCoderPlugin } from './valkyrie-coder.ts';
import { clerkToolkitPlugin } from './clerk-toolkit.ts';
import { registerRuntime, setRuntimeFactory } from './runtime-registry.ts';
import { ProjectStarterTestSuite } from './__tests__/e2e/project-starter.e2e.ts';

const initializeAgent =
  (role: ValhallaRoleId, name: string) => async (runtime: IAgentRuntime) => {
    registerRuntime(role, runtime);
    logger.info({ role, agent: name, agentId: runtime.agentId }, 'Valhalla read-only agent initialized');
  };

function createProjectAgent(role: ValhallaRoleId): ProjectAgent {
  const roleCharacter = characters[role];
  const plugins = [valkyrieCoderPlugin, clerkToolkitPlugin];
  if (role === 'zeus') {
    plugins.push(valhallaStatusPlugin, solanaMintPlugin, aiRoomPlugin);
  } else if (role === 'cerberus') {
    plugins.push(cerberusPlugin, solanaMintPlugin);
  } else if (role === 'gorgo') {
    plugins.push(solanaMintPlugin);
  }
  return {
    character: roleCharacter,
    init: initializeAgent(role, roleCharacter.name),
    plugins,
    ...(role === 'zeus' ? { tests: [ProjectStarterTestSuite] } : {}),
  };
}

/**
 * Roles booted eagerly at startup; every other role boots on first use.
 *
 * Each resident role is a full AgentRuntime with its own SQL adapter, plugin
 * set and embedding configuration. Seventeen of those do not fit in a 512 MB
 * instance, so the default here is to keep none of them resident.
 */
const alwaysOnRoles: ValhallaRoleId[] = [
  ...new Set(
    (process.env.VALHALLA_ALWAYS_ON_ROLES ?? '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter((value): value is ValhallaRoleId =>
        (VALHALLA_ROLE_IDS as readonly string[]).includes(value),
      ),
  ),
];

/**
 * Build and start the same agent the eager path builds, but on demand.
 *
 * Reusing createProjectAgent keeps both paths identical apart from timing, and
 * init() is still what registers the role in the runtime registry.
 */
async function bootAgent(role: ValhallaRoleId): Promise<IAgentRuntime> {
  const agent = createProjectAgent(role);
  const startedAt = Date.now();
  const runtime = new AgentRuntime({
    character: agent.character,
    plugins: agent.plugins,
  });
  await runtime.initialize();
  await agent.init?.(runtime);
  registerRuntime(role, runtime);
  logger.info(
    { role, agentId: runtime.agentId, bootMs: Date.now() - startedAt },
    'Valhalla agent booted on demand',
  );
  return runtime;
}

setRuntimeFactory(bootAgent);

const project: Project = {
  agents: alwaysOnRoles.map(createProjectAgent),
};

export {
  character,
  characters,
  conductorCharacter,
  odinCharacter,
  wrenCharacter,
  valkyrieCharacter,
  sentinelCharacter,
  forgeCharacter,
  gorgoCharacter,
  cerberusCharacter,
  ahtiCharacter,
  hermodCharacter,
  nornsCharacter,
  gwenCharacter,
  merlinCharacter,
  characterRoster,
  resolveCharacterId,
  VALHALLA_ROLE_IDS,
  type ValhallaRoleId,
} from './character.ts';

export default project;
