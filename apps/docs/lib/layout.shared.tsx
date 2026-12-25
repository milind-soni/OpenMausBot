import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { BrandTitle } from '@/components/brand-title';
import { gitConfig } from './shared';

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: <BrandTitle />,
      url: '/docs',
      transparentMode: 'none',
    },
    links: [
      { text: 'Changelog', url: '/docs/changelog' },
      {
        type: 'custom',
        children: (
          <a href="https://mausbot.com/download" className="inline-flex h-8 items-center rounded-full bg-fd-primary px-3.5 text-[0.84rem] font-medium text-fd-primary-foreground transition-opacity hover:opacity-85">
            Download
          </a>
        ),
      },
    ],
    githubUrl: `https://github.com/${gitConfig.user}/${gitConfig.repo}`,
  };
}
