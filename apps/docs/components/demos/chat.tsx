'use client';

import { ArrowUp, Check, LoaderCircle, Mail, Minus, Plus, RotateCcw, Zap } from 'lucide-react';
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Face, type FaceName, hue, hueOf } from '../face';
import { SCENES, type Scene, type SceneName, type Step } from './scenes';

const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** **bold**, [the look of a link], "- " and "1. " lists and paragraphs: all a scripted reply needs. */
function Words({ text }: { text: string }) {
  const inline = (line: string): ReactNode => line.split(/(\*\*.+?\*\*|\[.+?\])/).map((part, index) => {
    if (part.startsWith('**')) return <strong key={index} className="font-semibold">{part.slice(2, -2)}</strong>;
    if (part.startsWith('[')) return <span key={index} className="text-blue">{part.slice(1, -1)}</span>;
    return <Fragment key={index}>{part}</Fragment>;
  });
  return text.split('\n').filter(Boolean).map((line, index) => {
    const item = /^(?:- |(\d+)\. )(.*)$/.exec(line);
    if (!item) return <p key={index} className={index ? 'mt-2' : ''}>{inline(line)}</p>;
    return <p key={index} className="mt-1 flex gap-2"><span className="w-3.5 shrink-0 text-ink-3 tabular-nums">{item[1] ? `${item[1]}.` : '•'}</span><span>{inline(item[2])}</span></p>;
  });
}

const RISE = 'motion-safe:animate-[rise_.32s_ease-out_both]';

function Work({ labels, done }: { labels: string[]; done: boolean }) {
  const [at, setAt] = useState(0);
  useEffect(() => {
    if (done) return;
    const timer = setInterval(() => setAt((now) => Math.min(now + 1, labels.length - 1)), 850);
    return () => clearInterval(timer);
  }, [done, labels.length]);
  if (done) return null;
  return <div className={`flex items-center gap-2 text-[0.82rem] text-ink-3 ${RISE}`}><LoaderCircle className="size-3.5 animate-spin" /> {labels[at]}…</div>;
}

function Team({ rows, live, onDone }: { rows: { face: FaceName; name: string; job: string; done: string }[]; live: boolean; onDone: () => void }) {
  const [ready, setReady] = useState(live ? 0 : rows.length);
  const finished = useRef(onDone);
  finished.current = onDone;
  useEffect(() => {
    if (!live) return;
    if (calm()) { setReady(rows.length); finished.current(); return; }
    const timers = rows.map((_, index) => setTimeout(() => { setReady(index + 1); if (index === rows.length - 1) timers.push(setTimeout(() => finished.current(), 500)); }, 1100 + index * 950));
    return () => timers.forEach(clearTimeout);
  }, [live, rows]);
  return (
    <div className={`w-full max-w-[27rem] rounded-[16px] border border-line bg-card ${RISE}`}>
      {rows.map((row, index) => {
        const done = index < ready;
        return (
          <div key={row.name} className={`flex items-center gap-3 px-3.5 py-2.5 ${index ? 'border-t border-line' : ''}`}>
            <Face name={row.face} size={26} />
            <div className="min-w-0 flex-1 leading-tight">
              <div className="text-[0.86rem] font-medium text-ink">{row.name}</div>
              <div className="truncate text-[0.8rem] text-ink-2">{done ? row.done : row.job}</div>
            </div>
            {done ? <Check className="size-4 text-green" /> : <LoaderCircle className="size-3.5 animate-spin text-ink-3" />}
          </div>
        );
      })}
    </div>
  );
}

function Chart({ title, note, bars }: { title: string; note: string; bars: [string, number][] }) {
  const top = Math.max(...bars.map(([, value]) => value));
  return (
    <div className={`w-full max-w-[27rem] rounded-[16px] border border-line bg-card p-4 ${RISE}`}>
      <div className="flex justify-between text-[0.86rem]"><span className="font-semibold">{title}</span><span className="text-ink-3">{note}</span></div>
      <div className="mt-3 flex h-24 items-end gap-2">
        {bars.map(([day, value], index) => (
          <div key={day} className="flex flex-1 flex-col items-center gap-1.5">
            <div className="w-full origin-bottom rounded-t-[4px] bg-blue motion-safe:animate-[grow_.5s_ease-out_both] dark:bg-[#1084fe]" style={{ height: `${(value / top) * 72}px`, animationDelay: `${index * 45}ms` }} />
            <span className="text-[0.7rem] text-ink-3">{day}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A Gmail draft as the app shows it. Its text can be changed before it is sent. */
function Draft({ to, subject, text, onSend }: { to: string; subject: string; text: string; onSend: () => void }) {
  const [state, setState] = useState<'draft' | 'editing' | 'sent'>('draft');
  const body = useRef<HTMLParagraphElement>(null);
  const editing = state === 'editing';
  useEffect(() => { if (editing) body.current?.focus(); }, [editing]);
  const card = 'w-full max-w-[27rem] rounded-[16px] border border-line bg-card px-3.5 text-[0.84rem]';
  if (state === 'sent') return <div className={`flex items-center gap-2 py-2.5 ${card}`}><Mail className="size-4 shrink-0" /> <span className="font-medium whitespace-nowrap">Sent from Gmail</span> <span className="truncate text-ink-2">{to}</span></div>;
  return (
    <div className={`py-3 ${card} ${RISE}`}>
      <div className="text-[0.76rem] font-medium text-ink-3">Gmail draft</div>
      {[['To', to], ['Subject', subject]].map(([label, value]) => <div key={label} className="mt-1 flex gap-2"><span className="w-13 shrink-0 text-ink-3">{label}</span><span>{value}</span></div>)}
      <p ref={body} contentEditable={editing} suppressContentEditableWarning role={editing ? 'textbox' : undefined} aria-label={editing ? 'Email text' : undefined} className={`mt-2.5 border-t border-line pt-2.5 whitespace-pre-line outline-none ${editing ? 'caret-blue' : ''}`}>{text}</p>
      <div className="mt-3 flex gap-2">
        <button type="button" onClick={() => { setState('sent'); onSend(); }} className="h-8 rounded-full bg-hue-text px-4 font-medium text-page motion-safe:animate-[nudge_2.4s_ease-in-out_1.2s_infinite]">Send</button>
        <button type="button" onClick={() => setState(editing ? 'draft' : 'editing')} className="h-8 rounded-full bg-wash-strong px-4 font-medium hover:bg-line-strong">{editing ? 'Save' : 'Edit'}</button>
      </div>
    </div>
  );
}

/** A small app a bot made, which works right there in the chat. */
function SmallApp({ title, asks, answer }: Extract<Step, { app: unknown }>['app']) {
  const [values, setValues] = useState(asks.map(([, start]) => start));
  const { big, small } = answer(...values);
  const change = (at: number, by: number) => setValues((now) => now.map((value, index) => (index === at ? Math.min(99, Math.max(1, value + by)) : value)));
  const button = 'grid size-8 place-items-center rounded-full bg-wash-strong hover:bg-line-strong';
  return (
    <div className={`w-full max-w-[27rem] rounded-[16px] border border-line bg-card text-[0.86rem] ${RISE}`}>
      <div className="border-b border-line px-4 py-2.5 font-semibold">{title}</div>
      <div className="flex flex-col gap-2.5 p-4">
        {asks.map(([label], at) => (
          <div key={label} className="flex items-center justify-between">
            {label}
            <span className="flex items-center gap-1.5">
              <button type="button" aria-label={`${label}: one less`} onClick={() => change(at, -1)} className={button}><Minus className="size-3.5" /></button>
              <span className="w-7 text-center font-medium tabular-nums">{values[at]}</span>
              <button type="button" aria-label={`${label}: one more`} onClick={() => change(at, 1)} className={button}><Plus className="size-3.5" /></button>
            </span>
          </div>
        ))}
        <div aria-live="polite" className="mt-1 rounded-[12px] bg-[color-mix(in_srgb,var(--blue)_10%,var(--card))] px-3.5 py-2.5"><div className="text-[1.15rem] font-semibold tabular-nums">{big}</div><div className="text-ink-2 tabular-nums">{small}</div></div>
      </div>
    </div>
  );
}

type Played = { key: number; step: Step; live: boolean };

/** Plays one scene in a small MausBot window. It starts when it is on screen, and waits where the reader must choose. */
export function ChatWindow({ scene, className = '' }: { scene: Scene; className?: string }) {
  const [played, setPlayed] = useState<Played[]>(() => [{ key: 0, step: scene.steps[0], live: false }]);
  const [typing, setTyping] = useState('');
  const [over, setOver] = useState(false);
  const run = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const serial = useRef(0);
  const goOn = useRef<(() => void) | null>(null);

  const play = useCallback(async (steps: Step[], mine: number): Promise<boolean> => {
    const still = calm();
    const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, still ? 0 : ms));
    const show = (step: Step) => setPlayed((now) => [...now.map((row) => ({ ...row, live: false })), { key: (serial.current += 1), step, live: true }]);
    for (const step of steps) {
      if (run.current !== mine) return false;
      if ('you' in step) {
        if (!still) for (let at = 2; at <= step.you.length + 1; at += 2) { if (run.current !== mine) return false; setTyping(step.you.slice(0, at)); await wait(17); }
        await wait(320);
        if (run.current !== mine) return false;
        setTyping('');
        show(step);
        await wait(480);
      } else if ('work' in step) { show(step); await wait(step.work.length * 850 + 250); }
      else if ('team' in step) { const over = new Promise<void>((done) => { goOn.current = done; }); show(step); await over; }
      else if ('ask' in step || 'mail' in step) { show(step); return true; }
      else { show(step); await wait('reply' in step ? 900 : 1150); }
    }
    if (run.current === mine) setOver(true);
    return true;
  }, []);

  const start = useCallback(() => {
    run.current += 1;
    setPlayed([]); setTyping(''); setOver(false);
    void play(scene.steps, run.current);
  }, [play, scene]);

  // The first message is already there when the page arrives; the rest follows once the window is in view.

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const watch = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) return; watch.disconnect(); run.current += 1; void play(scene.steps.slice(1), run.current); }, { threshold: 0.4 });
    watch.observe(node);
    return () => { watch.disconnect(); run.current += 1; };
  }, [play, scene]);

  useEffect(() => { list.current?.scrollTo({ top: list.current.scrollHeight, behavior: calm() ? 'auto' : 'smooth' }); }, [played]);

  const answer = (key: number, steps: Step[]) => {
    setPlayed((now) => now.filter((row) => row.key !== key));
    void play(steps, run.current);
  };

  return (
    <div ref={box} style={hue(hueOf(scene.bot))} className={`hued not-prose flex flex-col overflow-hidden rounded-[18px] border border-line bg-page text-[0.92rem] leading-[1.5] text-ink shadow-lift ${className}`}>
      <div className="flex h-13 shrink-0 items-center justify-center border-b border-line">
        <span className="inline-flex h-8.5 items-center gap-2 rounded-full border border-line bg-card ps-1.5 pe-3.5 text-[0.86rem] font-medium shadow-[0_1px_3px_rgb(0_0_0/0.06)]"><Face name={scene.bot} size={22} /> {scene.name}</span>
        {over ? <button type="button" onClick={start} aria-label="Play again" className="absolute end-3 grid size-8 place-items-center rounded-full text-ink-3 hover:bg-wash-strong hover:text-ink"><RotateCcw className="size-3.5" /></button> : null}
      </div>
      <div ref={list} aria-live="off" className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-5 [scrollbar-width:none] sm:px-6">
        {played.map(({ key, step, live }) => {
          if ('you' in step) return <div key={key} className={`max-w-[84%] self-end rounded-[18px] bg-[color-mix(in_srgb,var(--hue)_20%,var(--page))] px-3.5 py-2 dark:bg-[color-mix(in_srgb,var(--hue)_42%,var(--page))] ${RISE}`}>{step.you}</div>;
          if ('work' in step) return <Work key={key} labels={step.work} done={!live} />;
          if ('reply' in step) return <div key={key} className={`max-w-[88%] self-start rounded-[18px] bg-reply px-3.5 py-2.5 ${RISE}`}><Words text={step.reply} /></div>;
          if ('team' in step) return <Team key={key} rows={step.team} live={live} onDone={() => goOn.current?.()} />;
          if ('chart' in step) return <Chart key={key} {...step.chart} />;
          if ('mail' in step) return <Draft key={key} {...step.mail} onSend={() => void play(step.sent, run.current)} />;
          if ('app' in step) return <SmallApp key={key} {...step.app} />;
          if ('later' in step) return <div key={key} className={`py-1 text-center text-[0.76rem] font-medium text-ink-3 ${RISE}`}>{step.later}</div>;
          if ('plan' in step) return (
            <div key={key} className={`w-full max-w-[27rem] rounded-[12px] border border-line bg-card px-3.5 py-2.5 text-[0.84rem] leading-snug ${RISE}`}>
              <div className="flex gap-2 font-medium"><Zap className="mt-0.5 size-3.5 shrink-0 text-blue" /> Set up: {step.plan.does}</div>
              <div className="mt-1 flex flex-wrap justify-between gap-x-3 ps-5.5 text-[0.78rem] text-ink-2"><span>{step.plan.next}</span><span className="text-ink-3">Pause · Edit · Undo</span></div>
            </div>
          );
          return (
            <div key={key} className={`w-full rounded-[18px] border border-line bg-card p-4 shadow-lift ${RISE}`}>
              <div className="text-[0.9rem] font-semibold">Approval required</div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[0.84rem] text-ink-2"><Face name={scene.bot} size={16} /> {step.ask.title}</div>
              <code className="mt-2.5 block overflow-x-auto rounded-[10px] bg-wash-strong px-3 py-2 font-mono text-[0.78rem] whitespace-nowrap text-ink-2">{step.ask.detail}</code>
              <div className="mt-3 flex justify-end gap-2">
                <button type="button" onClick={() => answer(key, step.no)} className="h-8.5 rounded-full bg-wash-strong px-4 text-[0.86rem] font-medium hover:bg-line-strong">Decline</button>
                <button type="button" onClick={() => answer(key, step.yes)} className="h-8.5 rounded-full bg-hue-text px-4 text-[0.86rem] font-medium text-page motion-safe:animate-[nudge_2.4s_ease-in-out_1.2s_infinite]">Approve</button>
              </div>
            </div>
          );
        })}
      </div>
      <div className="shrink-0 px-3 pb-3 sm:px-5 sm:pb-4">
        <div className="flex min-h-11 items-center gap-2 rounded-[22px] border border-line bg-card py-1.5 ps-4 pe-1.5">
          <span className={`min-w-0 flex-1 text-[0.9rem] ${typing ? '' : 'text-ink-3'}`}>{typing || `Message ${scene.name}`}{typing ? <span className="ms-px inline-block h-[1.05em] w-px translate-y-[0.18em] bg-ink" /> : null}</span>
          <span className={`grid size-8 shrink-0 place-items-center rounded-full transition-colors ${typing ? 'bg-hue-text text-page' : 'bg-wash-strong text-ink-3'}`}><ArrowUp className="size-4" /></span>
        </div>
      </div>
    </div>
  );
}

/** One scene, on a page about it. */
export function ChatDemo({ scene: name }: { scene: SceneName }) {
  const scene: Scene = SCENES[name];
  return (
    <div style={hue(hueOf(scene.bot))} className="shot-stage hued not-prose my-7" role="group" aria-label={`Demo: ${scene.tab}`}>
      <div className="w-full max-w-[35rem]" style={{ height: scene.height ?? 430 }}><ChatWindow scene={scene} className="relative h-full" /></div>
    </div>
  );
}

const TOUR: { scene: SceneName; what: string }[] = [
  { scene: 'team', what: 'MausBot splits it between your bots, keeps an eye on them, and brings you the result.' },
  { scene: 'brief', what: 'Say when, and it repeats: every morning at 8, or each time something happens.' },
  { scene: 'numbers', what: 'Hand it a spreadsheet. Get a chart, and what to do about it.' },
  { scene: 'approve', what: 'A bot can stop and ask before each step that matters. Try both answers.' },
];

/** The home page's window, with four things to ask for beside it. */
export function HomeDemo() {
  const [at, setAt] = useState(0);
  const scene: Scene = SCENES[TOUR[at].scene];
  return (
    <div className="not-prose mt-14 mb-12 grid items-center gap-x-6 gap-y-4 lg:grid-cols-[19rem_minmax(0,1fr)]" role="group" aria-label="Demo: four things to ask for">
      <div role="tablist" aria-label="Pick a demo" aria-orientation="vertical" className="flex flex-col gap-1">
        {TOUR.map(({ scene: name, what }, index) => {
          const { bot, tab } = SCENES[name], open = index === at;
          return (
            <button key={name} type="button" role="tab" aria-selected={open} onClick={() => setAt(index)} style={hue(hueOf(bot))} className={`hued flex gap-3 rounded-[18px] p-3 text-start transition-colors ${open ? '[background:var(--ground-fill,var(--tint))]' : 'hover:bg-wash'}`}>
              <Face name={bot} size={34} className={`transition-[filter,opacity] ${open ? '' : 'opacity-75'}`} />
              <span className="min-w-0">
                <span className={`block pt-1.5 text-[1rem] leading-snug font-semibold tracking-[-0.008em] ${open ? 'text-ink' : 'text-ink-2'}`}>{tab}</span>
                {open ? <span className="mt-1 block text-[0.9rem] leading-[1.5] text-ink-2">{what}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
      <div style={hue(hueOf(scene.bot))} className="shot-stage hued"><div className="h-[29.5rem] w-full max-w-[36rem]"><ChatWindow key={at} scene={scene} className="relative h-full" /></div></div>
    </div>
  );
}
