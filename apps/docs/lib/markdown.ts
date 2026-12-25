import { SCENES, type SceneName, type Step } from '@/components/demos/scenes';
import { siteUrl } from './shared';

const BLOCK = /^<(\/?)([A-Z]\w*)((?:\s+\w+(?:=(?:"[^"]*"|\{[^}]*\}))?)*)\s*(\/?)>$/;

const attributes = (text: string) => Object.fromEntries([...text.matchAll(/(\w+)="([^"]*)"/g)].map(([, name, value]) => [name, value]));

function lines(step: Step, bot: string): string[] {
  if ('you' in step) return [`**You:** ${step.you}`];
  if ('reply' in step) return [`**${step.name ?? bot}:** ${step.reply}`];
  if ('team' in step) return step.team.map(({ name, job, done }) => `(${name}: ${job}. ${done}.)`);
  if ('chart' in step) return [`(A chart, ${step.chart.title}: ${step.chart.bars.map(([label, value]) => `${label} ${value}`).join(', ')})`];
  if ('plan' in step) return [`(${step.plan.does}. ${step.plan.next}.)`];
  if ('later' in step) return [`(${step.later})`];
  if ('ask' in step) return [`(${step.ask.title}: \`${step.ask.detail}\`. If you approve it:)`, ...step.yes.flatMap((next) => lines(next, bot))];
  return [];
}

const conversation = (name: SceneName) => (SCENES[name].steps as Step[]).flatMap((step) => lines(step, SCENES[name].name)).join('\n\n').split('\n').map((line) => `> ${line}`.trimEnd());

/** What a part of the site says in plain Markdown: lines of its own, and how the words inside it start. */
function part(tag: string, has: Record<string, string>, step: number): { own?: string[]; first?: string; rest?: string } {
  switch (tag) {
    case 'Shot': return { own: [`![${has.alt}](${siteUrl}/screenshots/site/${has.name}-light.webp)`] };
    case 'Clip': return { own: [`(Recording: ${has.alt})`] };
    case 'ChatDemo': return { own: conversation(has.scene as SceneName) };
    case 'Card': return { own: [`- [${has.title}](${has.href})${has.description ? `: ${has.description}` : ''}`] };
    case 'Prompt': return { own: [has.to ? `Say this to ${has.to}:` : 'Say this:'], first: '> ', rest: '> ' };
    case 'Callout': return { first: has.title ? `> **${has.title}** ` : '> ', rest: '> ' };
    case 'Word': return { first: `- **[${has.name}](${has.href})**: `, rest: '  ' };
    case 'Step': return { first: `${step}. `, rest: '   ' };
    case 'Tab': return { own: [`**${has.value}**`] };
    case 'Accordion': return { own: [`**${has.title}**`] };
    default: return {};
  }
}

/** Words that shared a line in the page, printed on separate lines inside a part: `Read `, `[this](/x)`, `.` */
const together = (before: string, after: string) => /[\s(“‘]$/.test(before) || /^(?: (?![ *-]|\d+\.)|[.,;:!?)”’](?:\s|$))/.test(after);

/** A page's processed MDX as an AI should read it: Markdown only, with the site's own parts said in words. */
export function plain(mdx: string) {
  const out: string[] = [];
  const open: { first?: string; rest?: string; steps: number }[] = [];
  let code = false;
  let last = '';
  const say = (line: string) => {
    const start = open.map((block) => { const lead = block.first ?? block.rest ?? ''; if (line) block.first = undefined; return lead; }).join('');
    out.push(line ? start + line.trimEnd() : start.trim() === '>' ? start.trimEnd() : '');
  };
  for (const raw of mdx.split('\n')) {
    const line = raw.slice(Math.min(open.length * 2, raw.length - raw.trimStart().length));
    if (/^\s*(```|~~~)/.test(line)) code = !code;
    const [block, closes, tag, given, ends] = (!code && BLOCK.exec(line.trim())) || [];
    if (!block) {
      const words = code ? line : line.replace(/<\/?(?:Keys|Tag)>/g, '').replace(/ \[#[^\]]+\]$/, '');
      if (!code && open.length && last && words.trim() && together(last, words)) {
        while (/^[>\s]*$/.test(out.at(-1)!)) out.pop();
        out.push(`${out.pop()}${/\s$/.test(last) && !/^\s/.test(words) ? ' ' : ''}${words.trimEnd()}`);
      } else say(words);
      if (words.trim()) last = words;
      continue;
    }
    last = '';
    if (closes) { open.pop(); continue; }
    const around = open.at(-1);
    if (tag === 'Step' && around) around.steps += 1;
    const { own = [], ...inside } = part(tag, attributes(given), around?.steps ?? 1);
    own.forEach(say);
    if (own.length && !ends) say('');
    if (!ends) open.push({ ...inside, steps: 0 });
  }
  return out.join('\n').replace(/(?<=\n- (?:\[|\*\*\[)[^\n]*)\n{2,}(?=- (?:\[|\*\*\[))/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
