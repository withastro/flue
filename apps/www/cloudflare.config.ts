import { defineConfig } from 'cf/config';

// Deploys the Flue 3 beta site (flue-www-beta) unless `--mode production` is passed.
export default defineConfig(({ mode }) => {
	const beta = mode !== 'production';
	return {
		worker: {
			name: beta ? 'flue-www-beta' : 'flue-www',
			compatibilityDate: '2026-06-01',
			previewUrls: true,
			assets: {
				htmlHandling: 'auto-trailing-slash',
				notFoundHandling: '404-page',
			},
			domains: [beta ? 'beta.flueframework.com' : 'flueframework.com'],
		},
	};
});
