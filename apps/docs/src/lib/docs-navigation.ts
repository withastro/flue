export type DocsNavItem =
	| {
			title: string;
			slug: string;
			anchor?: string;
			icon?: 'home';
			items?: DocsNavItem[];
	  }
	| {
			title: string;
			href: string;
	  };

export interface DocsNavGroup {
	title?: string;
	items: DocsNavItem[];
}

export interface DocsSection {
	key: 'guide' | 'api' | 'cli' | 'sdk' | 'ecosystem';
	title: string;
	landingSlug: string;
	groups: DocsNavGroup[];
}

export const docsSections: DocsSection[] = [
	{
		key: 'guide',
		title: 'Guide',
		landingSlug: 'guide/getting-started',
		groups: [
			{
				title: 'Introduction',
				items: [
					{ title: 'Getting Started', slug: 'guide/getting-started' },
					{ title: 'Why Flue?', slug: 'guide/why-flue' },
					{ title: 'Project Layout', slug: 'guide/project-layout' },
					{ title: 'Migration Guide', slug: 'guide/migration' },
					{ title: 'Changelog', href: 'https://github.com/withastro/flue/blob/main/CHANGELOG.md' },
				],
			},
			{
				title: 'Build Agents',
				items: [
					{ title: 'Agents', slug: 'guide/building-agents' },
					{ title: 'Agent Hooks', slug: 'guide/agent-hooks' },
					{ title: 'Models', slug: 'guide/models' },
					{ title: 'Tools', slug: 'guide/tools' },
					{ title: 'MCP', slug: 'guide/mcp' },
					{ title: 'Skills', slug: 'guide/skills' },
					{ title: 'Subagents', slug: 'guide/subagents' },
					{ title: 'Sandboxes', slug: 'guide/sandboxes' },
				],
			},
			{
				title: 'Run Agents',
				items: [
					{ title: 'Workflows', slug: 'guide/workflows' },
					{ title: 'Schedules', slug: 'guide/schedules' },
					{ title: 'Durability', slug: 'guide/durability' },
					{ title: 'Database', slug: 'guide/database' },
					{ title: 'Evals', slug: 'guide/evals' },
					{ title: 'Observability', slug: 'guide/observability' },
				],
			},
			{
				title: 'Serve and Connect',
				items: [
					{ title: 'Routing', slug: 'guide/routing' },
					{ title: 'Calling Agents', slug: 'guide/calling-agents' },
					{ title: 'React', slug: 'guide/react' },
					{ title: 'Channels', slug: 'guide/channels' },
				],
			},
			{
				title: 'Deploy',
				items: [
					{ title: 'Deploy', slug: 'guide/deploy' },
					{ title: 'Cloudflare', slug: 'guide/cloudflare-target' },
					{ title: 'Node.js', slug: 'guide/node-target' },
				],
			},
		],
	},
	{
		key: 'api',
		title: 'Reference',
		landingSlug: 'reference/agent-api',
		groups: [
			{
				title: 'Runtime',
				items: [
					{ title: 'Agent API', slug: 'reference/agent-api' },
					{ title: 'Agent Hooks API', slug: 'reference/agent-hooks-api' },
					{ title: 'Agent Behavior', slug: 'reference/agent-behavior' },
					{ title: 'Configuration', slug: 'reference/configuration' },
					{ title: 'Provider API', slug: 'reference/provider-api' },
					{ title: 'HTTP Protocol', slug: 'reference/http-protocol' },
					{ title: 'Errors Reference', slug: 'reference/errors' },
				],
			},
			{
				title: 'Advanced',
				items: [
					{ title: 'Sandbox Adapter API', slug: 'reference/sandbox-api' },
					{ title: 'Data Persistence API', slug: 'reference/data-persistence-api' },
				],
			},
		],
	},
	{
		key: 'cli',
		title: 'CLI',
		landingSlug: 'cli/overview',
		groups: [
			{
				title: 'CLI',
				items: [
					{ title: 'Overview', slug: 'cli/overview' },
					{ title: 'init', slug: 'cli/init' },
					{ title: 'run', slug: 'cli/run' },
					{ title: 'add', slug: 'cli/add' },
					{ title: 'update', slug: 'cli/update' },
					{ title: 'docs', slug: 'cli/docs' },
				],
			},
		],
	},
	{
		key: 'sdk',
		title: 'Agent SDK',
		landingSlug: 'sdk/overview',
		groups: [
			{
				title: 'Agent SDK',
				items: [
					{ title: 'Overview', slug: 'sdk/overview' },
					{ title: 'createFlueClient(...)', slug: 'sdk/create-flue-client' },
					{ title: 'FlueClient', slug: 'sdk/flue-client' },
					{ title: 'createConversation(...)', slug: 'sdk/create-conversation' },
					{ title: 'conversationMessages(...)', slug: 'sdk/conversation-messages' },
					{ title: 'useFlueAgent(...)', slug: 'sdk/use-flue-agent' },
					{ title: 'Errors', slug: 'sdk/errors' },
				],
			},
		],
	},
	{
		key: 'ecosystem',
		title: 'Ecosystem',
		landingSlug: 'ecosystem',
		groups: [
			{
				items: [{ title: 'Overview', slug: 'ecosystem', icon: 'home' }],
			},
			{
				title: 'Channels',
				items: [
					{ title: 'Discord', slug: 'ecosystem/channels/discord' },
					{ title: 'Facebook', slug: 'ecosystem/channels/messenger' },
					{ title: 'GitHub', slug: 'ecosystem/channels/github' },
					{ title: 'Google Chat', slug: 'ecosystem/channels/google-chat' },
					{ title: 'Intercom', slug: 'ecosystem/channels/intercom' },
					{ title: 'Linear', slug: 'ecosystem/channels/linear' },
					{ title: 'Microsoft Teams', slug: 'ecosystem/channels/teams' },
					{ title: 'Notion', slug: 'ecosystem/channels/notion' },
					{ title: 'Resend', slug: 'ecosystem/channels/resend' },
					{ title: 'Salesforce', slug: 'ecosystem/channels/salesforce-marketing-cloud' },
					{ title: 'Shopify', slug: 'ecosystem/channels/shopify' },
					{ title: 'Slack', slug: 'ecosystem/channels/slack' },
					{ title: 'Stripe', slug: 'ecosystem/channels/stripe' },
					{ title: 'Telegram', slug: 'ecosystem/channels/telegram' },
					{ title: 'Twilio', slug: 'ecosystem/channels/twilio' },
					{ title: 'WhatsApp', slug: 'ecosystem/channels/whatsapp' },
					{ title: 'Zendesk', slug: 'ecosystem/channels/zendesk' },
				],
			},
			{
				title: 'Sandboxes',
				items: [
					{ title: 'boxd', slug: 'ecosystem/sandboxes/boxd' },
					{ title: 'Cloudflare Sandbox', slug: 'ecosystem/sandboxes/cloudflare' },
					{ title: 'Daytona', slug: 'ecosystem/sandboxes/daytona' },
					{ title: 'E2B', slug: 'ecosystem/sandboxes/e2b' },
					{ title: 'exe.dev', slug: 'ecosystem/sandboxes/exedev' },
					{ title: 'islo', slug: 'ecosystem/sandboxes/islo' },
					{ title: 'Mirage', slug: 'ecosystem/sandboxes/mirage' },
					{ title: 'Modal', slug: 'ecosystem/sandboxes/modal' },
					{ title: 'Vercel Sandbox', slug: 'ecosystem/sandboxes/vercel' },
				],
			},
			{
				title: 'Deploy',
				items: [
					{ title: 'AWS', slug: 'ecosystem/deploy/aws' },
					{ title: 'Cloudflare', slug: 'ecosystem/deploy/cloudflare' },
					{ title: 'Docker', slug: 'ecosystem/deploy/docker' },
					{ title: 'Fly.io', slug: 'ecosystem/deploy/fly' },
					{ title: 'GitHub Actions', slug: 'ecosystem/deploy/github-actions' },
					{ title: 'GitLab CI/CD', slug: 'ecosystem/deploy/gitlab-ci' },
					{ title: 'Node.js', slug: 'ecosystem/deploy/node' },
					{ title: 'Railway', slug: 'ecosystem/deploy/railway' },
					{ title: 'Render', slug: 'ecosystem/deploy/render' },
					{ title: 'SST', slug: 'ecosystem/deploy/sst' },
				],
			},
			{
				title: 'Tooling',
				items: [
					{ title: 'Jetty', slug: 'ecosystem/tooling/jetty' },
					{ title: 'Vitest Evals', slug: 'ecosystem/tooling/vitest-evals' },
				],
			},
		],
	},
];

export function docsHref(slug: string, anchor?: string) {
	return `${import.meta.env.BASE_URL}${slug}/${anchor ? `#${anchor}` : ''}`;
}

function includesSlug(items: DocsNavItem[], slug: string): boolean {
	return items.some(
		(item) =>
			'slug' in item &&
			(item.slug === slug || (item.items !== undefined && includesSlug(item.items, slug))),
	);
}

export function getDocsSection(slug: string) {
	return (
		docsSections.find((section) =>
			section.groups.some((group) => includesSlug(group.items, slug)),
		) ?? docsSections[0]
	);
}
