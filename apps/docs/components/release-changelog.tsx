import type { Components } from 'react-markdown';
import ReactMarkdown from 'react-markdown';
import { gitConfig } from '@/lib/shared';

const RELEASE_REPOSITORIES = [
  'milind-soni/OpenMausBot',
  'milind-soni/openmausbot-releases',
] as const;
const RELEASES_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 10;
/** The newest are written out here; the rest link to GitHub. */
const IN_FULL = 5;
const LEGACY_DRAFT_NOTES =
  /^Draft assembled by the release workflow from milind-soni\/OpenMausBot@([0-9a-f]{40})\. Edit these notes, then publish\.\s*$/i;

interface GitHubRelease {
  body: string | null;
  draft: boolean;
  html_url: string;
  name: string | null;
  prerelease: boolean;
  published_at: string | null;
  tag_name: string;
}

const markdownComponents: Components = {
  h1: ({ node: _node, ...props }) => <h3 {...props} />,
  h2: ({ node: _node, ...props }) => <h3 {...props} />,
  h3: ({ node: _node, ...props }) => <h4 {...props} />,
  a: ({ node: _node, ...props }) => <a {...props} rel="noreferrer" target="_blank" />,
};

function displayVersion(release: GitHubRelease) {
  return release.tag_name.replace(/^v(?=\d)/i, '') || release.name || 'Release';
}

function displayDate(value: string) {
  return new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
    year: 'numeric',
  }).format(new Date(value));
}

function shortDate(value: string) {
  return new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short', timeZone: 'UTC', year: 'numeric' }).format(new Date(value));
}

function parseVersion(tag: string): readonly [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersions(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
) {
  for (let index = 0; index < left.length; index += 1) {
    const difference = left[index] - right[index];
    if (difference !== 0) return difference;
  }
  return 0;
}

const CHANGE = /^[*-] (.+?) by @([\w-]+(?:\[bot\])?) in (https:\/\/github\.com\/\S+\/pull\/(\d+))\s*$/;
const KIND = /^(\w+)(?:\([^)]*\))?!?:\s*/;
const INSIDE_WORK = new Set(['test', 'tests', 'chore', 'ci', 'build', 'refactor', 'docs', 'style']);

/** GitHub's generated notes as people read them: no tooling comments, no work that changes nothing in the app, short links, thanks beside each change. */
function releaseNotes(release: GitHubRelease) {
  const body = release.body?.replace(/<!--[\s\S]*?-->/g, '').replace(/^#+ New Contributors[\s\S]*/m, '').trim();
  if (!body || LEGACY_DRAFT_NOTES.test(body)) return '';
  const lines = body.split(/\r?\n/).flatMap((line) => {
    if (/^#+ (what's changed|other changes)\s*$/i.test(line) || /^\*\*(Full Changelog\*\*|npm:)/i.test(line)) return [];
    const change = CHANGE.exec(line);
    if (!change) return [line];
    const [, title, author, url, number] = change;
    if (INSIDE_WORK.has(KIND.exec(title)?.[1].toLowerCase() ?? '')) return [];
    const words = title.replace(KIND, '');
    const thanks = author === gitConfig.user || author.endsWith('[bot]') ? '' : ` Thanks, [@${author}](https://github.com/${author}).`;
    return [`* ${words[0].toUpperCase()}${words.slice(1).replace(/\.$/, '')} ([#${number}](${url})).${thanks}`];
  });
  return lines.join('\n').trim();
}

async function fetchPublishedReleases(repository: string): Promise<GitHubRelease[]> {
  try {
    const token = process.env.GITHUB_RELEASES_TOKEN ?? process.env.GITHUB_TOKEN;
    const releases: GitHubRelease[] = [];
    for (let page = 1; page <= MAX_RELEASE_PAGES; page += 1) {
      const endpoint = `https://api.github.com/repos/${repository}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`;
      const response = await fetch(endpoint, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'OpenMausBot-docs',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        next: { revalidate: 300 },
      });
      if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
      const pageReleases: unknown = await response.json();
      if (!Array.isArray(pageReleases)) throw new Error('GitHub returned an invalid release list');
      releases.push(...(pageReleases as GitHubRelease[]));
      if (pageReleases.length < RELEASES_PER_PAGE) break;
      if (page === MAX_RELEASE_PAGES) throw new Error('release history exceeded the pagination limit');
    }
    return releases.filter(
      (release) => !release.draft && !release.prerelease && release.published_at,
    );
  } catch (error) {
    console.warn(`[docs] Could not load releases from ${repository}:`, error);
    return [];
  }
}

async function publishedReleases(): Promise<GitHubRelease[]> {
  const [canonical, legacy] = await Promise.all(
    RELEASE_REPOSITORIES.map((repository) => fetchPublishedReleases(repository)),
  );
  const byTag = new Map<string, GitHubRelease>();

  for (const release of [...canonical, ...legacy]) {
    const tag = release.tag_name.trim().toLowerCase();
    if (!byTag.has(tag)) byTag.set(tag, release);
  }

  return [...byTag.values()]
    .map((release) => ({ release, version: parseVersion(release.tag_name) }))
    .filter(
      (
        entry,
      ): entry is {
        release: GitHubRelease;
        version: readonly [number, number, number];
      } => Boolean(entry.version),
    )
    .sort((left, right) => compareVersions(right.version, left.version))
    .map(({ release }) => release);
}

export async function ReleaseChangelog() {
  const releases = await publishedReleases();
  if (releases.length === 0) {
    return (
      <p>
        The list can’t be loaded right now. <a href="https://github.com/milind-soni/OpenMausBot/releases">See the releases on GitHub</a>.
      </p>
    );
  }

  const newest = releases.slice(0, IN_FULL), earlier = releases.slice(IN_FULL);
  return (
    <>
      {newest.map((release) => {
        const notes = releaseNotes(release);
        return (
          <section key={release.tag_name} className="border-t border-line pt-2 pb-6 first:border-0 first:pt-0">
            <h2 id={displayVersion(release)} className="mt-6 flex flex-wrap items-baseline gap-x-3">
              {displayVersion(release)} <span className="text-[0.95rem] font-normal tracking-normal text-ink-3">{displayDate(release.published_at!)}</span>
            </h2>
            {notes ? <ReactMarkdown components={markdownComponents}>{notes}</ReactMarkdown> : <p>Small fixes.</p>}
            <p className="text-[0.88rem]"><a href={release.html_url} rel="noreferrer" target="_blank">Everything in {displayVersion(release)}</a></p>
          </section>
        );
      })}
      {earlier.length ? (
        <>
          <h2 id="earlier">Earlier releases</h2>
          <ul className="not-prose mt-4 grid grid-cols-[repeat(auto-fill,minmax(11.5rem,1fr))] gap-x-6 text-[0.88rem]">
            {earlier.map((release) => (
              <li key={release.tag_name} className="border-t border-line">
                <a href={release.html_url} rel="noreferrer" target="_blank" className="flex justify-between gap-3 py-1.5 text-ink-2 transition-colors hover:text-ink">
                  <span className="font-medium">{displayVersion(release)}</span> <span className="text-ink-3">{shortDate(release.published_at!)}</span>
                </a>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </>
  );
}
