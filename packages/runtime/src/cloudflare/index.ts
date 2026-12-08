/**
 * Public authoring surface of `@flue/runtime/cloudflare`: APIs that user
 * agent modules import on the Cloudflare target.
 *
 * Generated-entry plumbing lives in `./internal.ts`
 * (`@flue/runtime/cloudflare/internal`).
 */
export type { Provider } from '@earendil-works/pi-ai';
export type { FlueDurableObjectIdentity } from './runtime.ts';
export {
	getDurableObjectContainer,
	getDurableObjectIdentity,
	getDurableObjectSql,
} from './runtime.ts';
export type { CloudflareSandboxOptions } from './sandbox.ts';
export { cloudflareSandbox } from './sandbox.ts';
// The Workers AI binding provider. The generated Worker entry imports it
// only when `providers` selects 'cloudflare'; bundlers drop it from every
// other build as long as workers-ai.ts keeps no load-time side effects
// (guarded by @flue/vite's Cloudflare build tests).
export type {
	AiBinding,
	CloudflareBindingProviderOptions,
	CloudflareCacheRetention,
	CloudflareGatewayOptions,
} from './workers-ai.ts';
export { cloudflareBindingProvider } from './workers-ai.ts';
