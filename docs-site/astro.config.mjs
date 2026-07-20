import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  integrations: [
    starlight({
      title: 'Adamant',
      description:
        'Immutable, branchable revision history for application-defined TypeScript state.',
      logo: {
        src: './src/assets/adamant-mark.svg',
        alt: '',
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/zgotsch/adamant',
        },
      ],
      editLink: {
        baseUrl: 'https://github.com/zgotsch/adamant/edit/main/docs-site/',
      },
      lastUpdated: true,
      customCss: [
        '@fontsource-variable/archivo',
        '@fontsource-variable/newsreader',
        '@fontsource/ibm-plex-mono/400.css',
        '@fontsource/ibm-plex-mono/600.css',
        './src/styles/adamant.css',
      ],
      expressiveCode: {
        styleOverrides: {
          borderRadius: '0px',
          frames: {
            frameBoxShadowCssValue: 'none',
          },
        },
      },
      sidebar: [
        {
          label: 'Start',
          items: [
            { slug: 'index', label: 'Overview' },
            { slug: 'getting-started/installation' },
            { slug: 'getting-started/quickstart' },
            { slug: 'concepts/mental-model' },
          ],
        },
        {
          label: 'Core concepts',
          items: [
            { slug: 'concepts/model' },
            { slug: 'concepts/operations' },
            { slug: 'concepts/transactions' },
            { slug: 'guides/planning' },
            { slug: 'guides/provenance' },
            { slug: 'guides/branches' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { slug: 'reference/storage' },
            { slug: 'reference/api' },
            { slug: 'reference/scope' },
            {
              label: 'Product design brief',
              link: 'https://github.com/zgotsch/adamant/blob/main/docs/event_sourced_versioned_value_engine_design_brief.md',
            },
          ],
        },
      ],
    }),
  ],
});
