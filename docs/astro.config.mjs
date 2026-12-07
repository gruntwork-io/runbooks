// @ts-check
import path from 'node:path';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { readBlockSite, writeSitePages } from '../scripts/docs/site-pages.ts';

// The repo root, as src/components/SourceFile.astro finds it
const repoRoot = path.resolve(process.cwd(), '..');
const editBase = 'https://github.com/gruntwork-io/runbooks/edit/main/';
const blockSite = readBlockSite(repoRoot);

/**
 * Copies each block's page, blocks/<folder>/docs.mdx, into
 * src/content/docs/authoring/blocks/ before the site builds, and again under
 * `astro dev` when a page or the registry changes.
 * @type {import('astro').AstroIntegration}
 */
const blockPages = {
	name: 'block-pages',
	hooks: {
		'astro:config:setup': () => writeSitePages(repoRoot, blockSite, editBase),
		'astro:server:setup': ({ server }) => {
			const blocks = path.join(repoRoot, 'blocks');
			server.watcher.add(blocks);
			server.watcher.on('all', (_event, file) => {
				const name = path.relative(blocks, file);
				if (name === 'index.ts' || /^[\w-]+[\\/]docs\.mdx$/.test(name)) {
					writeSitePages(repoRoot, readBlockSite(repoRoot), editBase);
				}
			});
		},
	},
};

// https://astro.build/config
export default defineConfig({
	site: 'https://runbooks.gruntwork.io',
	// An alias has no page: its block's page names it
	redirects: Object.fromEntries(
		blockSite.redirects.map(({ from, to }) => [`/${from}`, `/${to}/`]),
	),
	integrations: [
		blockPages,
		starlight({
			title: 'Gruntwork Runbooks',
			logo: {
				src: './src/assets/runbooks_logo.svg',
				replacesTitle: true,
			},
			description: 'Documentation and guides for Gruntwork Runbooks',
			social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/gruntwork-io/runbooks' }],
			customCss: [
				'./src/styles/custom.css',
			],
			defaultLocale: 'root',
			locales: {
				root: {
					label: 'English',
					lang: 'en',
				},
			},
		components: {
			Head: './src/components/Head.astro',
			Header: './src/components/Header.astro',
			Footer: './src/components/Footer.astro',
		},
			head: [
				{
					tag: 'meta',
					attrs: {
						property: 'og:title',
						content: 'Gruntwork Runbooks Documentation',
					},
				},
			],
			editLink: {
				baseUrl: `${editBase}docs/`,
			},
			sidebar: [
				{
					label: 'Intro',
					items: [{ autogenerate: { directory: 'intro' } }],
				},
				{
					label: 'App & CLI',
					collapsed: true,
					items: [{ autogenerate: { directory: 'commands' } }],
				},
			{
				label: 'Authoring Runbooks',
				collapsed: true,
				items: [
					'authoring/overview',
					'authoring/runbook-structure',
					'authoring/markdown',
					'authoring/inputs-and-outputs',
					'authoring/opening-runbooks',
					'authoring/boilerplate',
					'authoring/testing',
					'authoring/migrating',
					{
						label: 'Blocks',
						items: ['authoring/blocks', { autogenerate: { directory: 'authoring/blocks' } }],
					},
				],
			},
				{
					label: 'Security',
					collapsed: true,
					items: [{ autogenerate: { directory: 'security' } }],
				},
				{
					label: 'Development',
					collapsed: true,
					items: [{ autogenerate: { directory: 'development' } }],
				},
				{
					label: 'Runbooks Pro',
					collapsed: true,
					items: [{ autogenerate: { directory: 'pro' } }],
				},
			],
		}),
	],
});
