/**
 * Internal runtime helpers consumed by the generated server entry point.
 *
 * This subpath is NOT part of the public API. It exists so the build
 * plugins can emit stable bare-specifier imports that resolve through normal
 * package-exports resolution at both build time and runtime, for both
 * workspace-linked and published-npm installs.
 *
 * User agent code should never import from here.
 */
import { configureErrorRendering } from './errors.ts';
import { clearFlueRuntime } from './instance-http.ts';
import { resetProvidersForTests } from './model.ts';
import { resetReportHandlerForTests } from './report.ts';

export { configureErrorRendering, RuntimeUnavailableError, toHttpResponse } from './errors.ts';
// Agent names and the agent set, consumed by the generated bootstraps (the
// scanned `'use agent'` set), the agent scan, and the CLI.
export type { FlueAgentRegistration } from './identity.ts';
export { AGENT_NAME_PATTERN, registerFlueAgents } from './identity.ts';
export type { FlueRuntime } from './instance-http.ts';
// `configureFlueRuntime` seeds the module-scoped config that mounted
// agent-router handlers read at request time. Called once per generated entry,
// before the listener takes traffic.
export { configureFlueRuntime, generateInstanceId } from './instance-http.ts';
export { hasProvider, registerBuiltinProviderModule, registerDefaultProviders } from './model.ts';
// The Node runtime assembly `start()` and the CLI's `flue run` build on:
// registration → instance storages → runtime seed.
export type { AssembledNodeAgentRuntime } from './node/runtime.ts';
export { assembleNodeAgentRuntime } from './node/runtime.ts';
export { createSkillReference, parseSkillMarkdown } from './skill.ts';
export type { PackagedSkillDirectory } from './types.ts';

/**
 * Reset the provider registry (and its dynamic-model warning), the
 * `onReport()` handler, the configured runtime (and with it the agent set),
 * and error rendering mode to their boot state. Test-only.
 */
export function resetRuntimeForTests(): void {
	resetProvidersForTests();
	resetReportHandlerForTests();
	clearFlueRuntime();
	configureErrorRendering({ devMode: false });
}
