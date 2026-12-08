import {
  AgentRuntime,
  logger,
  type IAgentRuntime,
  type Project,
  type ProjectAgent,
} from '@elizaos/core';
// resolvePlugins turns the character's package-name plugin list into plugins.
// The root export map types for @elizaos/core omit it, so import the node entry.
import { resolvePlugins } from '@elizaos/core/node';
import { character, characters, VALHALLA_ROLE_IDS, type ValhallaRoleId } from './character.ts';
import { cerberusPlugin } from './cerberus.ts';
import { valhallaStatusPlugin } from './plugin.ts';
import { solanaMintPlugin } from './solana-mint.ts';
import { aiRoomPlugin } from './ai-room.ts';
import { valkyrieCoderPlugin } from './valkyrie-coder.ts';
import { clerkToolkitPlugin } from './clerk-toolkit.ts';
import { createValhallaDoorPlugin } from './door-plugin.ts';
import {
  registerRuntime,
  setProtectedRoles,
  setRuntimeFactory,
  startIdleSweeper,
} from './runtime-registry.ts';
import { ProjectStarterTestSuite } from './__tests__/e2e/project-starter.e2e.ts';

const initializeAgent =
  (role: ValhallaRoleId, name: string) => async (runtime: IAgentRuntime) => {
    registerRuntime(role, runtime);
    logger.info({ role, agent: name, agentId: runtime.agentId }, 'Valhalla read-only agent initialized');
  };

function createProjectAgent(role: ValhallaRoleId): ProjectAgent {
  const roleCharacter = characters[role];
  // Every agent gets the same door plugin and the same base capabilities. The
  // model roster and the tool rules live on the door, not in this file, so
  // Conductor, Odin and Loki cannot drift apart by plugin list.
  const plugins = [
    createValhallaDoorPlugin({ role }),
    valkyrieCoderPlugin,
    clerkToolkitPlugin,
  ];
  if (role === 'odin') {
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
    ...(role === 'odin' ? { tests: [ProjectStarterTestSuite] } : {}),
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
  // Every character lists its plugins by package name, with plugin-sql first.
  // Passing only the role-specific Plugin objects here skipped that list, so a
  // cold boot came up without a database adapter and without the providers the
  // eager path has. Resolve the character list too, so the on-demand boot
  // builds the same agent the eager boot builds.
  const plugins = await resolvePlugins([
    ...(agent.character.plugins ?? []),
    ...(agent.plugins ?? []),
  ]);
  const runtime = new AgentRuntime({
    character: agent.character,
    plugins,
  });
  await runtime.initialize();
  await agent.init?.(runtime);
  registerRuntime(role, runtime);

  // Agent memory belongs in the network database. Without POSTGRES_URL the SQL
  // plugin falls back to an embedded local database in this instance, which is
  // the in-instance memory this design is trying to move off the box.
  const memoryBackend = process.env.POSTGRES_URL?.trim()
    ? 'network-postgres'
    : 'local-embedded';
  if (memoryBackend === 'local-embedded') {
    logger.warn(
      { role },
      'POSTGRES_URL is not set: this agent keeps its memory in a local embedded database',
    );
  }
  logger.info(
    {
      role,
      agentId: runtime.agentId,
      bootMs: Date.now() - startedAt,
      plugins: plugins.map((plugin) => plugin.name),
      memoryBackend,
    },
    'Valhalla agent booted on demand',
  );
  return runtime;
}

setRuntimeFactory(bootAgent);

// Always-on roles are exempt from eviction: they are the eagerly loaded set, and
// stopping odin would unregister the plugin routes the chat endpoint serves.
setProtectedRoles(alwaysOnRoles);

// Boot-on-use only pays off if idle runtimes are released again. Without this,
// every role ever touched would stay resident for the life of the instance.
startIdleSweeper();

// Exposed so tests can assert the roster without depending on the environment
// that happened to be set when this module was first imported.
export function projectAgentsFor(roles: ValhallaRoleId[] = alwaysOnRoles) {
  return roles.map(createProjectAgent);
}

const project: Project = {
  agents: projectAgentsFor(),
};

export {
  character,
  characters,
  conductorCharacter,
  odinCharacter,
  lokiCharacter,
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
