'use client';

import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from 'fumadocs-ui/components/dialog/search';
import type { SortedResult } from 'fumadocs-core/search';
import { useDocsSearch } from 'fumadocs-core/search/client';
import { staticClient } from 'fumadocs-core/search/client/orama-static';
import { useI18n } from 'fumadocs-ui/contexts/i18n';

const REFERENCE = /^\/docs\/(developers|self-hosting|security\/analytics|changelog)/;

/** Pages that name what was typed in their title come first, then in a heading, then the Guide before the reference pages. */
function ranked(results: SortedResult[], search: string): SortedResult[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const names = ({ content }: SortedResult) => words.every((word) => content.toLowerCase().includes(word));
  const pages: SortedResult[][] = [];
  for (const result of results) if (result.type === 'page' || !pages.length) pages.push([result]); else pages.at(-1)!.push(result);
  const score = ([page, ...parts]: SortedResult[]) => (names(page) ? 4 : 0) + (parts.some((part) => part.type === 'heading' && names(part)) ? 2 : 0) + (REFERENCE.test(page.url) ? 0 : 1);
  return pages.map((page) => ({ page, score: score(page) })).sort((one, other) => other.score - one.score).flatMap(({ page }) => page);
}

export default function DefaultSearchDialog(props: SharedProps) {
  const { locale } = useI18n();
  const { search, setSearch, query } = useDocsSearch({
    client: staticClient({ locale }),
  });

  return (
    <SearchDialog search={search} onSearchChange={setSearch} isLoading={query.isLoading} {...props}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList items={query.data && query.data !== 'empty' ? ranked(query.data, search) : null} />
      </SearchDialogContent>
    </SearchDialog>
  );
}
