export interface EcosystemItem {
	name: string;
	href: string;
	icon?: string;
	mark?: string;
	brand?: 'daytona' | 'e2b' | 'modal';
	background: string;
	iconClass?: string;
	keywords?: string;
	sortName?: string;
	homepageRank?: number;
}

function sortEcosystemItems(a: EcosystemItem, b: EcosystemItem): number {
	return (a.sortName ?? a.name).localeCompare(b.sortName ?? b.name);
}

function sortEcosystemItemsLogoFirst(a: EcosystemItem, b: EcosystemItem): number {
	const aHasLogo = Boolean(a.icon ?? a.brand ?? a.mark);
	const bHasLogo = Boolean(b.icon ?? b.brand ?? b.mark);
	if (aHasLogo !== bHasLogo) return aHasLogo ? -1 : 1;
	return sortEcosystemItems(a, b);
}

export const channels: EcosystemItem[] = [
	{
		name: 'Discord',
		href: '/docs/ecosystem/channels/discord/',
		icon: 'https://svgl.app/library/discord.svg',
		background: '#5865f2',
		iconClass: 'monochrome-white',
		homepageRank: 19,
	},
	{
		name: 'Facebook',
		href: '/docs/ecosystem/channels/messenger/',
		mark: 'messenger',
		background: '#ffffff',
		keywords: 'messenger',
	},
	{
		name: 'GitHub',
		href: '/docs/ecosystem/channels/github/',
		icon: 'https://svgl.app/library/github_light.svg',
		background: '#181717',
		iconClass: 'monochrome-white',
		homepageRank: 14,
	},
	{
		name: 'Google Chat',
		href: '/docs/ecosystem/channels/google-chat/',
		icon: 'https://svgl.app/library/google-chat.svg',
		background: '#ffffff',
	},
	{
		name: 'Intercom',
		href: '/docs/ecosystem/channels/intercom/',
		mark: 'intercom',
		background: '#286efa',
	},
	{
		name: 'Linear',
		href: '/docs/ecosystem/channels/linear/',
		icon: 'https://svgl.app/library/linear.svg',
		background: '#181717',
		iconClass: 'monochrome-white',
	},
	{
		name: 'Microsoft Teams',
		href: '/docs/ecosystem/channels/teams/',
		icon: 'https://svgl.app/library/microsoft-teams.svg',
		background: '#ffffff',
	},
	{
		name: 'Notion',
		href: '/docs/ecosystem/channels/notion/',
		icon: 'https://svgl.app/library/notion.svg',
		background: '#ffffff',
		homepageRank: 16,
	},
	{
		name: 'Resend',
		href: '/docs/ecosystem/channels/resend/',
		icon: 'https://svgl.app/library/resend-icon-white.svg',
		background: '#181717',
	},
	{
		name: 'Salesforce',
		href: '/docs/ecosystem/channels/salesforce-marketing-cloud/',
		icon: 'https://svgl.app/library/salesforce.svg',
		background: '#ffffff',
		keywords: 'salesforce marketing cloud sfmc',
	},
	{
		name: 'Shopify',
		href: '/docs/ecosystem/channels/shopify/',
		icon: 'https://svgl.app/library/shopify.svg',
		background: '#ffffff',
		homepageRank: 3,
	},
	{
		name: 'Slack',
		href: '/docs/ecosystem/channels/slack/',
		icon: 'https://svgl.app/library/slack.svg',
		background: '#ffffff',
		homepageRank: 7,
	},
	{
		name: 'Stripe',
		href: '/docs/ecosystem/channels/stripe/',
		icon: 'https://svgl.app/library/stripe.svg',
		background: '#635bff',
		iconClass: 'monochrome-white',
		homepageRank: 8,
	},
	{
		name: 'Telegram',
		href: '/docs/ecosystem/channels/telegram/',
		icon: 'https://svgl.app/library/telegram.svg',
		background: '#ffffff',
		homepageRank: 10,
	},
	{
		name: 'Twilio',
		href: '/docs/ecosystem/channels/twilio/',
		icon: 'https://svgl.app/library/twilio.svg',
		background: '#f22f46',
		iconClass: 'monochrome-white',
	},
	{
		name: 'WhatsApp',
		href: '/docs/ecosystem/channels/whatsapp/',
		icon: 'https://svgl.app/library/whatsapp-icon.svg',
		background: '#25d366',
		iconClass: 'monochrome-white',
		homepageRank: 6,
	},
	{
		name: 'Zendesk',
		href: '/docs/ecosystem/channels/zendesk/',
		mark: 'zendesk',
		background: '#ffffff',
	},
].sort(sortEcosystemItems);

export const deploy: EcosystemItem[] = [
	{
		name: 'AWS',
		href: '/docs/ecosystem/deploy/aws/',
		icon: 'https://svgl.app/library/aws_dark.svg',
		background: '#181717',
		keywords: 'ecs express fargate ec2 cloud',
		homepageRank: 2,
	},
	{
		name: 'Cloudflare',
		href: '/docs/ecosystem/deploy/cloudflare/',
		icon: 'https://svgl.app/library/cloudflare.svg',
		background: '#ffffff',
		keywords: 'workers',
		homepageRank: 1,
	},
	{
		name: 'Docker',
		href: '/docs/ecosystem/deploy/docker/',
		icon: 'https://svgl.app/library/docker.svg',
		background: '#ffffff',
		keywords: 'container image',
		homepageRank: 12,
	},
	{
		name: 'Fly.io',
		href: '/docs/ecosystem/deploy/fly/',
		icon: 'https://svgl.app/library/fly.svg',
		background: '#ffffff',
		keywords: 'hosting machines container',
		homepageRank: 13,
	},
	{
		name: 'GitHub Actions',
		href: '/docs/ecosystem/deploy/github-actions/',
		icon: 'https://svgl.app/library/github_light.svg',
		background: '#181717',
		iconClass: 'monochrome-white',
		keywords: 'ci cd',
	},
	{
		name: 'GitLab CI/CD',
		href: '/docs/ecosystem/deploy/gitlab-ci/',
		icon: 'https://svgl.app/library/gitlab.svg',
		background: '#ffffff',
		keywords: 'ci cd',
		homepageRank: 15,
	},
	{
		name: 'Node.js',
		href: '/docs/ecosystem/deploy/node/',
		icon: 'https://svgl.app/library/nodejs.svg',
		background: '#ffffff',
		keywords: 'node hosting server',
		homepageRank: 5,
	},
	{
		name: 'Railway',
		href: '/docs/ecosystem/deploy/railway/',
		icon: 'https://svgl.app/library/railway.svg',
		background: '#181717',
		iconClass: 'invert',
		keywords: 'hosting node container',
		homepageRank: 11,
	},
	{
		name: 'Render',
		href: '/docs/ecosystem/deploy/render/',
		icon: 'https://svgl.app/library/render_black.svg',
		background: '#ffffff',
		iconClass: 'ecosystem-logo-large',
		keywords: 'hosting node',
		homepageRank: 18,
	},
	{
		name: 'SST',
		href: '/docs/ecosystem/deploy/sst/',
		icon: 'https://svgl.app/library/sst.svg',
		background: '#ffffff',
		keywords: 'iac infrastructure aws fargate',
	},
].sort(sortEcosystemItems);

export const sandboxes: EcosystemItem[] = [
	{ name: 'boxd', href: '/docs/ecosystem/sandboxes/boxd/', background: '#2563eb' },
	{
		name: 'Cloudflare Sandbox',
		href: '/docs/ecosystem/sandboxes/cloudflare/',
		icon: 'https://svgl.app/library/cloudflare.svg',
		background: '#ffffff',
	},
	{
		name: 'Daytona',
		href: '/docs/ecosystem/sandboxes/daytona/',
		brand: 'daytona',
		background: '#181717',
		homepageRank: 9,
	},
	{
		name: 'E2B',
		href: '/docs/ecosystem/sandboxes/e2b/',
		brand: 'e2b',
		background: '#ffffff',
		homepageRank: 17,
	},
	{ name: 'exe.dev', href: '/docs/ecosystem/sandboxes/exedev/', background: '#2563eb' },
	{ name: 'Floo', href: '/docs/ecosystem/sandboxes/floo/', background: '#2563eb' },
	{ name: 'islo', href: '/docs/ecosystem/sandboxes/islo/', background: '#2563eb' },
	{ name: 'Mirage', href: '/docs/ecosystem/sandboxes/mirage/', background: '#2563eb' },
	{
		name: 'Modal',
		href: '/docs/ecosystem/sandboxes/modal/',
		brand: 'modal',
		background: '#ffffff',
	},
	{
		name: 'Vercel Sandbox',
		href: '/docs/ecosystem/sandboxes/vercel/',
		icon: 'https://svgl.app/library/vercel.svg',
		background: '#181717',
		iconClass: 'monochrome-white ecosystem-logo-small',
		homepageRank: 4,
	},
].sort(sortEcosystemItemsLogoFirst);

export const tooling: EcosystemItem[] = [
	{
		name: 'Jetty',
		href: '/docs/ecosystem/tooling/jetty/',
		background: '#2563eb',
		keywords: 'jetty evals evaluation grading trajectories',
	},
	{
		name: 'Vitest Evals',
		href: '/docs/ecosystem/tooling/vitest-evals/',
		background: '#729b1b',
		keywords: 'vitest evals evaluation testing regression llm agent judges',
	},
].sort(sortEcosystemItems);

const catalog = [...channels, ...deploy, ...tooling, ...sandboxes];
const homepageOrder = [
	'Cloudflare',
	'Slack',
	'GitHub',
	'Discord',
	'Docker',
	'Stripe',
	'AWS',
	'Shopify',
	'Linear',
	'WhatsApp',
	'Railway',
	'Notion',
	'Daytona',
	'Render',
	'Vercel Sandbox',
	'Telegram',
	'GitLab CI/CD',
	'Google Chat',
	'Microsoft Teams',
	'Node.js',
	'E2B',
	'Twilio',
	'Salesforce',
	'SST',
	'Resend',
	'Fly.io',
];
const homepageOrderIndex = new Map(homepageOrder.map((name, index) => [name, index]));
const seenIcons = new Set<string>();

export const homepageEcosystemItems = catalog
	.filter((item) => item.icon || item.brand === 'daytona' || item.brand === 'e2b')
	.sort(
		(a, b) =>
			(homepageOrderIndex.get(a.name) ?? Number.MAX_SAFE_INTEGER) -
				(homepageOrderIndex.get(b.name) ?? Number.MAX_SAFE_INTEGER) || sortEcosystemItems(a, b),
	)
	.filter((item) => {
		const identity = item.icon ?? item.brand;
		if (!identity || seenIcons.has(identity)) return false;
		seenIcons.add(identity);
		return true;
	});
