import { bindings, defineConfig, triggers } from 'cf/config';

// Deploys the docs Worker and the static build in ../docs/dist. Targets the
// Flue 3 beta docs (flue-docs-beta) unless `--mode production` is passed.
// It is a separate package so `cf` builds it with Wrangler instead of
// detecting Astro and running `astro build` itself.
export default defineConfig(({ mode }) => {
	const beta = mode !== 'production';
	const host = beta ? 'beta.flueframework.com' : 'flueframework.com';
	return {
		worker: {
			name: beta ? 'flue-docs-beta' : 'flue-docs',
			compatibilityDate: '2026-06-01',
			entrypoint: '../docs/src/worker.ts',
			assets: {
				htmlHandling: 'auto-trailing-slash',
				notFoundHandling: '404-page',
				runWorkerFirst: ['/docs/*/index.md'],
			},
			triggers: [
				triggers.fetch({ pattern: `${host}/docs`, zone: 'flueframework.com' }),
				triggers.fetch({ pattern: `${host}/docs/*`, zone: 'flueframework.com' }),
			],
			env: {
				AI: bindings.ai({}),
				ASSETS: bindings.assets(),
			},
		},
	};
});
