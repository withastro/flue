import { defineConfig } from 'tsdown';

export default defineConfig({
	entry: [
		'src/index.ts',
		'src/routing.ts',
		'src/config.ts',
		'src/internal.ts',
		'src/cloudflare/index.ts',
		'src/cloudflare/internal.ts',
		'src/node/index.ts',
	],
	format: ['esm'],
	dts: true,
	clean: true,
	deps: { neverBundle: ['vitest'] },
});
