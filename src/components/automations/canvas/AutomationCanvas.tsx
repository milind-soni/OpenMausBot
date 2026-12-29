import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Background, BackgroundVariant, Handle, MiniMap, Panel, Position, ReactFlow, ReactFlowProvider, useNodesInitialized, useReactFlow, useViewport,
  type Edge, type Node, NodeChangeset, type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import "./canvas.css";
import { ArrowLeft, Hand, LayoutGrid, Map as MapIcon, Maximize, Minus, MousePointer2, Plus, Search, X } from "lucide-react";

import { automationStatus, statusWord, type Automation } from "@/lib/automations";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useMinuteTick } from "@/lib/minute-tick";
import { reducedMotion } from "@/lib/onboarding";
import { imeComposing } from "@/lib/send-key";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { Select } from "../../Select";
import { StatusMark } from "../parts";
import { matchingSteps, runStates, shownRun, STEP_EDGES, STEP_IDS, tidyPositions, type StepId, type StepPositions } from "./canvas-graph";
import { BotStep, CanvasProvider, ResultStep, stepTexts, TriggerStep, type CanvasView } from "./canvas-steps";

/** Below this width the steps stack top to bottom in a list, with no canvas to pan. */
const STACK_BELOW = 640;
const ZOOM_STEP = 1.2;
const FIT = { padding: { top: "48px", right: "48px", bottom: "96px", left: "48px" } as const, maxZoom: 1 };
const moveMs = (ms: number) => (reducedMotion() ? 0 : ms);

/** React Flow's own words for a screen reader are English and offer to delete a step, which nothing here can do. */
const NO_LIBRARY_WORDS = {
  "node.a11yDescription.default": "",
  "node.a11yDescription.keyboardDisabled": "",
  "node.a11yDescription.ariaLiveMessage": () => "",
};

export interface AutomationCanvasProps {
  automation: Automation;
  automations: readonly Automation[];
  botName: (botId: string) => string;
  onBack: () => void;
  onOpen: (id: string) => void;
}

function useWidth(ref: React.RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? null));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

function resultPlace(automation: Automation, sources: { bots: readonly { id: string; tasks?: ReadonlyArray<{ threadId: string; title: string }> }[]; deliver?: "brief"; resultsThreadId?: string }): string {
  if (sources.deliver === "brief") return t("automations.canvas.result.brief");
  const bot = sources.bots.find((candidate) => candidate.id === automation.botId);
  const title = sources.resultsThreadId ? bot?.tasks?.find((task) => task.threadId === sources.resultsThreadId)?.title : undefined;
  return title ?? t("routines.results.previous");
}

/** An automation as a canvas: its trigger, its bot's step and its results, joined left to right. */
export default function AutomationCanvas(props: AutomationCanvasProps) {
  return <ReactFlowProvider><CanvasPage {...props} /></ReactFlowProvider>;
}

function CanvasPage({ automation, automations, botName, onBack, onOpen }: AutomationCanvasProps) {
  useMinuteTick();
  const state = useStoreSelector((s) => ({ bots: s.bots, instances: s.instances, routines: s.routines, webhooks: s.webhooks }), sameFields);
  const bodyRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { backRef.current?.focus({ preventScroll: true }); }, []);
  const width = useWidth(bodyRef);
  const stacked = width !== null && width < STACK_BELOW;
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const routine = automation.kind === "schedule" ? state.routines.find((candidate) => candidate.id === automation.id) : undefined;
  const webhook = automation.kind === "webhook" ? state.webhooks.find((candidate) => candidate.id === automation.id) : undefined;
  const bot = state.bots.find((candidate) => candidate.id === automation.botId);
  const run = shownRun(automation);
  const place = resultPlace(automation, { bots: state.bots, deliver: routine?.deliver, resultsThreadId: routine?.resultsThreadId ?? webhook?.resultsThreadId ?? automation.appTrigger?.lastReportedThreadId });
  const shown: Omit<CanvasView, "found"> = {
    automation, bot, instances: state.instances, resultPlace: place, run, states: runStates(run),
    ...(routine?.modelSelection ? { routineModel: routine.modelSelection } : {}),
  };
  const texts = stepTexts(shown);
  const matches = useMemo(() => matchingSteps(query, texts), [query, texts.trigger, texts.bot, texts.result]);
  const view: CanvasView = { ...shown, found: new Set(matches) };
  const status = automationStatus(automation);

  return (
    <section aria-label={automation.name.trim() || t("automations.canvas.steps")} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div data-canvas-bar="" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline/35 px-4 py-2">
        <button ref={backRef} type="button" onClick={onBack} aria-label={t("automations.canvas.back")} title={t("automations.canvas.back")}
          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"><ArrowLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" /></button>
        <span className="text-[12px] text-ink-tertiary">{t("automations.canvas.all", { count: automations.length })}</span>
        <Select size="sm" aria-label={t("automations.canvas.all", { count: automations.length })} value={automation.id} onChange={(event) => onOpen(event.target.value)} className="min-w-0 max-w-[240px]" data-canvas-switcher="">
          {automations.map((one) => <option key={one.id} value={one.id}>{one.name.trim() || botName(one.botId)}</option>)}
        </Select>
        <div className="ms-auto flex items-center gap-2">
          <span data-canvas-status={status.state} className="flex items-center gap-1.5 text-[13px] font-medium text-ink"><StatusMark status={status} />{statusWord(status)}</span>
        </div>
      </div>
      <CanvasProvider value={view}>
        <div ref={bodyRef} data-automation-canvas={stacked ? "stack" : "flow"} className="relative min-h-0 flex-1">
          {width === null ? null : stacked ? <StepStack /> : <StepFlow query={query} setQuery={setQuery} matches={matches} searching={searching} setSearching={setSearching} />}
        </div>
      </CanvasProvider>
    </section>
  );
}

const STEP_VIEW: Record<StepId, () => ReactNode> = {
  trigger: () => <TriggerStep />,
  bot: () => <BotStep />,
  result: () => <ResultStep />,
};

/** On a phone or a narrow window: the same steps top to bottom, each joined to the next by a short line. */
function StepStack() {
  return (
    <ol aria-label={t("automations.canvas.steps")} className="h-full overflow-y-auto px-4 py-5">
      {STEP_IDS.map((id, index) => (
        <li key={id} className="flex flex-col items-center">
          {index > 0 && <span aria-hidden="true" className="my-1 h-6 w-px bg-hairline" />}
          <div className="w-full max-w-[420px] [&>section]:w-full">{STEP_VIEW[id]()}</div>
        </li>
      ))}
    </ol>
  );
}

type StepNode = Node<{ step: StepId }, "step">;

function StepNodeView({ data }: NodeProps<StepNode>) {
  return (
    <div>
      {data.step !== "trigger" && <Handle type="target" position={Position.Left} isConnectable={false} className="canvas-handle" />}
      {STEP_VIEW[data.step]()}
      {data.step !== "result" && <Handle type="source" position={Position.Right} isConnectable={false} className="canvas-handle" />}
    </div>
  );
}

const NODE_TYPES = { step: StepNodeView };

function nodesAt(positions: StepPositions): StepNode[] {
  return STEP_IDS.map((id) => ({ id, type: "step", position: positions[id], data: { step: id }, deletable: false, connectable: false }));
}

const EDGES: Edge[] = STEP_EDGES.map((edge) => ({ ...edge, type: "default", deletable: false, selectable: false }));

function StepFlow({ query, setQuery, matches, searching, setSearching }: { query: string; setQuery: (query: string) => void; matches: readonly StepId[]; searching: boolean; setSearching: (on: boolean) => void }) {
  const flow = useReactFlow();
  const [nodes, setNodes] = useState<StepNode[]>(() => nodesAt(tidyPositions()));
  const [hand, setHand] = useState(false);
  const [mapShown, setMapShown] = useState(false);
  const onNodesChange = (changes: NodeChangeset<StepNode>) => setNodes((current) => changes.applyTo(current));
  const measured = useNodesInitialized();
  useEffect(() => { if (measured) void flow.fitView(FIT); }, [measured, flow]);
  const tidy = () => {
    setNodes(nodesAt(tidyPositions()));
    requestAnimationFrame(() => void flow.fitView({ ...FIT, duration: moveMs(200) }));
  };

  return (
    <ReactFlow<StepNode, Edge>
      nodes={nodes} edges={EDGES} nodeTypes={NODE_TYPES} onNodesChange={onNodesChange}
      fitView fitViewOptions={FIT} minZoom={0.25} maxZoom={2}
      panOnDrag={hand ? true : [1, 2]} selectionOnDrag={!hand} nodesDraggable={!hand} nodesConnectable={false} edgesFocusable={false} elementsSelectable={!hand}
      panOnScroll zoomOnPinch proOptions={{ hideAttribution: true }} className={cn("automation-canvas", hand && "is-hand")}
      aria-label={t("automations.canvas.steps")} ariaLabelConfig={NO_LIBRARY_WORDS}
    >
      <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} />
      {mapShown && <MiniMap pannable zoomable position="bottom-right" ariaLabel={t("automations.canvas.map")} />}
      <Panel position="bottom-left" className="canvas-toolbars">
        <ZoomBar onTidy={tidy} mapShown={mapShown} onMap={() => setMapShown((shown) => !shown)} />
        <div role="toolbar" aria-label={t("automations.canvas.tools")} className="menu-surface flex items-center gap-1 rounded-xl p-1">
          <ToolButton label={t("automations.canvas.select")} pressed={!hand} onClick={() => setHand(false)}><MousePointer2 size={16} aria-hidden="true" /></ToolButton>
          <ToolButton label={t("automations.canvas.hand")} pressed={hand} onClick={() => setHand(true)}><Hand size={16} aria-hidden="true" /></ToolButton>
          <span aria-hidden="true" className="mx-1 h-5 w-px bg-hairline" />
          {searching ? (
            <label className="flex h-8 items-center gap-1.5 rounded-lg bg-inset px-2 focus-within:ring-2 focus-within:ring-focus">
              <Search size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
              <input autoFocus type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t("automations.canvas.search")} placeholder={t("automations.canvas.search")}
                onKeyDown={(event) => {
                  if (imeComposing(event.nativeEvent)) return;
                  if (event.key === "Escape") { event.stopPropagation(); setQuery(""); setSearching(false); }
                  if (event.key === "Enter" && matches[0]) void flow.fitView({ nodes: [{ id: matches[0] }], duration: moveMs(200), maxZoom: 1.2 });
                }}
                className="w-40 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary [&::-webkit-search-cancel-button]:hidden" data-canvas-search="" />
              <button type="button" aria-label={t("automations.canvas.closeSearch")} onClick={() => { setQuery(""); setSearching(false); }} className="text-ink-tertiary hover:text-ink"><X size={14} aria-hidden="true" /></button>
            </label>
          ) : <ToolButton label={t("automations.canvas.search")} onClick={() => setSearching(true)}><Search size={16} aria-hidden="true" /></ToolButton>}
        </div>
      </Panel>
    </ReactFlow>
  );
}

function ToolButton({ label, pressed, onClick, children }: { label: string; pressed?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} aria-pressed={pressed} onClick={onClick}
      className={cn("flex size-8 items-center justify-center rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-ink", pressed && "bg-ink/[0.08] text-ink")}>
      {children}
    </button>
  );
}

function ZoomBar({ onTidy, mapShown, onMap }: { onTidy: () => void; mapShown: boolean; onMap: () => void }) {
  const flow = useReactFlow();
  const { zoom } = useViewport();
  return (
    <div role="toolbar" aria-label={t("automations.canvas.view")} className="menu-surface flex items-center gap-0.5 rounded-xl p-1">
      <ToolButton label={t("automations.canvas.zoomOut")} onClick={() => void flow.zoomTo(Math.max(0.25, zoom / ZOOM_STEP), { duration: moveMs(120) })}><Minus size={16} aria-hidden="true" /></ToolButton>
      <button type="button" onClick={() => void flow.zoomTo(1, { duration: moveMs(120) })} title={t("automations.canvas.zoomReset")} aria-label={t("automations.canvas.zoomReset")}
        className="h-8 min-w-12 rounded-lg px-1 text-[12px] font-medium tabular-nums text-ink hover:bg-ink/[0.06]" data-canvas-zoom="">{Math.round(zoom * 100)}%</button>
      <ToolButton label={t("automations.canvas.zoomIn")} onClick={() => void flow.zoomTo(Math.min(2, zoom * ZOOM_STEP), { duration: moveMs(120) })}><Plus size={16} aria-hidden="true" /></ToolButton>
      <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-hairline" />
      <ToolButton label={t("automations.canvas.fit")} onClick={() => void flow.fitView({ ...FIT, duration: moveMs(200) })}><Maximize size={16} aria-hidden="true" /></ToolButton>
      <ToolButton label={t("automations.canvas.tidy")} onClick={onTidy}><LayoutGrid size={16} aria-hidden="true" /></ToolButton>
      <ToolButton label={t("automations.canvas.map")} pressed={mapShown} onClick={onMap}><MapIcon size={16} aria-hidden="true" /></ToolButton>
    </div>
  );
}
