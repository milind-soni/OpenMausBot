import { source } from '@/lib/source';
import { DocsLayout } from 'fumadocs-ui/layouts/notebook';
import { baseOptions } from '@/lib/layout.shared';

export default function Layout({ children }: LayoutProps<'/docs'>) {
  const { nav, ...options } = baseOptions();
  return (
    <DocsLayout tree={source.getPageTree()} tabMode="navbar" nav={{ ...nav, mode: 'top' }} sidebar={{ collapsible: false }} {...options}>
      {children}
    </DocsLayout>
  );
}
