/** Made with Blob Studio. */
import React, { useEffect, useId, useMemo, useRef } from 'react'

import { MASCOT_BODIES } from "../../shared/mascot-bodies"
import { mascotLabel } from "@/lib/mascot-names"
import {
  EXPRESSIONS,
  EXPRESSION_COUNT,
  FACE_BOX,
  FACE_CENTRE,
  GAZE,
  GAZE_TRAVEL,
  MOUTHS,
  MOUTH_STROKE,
  mouthFrame,
  type Ring,
} from "./cursor-face-data"
import {
  BLEND_OMEGA, COMPACT_MASCOT_PX, FRAME_SLACK_MS, GLYPH_EASE_MS, HOVER_BLINK_MS, MOTION, PoseBlend, REST_POSE, VIEW_SPAN, blinkOpenness, bodyPose,
  bodyTransform, faceTravelUnits, frameFloorMs, loopSeed, morphUnitsPerMs, nextFrameAt, nextMascotFrame, poseTransform, restPose, specularTransform, type BodyMotion,
} from "./mascot-motion"
import { mascotClock, put, usePrefersReducedMotion, type MascotTicket } from "./mascot-clock"

export { MOTION, bodyTransform, type BodyMotion }
export {
  EXPRESSIONS,
  EXPRESSION_COUNT,
  FACE_BOX,
  FACE_CENTRE,
  GAZE,
  GAZE_TRAVEL,
  MOUTHS,
  MOUTH_STROKE,
  mouthFrame,
}
export type { Ring }


export interface CursorSilhouette {
  name: string
  fit: string
  /** SVG markup for the body. The token {{GRADIENT}} is replaced with the instance gradient. */
  body: string
  clip: string
  anchor: { x: number; y: number; scale: number }
}

const { id: _cursorBodyId, ...cursorSilhouette } = MASCOT_BODIES.cursor;
export const DEFAULT_SILHOUETTE: CursorSilhouette = cursorSilhouette;

export const DEFAULT_GRADIENT: [string, string, string] = ["#9FE6B5","#3FAE6E","#1C7A4C"]

const VIEW_BOX = `-15 -15 ${VIEW_SPAN} ${VIEW_SPAN}`
const SPHERE_C = 114.2705
const SPHERE_R = 105


const TAU = Math.PI * 2

const hash01 = (n: number) => {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}

const CONFETTI_COLORS = ['#F472B6', '#C084FC', '#818CF8', '#38BDF8', '#34D399', '#FACC15', '#FB7185']
const RIBBON_COLORS = ['#4ADE80', '#34D399', '#22D3EE', '#60A5FA']

export interface ConfettiSpec {
  count: number
  period: number
  life: number
  origin: number
  spread: number
}

export interface TrailSpec {
  count: number
  period: number
  radius: number
}

export interface GlyphSpec {
  markup: string
  period: number
  hold: number
}

export interface StateEffects {
  confetti?: ConfettiSpec
  trails?: TrailSpec
  glyph?: GlyphSpec
}

interface EffectsByState extends Partial<Record<CursorState, StateEffects>> {}

const GLYPH_BANG =
  '<path fill="{{GRADIENT}}" d="M99 58 Q99 43 114.3 43 Q129.6 43 129.6 58 L123 150 Q122 161 114.3 161 Q106.6 161 105.6 150 Z"/>' +
  '<circle fill="{{GRADIENT}}" cx="114.3" cy="188" r="15"/>'

const GLYPH_QUERY =
  '<path fill="none" stroke="{{GRADIENT}}" stroke-width="19" stroke-linecap="round" ' +
  'd="M88 76 A27 27 0 1 1 114.3 112 L114.3 132"/>' +
  '<circle fill="{{GRADIENT}}" cx="114.3" cy="170" r="13"/>'

export const EFFECTS: EffectsByState = {
  // Bounded by the viewBox's 15-unit margin: a piece thrown much past ~130 from centre is clipped mid-flight.
  celebrate: { confetti: { count: 16, period: 1500, life: 1300, origin: 74, spread: 54 } },
  excited: { confetti: { count: 9, period: 2000, life: 1100, origin: 72, spread: 44 } },
  laughing: { confetti: { count: 7, period: 2400, life: 1000, origin: 70, spread: 38 } },

  orbit: { trails: { count: 3, period: 2600, radius: 128 } },
  radar: { trails: { count: 2, period: 2000, radius: 132 } },
  progress: { trails: { count: 3, period: 1800, radius: 124 } },
  loading: { trails: { count: 2, period: 2200, radius: 126 } },
  uploading: { trails: { count: 2, period: 1700, radius: 122 } },
  sending: { trails: { count: 2, period: 1500, radius: 120 } },
  receiving: { trails: { count: 2, period: 1500, radius: 120 } },

  alerting: { glyph: { markup: GLYPH_BANG, period: 2600, hold: 1100 } },
  notifying: { glyph: { markup: GLYPH_BANG, period: 4200, hold: 900 } },
  confused: { glyph: { markup: GLYPH_QUERY, period: 5200, hold: 1200 } },
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function poolPaths(layer: SVGGElement, count: number): SVGPathElement[] {
  while (layer.childNodes.length > count) layer.removeChild(layer.lastChild!)
  while (layer.childNodes.length < count) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('fill', 'none')
    layer.appendChild(path)
  }
  return Array.from(layer.querySelectorAll<SVGPathElement>(':scope > path'))
}

function drawConfetti(
  layer: SVGGElement,
  spec: ConfettiSpec,
  elapsed: number,
  strength: number,
  cx: number,
  cy: number
) {
  const paths = poolPaths(layer, spec.count)
  for (let i = 0; i < spec.count; i++) {
    const path = paths[i]
    const seedA = hash01(i + 1)
    const seedB = hash01(i + 41)
    const seedC = hash01(i + 91)

    const t = (((elapsed + seedC * spec.period) % spec.period) / spec.life) * 1
    if (t > 1) {
      path.setAttribute('opacity', '0')
      continue
    }

    const angle = seedA * TAU
    const travel = spec.spread * (0.45 + seedB * 0.55) * (1 - (1 - t) * (1 - t))
    const distance = (spec.origin + travel) * strength
    const gravity = 34 * strength * t * t
    const x = cx + Math.cos(angle) * distance
    const y = cy + Math.sin(angle) * distance + gravity
    const length = 11 + seedB * 12
    const spin = angle + (seedC - 0.5) * 5 * t
    const ex = x + Math.cos(spin) * length
    const ey = y + Math.sin(spin) * length
    const bend = (seedA - 0.5) * length * 0.7
    const mx = (x + ex) / 2 - Math.sin(spin) * bend
    const my = (y + ey) / 2 + Math.cos(spin) * bend

    path.setAttribute('d', `M${x.toFixed(1)} ${y.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`)
    path.setAttribute('stroke', CONFETTI_COLORS[i % CONFETTI_COLORS.length])
    path.setAttribute('stroke-width', (4 + seedB * 2.4).toFixed(1))
    path.setAttribute('opacity', (t < 0.12 ? t / 0.12 : 1 - (t - 0.12) / 0.88).toFixed(3))
  }
}

function drawTrails(
  layer: SVGGElement,
  spec: TrailSpec,
  elapsed: number,
  strength: number,
  cx: number,
  cy: number
) {
  const paths = poolPaths(layer, spec.count)
  const SAMPLES = 12
  for (let i = 0; i < spec.count; i++) {
    const path = paths[i]
    const seedA = hash01(i + 3)
    const seedB = hash01(i + 29)
    const direction = i % 2 === 0 ? 1 : -1
    const period = spec.period * (0.8 + seedA * 0.5)
    const radius = spec.radius * strength * (0.78 + seedB * 0.4)
    const start = direction * (elapsed / period) * TAU + seedA * TAU
    const span = 0.85 + seedB * 0.7

    let d = ''
    for (let s = 0; s <= SAMPLES; s++) {
      const k = s / SAMPLES
      const angle = start + span * k
      const r = radius * (1 + Math.sin(k * Math.PI) * 0.14)
      const x = cx + Math.cos(angle) * r
      const y = cy + Math.sin(angle) * r * 0.78
      d += (s === 0 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1)
    }
    path.setAttribute('d', d)
    path.setAttribute('stroke', RIBBON_COLORS[i % RIBBON_COLORS.length])
    path.setAttribute('stroke-width', (5 + seedA * 3).toFixed(1))
    path.setAttribute('opacity', '0.85')
  }
}

function glyphAmount(spec: GlyphSpec, elapsed: number): number {
  const position = elapsed % spec.period
  const start = spec.period - spec.hold
  if (position < start) return 0
  const into = position - start
  const remaining = spec.hold - into
  return Math.max(0, Math.min(1, Math.min(into, remaining) / GLYPH_EASE_MS))
}

export interface EffectFrame {
  trails: SVGGElement | null
  confetti: SVGGElement | null
  glyph: SVGGElement | null
  bodyContent: SVGGElement | null
  state: CursorState
  elapsed: number
  strength: number
  paint: string
  showEffects: boolean
  showGlyphs: boolean
}

export function updateEffects(frame: EffectFrame) {
  const spec = EFFECTS[frame.state]
  const centre = FACE_BOX / 2
  const strength = frame.strength

  if (frame.trails) {
    if (spec?.trails && frame.showEffects && strength > 0) {
      drawTrails(frame.trails, spec.trails, frame.elapsed, strength, centre, centre)
    } else if (frame.trails.childNodes.length) {
      frame.trails.replaceChildren()
    }
  }

  if (frame.confetti) {
    if (spec?.confetti && frame.showEffects && strength > 0) {
      drawConfetti(frame.confetti, spec.confetti, frame.elapsed, strength, centre, centre)
    } else if (frame.confetti.childNodes.length) {
      frame.confetti.replaceChildren()
    }
  }

  if (frame.glyph && frame.bodyContent) {
    if (spec?.glyph && frame.showGlyphs) {
      const amount = glyphAmount(spec.glyph, frame.elapsed)
      const markup = spec.glyph.markup.replace(/\{\{GRADIENT\}\}/g, frame.paint)
      if (frame.glyph.getAttribute('data-glyph') !== markup) {
        frame.glyph.setAttribute('data-glyph', markup)
        frame.glyph.innerHTML = markup
      }
      frame.glyph.style.opacity = String(amount)
      const scale = 0.72 + 0.28 * amount
      frame.glyph.setAttribute(
        'transform',
        `translate(${centre} ${centre}) scale(${scale.toFixed(3)}) translate(${-centre} ${-centre})`
      )
      frame.bodyContent.style.opacity = String(1 - amount)
    } else {
      if (frame.glyph.getAttribute('data-glyph')) {
        frame.glyph.removeAttribute('data-glyph')
        frame.glyph.replaceChildren()
      }
      frame.glyph.style.opacity = '0'
      frame.bodyContent.style.opacity = '1'
    }
  }
}


export type CursorState =
  | "sleeping"
  | "waking"
  | "idle"
  | "listening"
  | "thinking"
  | "searching"
  | "working"
  | "excited"
  | "surprised"
  | "suspicious"
  | "angry"
  | "drowsy"
  | "happy"
  | "curious"
  | "confused"
  | "bored"
  | "proud"
  | "shy"
  | "sad"
  | "laughing"
  | "scared"
  | "playful"
  | "celebrate"
  | "orbit"
  | "radar"
  | "progress"
  | "spawning"
  | "humming"
  | "loading"
  | "dictating"
  | "sending"
  | "receiving"
  | "uploading"
  | "writing"
  | "notifying"
  | "alerting"
  | "bouncing"
  | "dragging"
  | "powering-down"

export const POOLS = {
  sleeping: [22, 13, 4],
  waking: [13],
  idle: [6, 0, 8],
  listening: [1, 10, 19],
  thinking: [17, 8, 16, 14, 5],
  searching: [20, 15, 9, 3, 12, 18],
  working: [10, 7, 16, 11],
  excited: [2, 17, 21, 3, 11],
  surprised: [21, 3],
  suspicious: [5, 14, 23],
  angry: [7, 16],
  drowsy: [22, 4, 13],
  happy: [19, 2, 11, 17],
  curious: [21, 3, 0, 15],
  confused: [8, 14, 5],
  bored: [0, 4, 22],
  proud: [2, 15, 8],
  shy: [24, 0, 13],
  sad: [22, 4, 13],
  laughing: [2, 11, 17],
  scared: [21, 3],
  playful: [2, 17, 11, 8],
  celebrate: [2, 8, 17],
  orbit: [6, 0, 8],
  radar: [6, 0, 8],
  progress: [6, 0, 8],
  spawning: [3, 0],
  humming: [6, 0, 8],
  loading: [6, 0, 8],
  dictating: [1, 10, 19],
  sending: [6, 0, 8],
  receiving: [19, 0, 8],
  uploading: [15, 9, 8],
  writing: [15, 9],
  notifying: [21, 3, 0],
  alerting: [21, 3],
  bouncing: [2, 17],
  dragging: [3, 15, 0],
  "powering-down": [22, 13],
} satisfies Record<CursorState, number[]>

const EXPR_CADENCE = {
  sleeping: [6000, 10000],
  waking: [800, 800],
  idle: [9000, 16000],
  listening: [2800, 5000],
  thinking: [2000, 3600],
  searching: [1000, 1800],
  working: [1800, 3200],
  excited: [1100, 2000],
  surprised: [2500, 4000],
  suspicious: [2600, 4500],
  angry: [2200, 3800],
  drowsy: [4000, 8000],
  happy: [2500, 4500],
  curious: [1800, 3200],
  confused: [2200, 3800],
  bored: [3500, 6000],
  proud: [3500, 6000],
  shy: [3000, 5500],
  sad: [4000, 7000],
  laughing: [1200, 2400],
  scared: [900, 1800],
  playful: [1500, 3000],
  celebrate: [1400, 2600],
  orbit: [4000, 8000],
  radar: [4000, 8000],
  progress: [4000, 8000],
  spawning: [1200, 1200],
  humming: [5000, 9000],
  loading: [6000, 10000],
  dictating: [4000, 8000],
  sending: [4000, 8000],
  receiving: [4000, 8000],
  uploading: [4000, 8000],
  writing: [4000, 8000],
  notifying: [1500, 2600],
  alerting: [2000, 3600],
  bouncing: [3000, 6000],
  dragging: [1600, 3000],
  "powering-down": [6000, 9000],
} satisfies Record<CursorState, [number, number]>

const BLINK = {
  sleeping: null,
  waking: null,
  idle: [6000, 14000],
  listening: [3000, 7000],
  thinking: [3500, 7000],
  searching: [1600, 4000],
  working: [2800, 5500],
  excited: [2000, 4000],
  surprised: [1800, 3500],
  suspicious: [4500, 8000],
  angry: [3500, 7000],
  drowsy: null,
  happy: [2500, 5000],
  curious: [2500, 5500],
  confused: [2800, 5500],
  bored: [4000, 8000],
  proud: [3500, 7000],
  shy: [3000, 6000],
  sad: [4000, 8000],
  laughing: [2500, 5000],
  scared: [1200, 3000],
  playful: [2000, 4500],
  celebrate: [2200, 4500],
  orbit: null,
  radar: null,
  progress: null,
  spawning: null,
  humming: [4000, 8000],
  loading: null,
  dictating: null,
  sending: null,
  receiving: null,
  uploading: null,
  writing: null,
  notifying: [2000, 4000],
  alerting: null,
  bouncing: null,
  dragging: [2200, 4500],
  "powering-down": null,
} satisfies Record<CursorState, [number, number] | null>

export const STATE_GROUPS = {
  "Cycle de vie": ["sleeping", "waking", "idle", "listening", "thinking", "searching", "working"],
  "Réactions": ["excited", "surprised", "suspicious", "angry", "drowsy", "happy", "curious", "confused", "bored", "proud", "shy", "sad", "laughing", "scared", "playful", "celebrate"],
  "Morphes agent": ["orbit", "radar", "progress"],
  "Cycle produit": ["spawning", "humming", "loading", "dictating", "writing", "sending", "receiving", "uploading", "notifying", "alerting", "dragging", "bouncing", "powering-down"],
} satisfies Record<string, CursorState[]>

const isCursorState = (state: string): state is CursorState => state in POOLS
export const CURSOR_STATES = Object.keys(POOLS).filter(isCursorState)


const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))
const noTimestamp = (): number | null => null

const toPath = (ring: Ring) =>
  'M' + ring.map(p => p[0].toFixed(2) + ' ' + p[1].toFixed(2)).join('L') + 'Z'

const clone = (rings: Ring[]): Ring[] =>
  rings.map(r => r.map((p): [number, number] => [p[0], p[1]]))

const ringCentre = (ring: Ring): [number, number] => {
  let x = 0
  let y = 0
  for (const p of ring) {
    x += p[0]
    y += p[1]
  }
  return [x / ring.length, y / ring.length]
}

export function mouthPath(frame: { x: number; y: number; angle: number }, spec: number[]) {
  const ca = Math.cos(frame.angle)
  const sa = Math.sin(frame.angle)
  const at = (lx: number, ly: number): [number, number] => [
    frame.x + lx * ca - ly * sa,
    frame.y + lx * sa + ly * ca,
  ]
  const a = at(-spec[0], 0)
  const c = at(0, spec[1])
  const b = at(spec[0], 0)
  return (
    'M' + a[0].toFixed(2) + ' ' + a[1].toFixed(2) +
    ' Q' + c[0].toFixed(2) + ' ' + c[1].toFixed(2) +
    ' ' + b[0].toFixed(2) + ' ' + b[1].toFixed(2)
  )
}

export const anchorTransform = (a: { x: number; y: number; scale: number }) =>
  `translate(${a.x} ${a.y}) scale(${a.scale}) translate(${-FACE_CENTRE[0]} ${-FACE_CENTRE[1]})`


export interface CursorAvatarProps {
  state?: CursorState
  expression?: number
  size?: number | string
  gaze?: { x?: number; y?: number }; glance?: { x?: number; y?: number }
  turn?: number
  lookAround?: number
  flip?: boolean
  spring?: number
  eyeScale?: number
  showMouth?: boolean
  mouthStroke?: number
  motion?: number
  effects?: boolean
  glyphs?: boolean
  autoBlink?: boolean
  autoExpression?: boolean
  /** Holds still: no loops, blinks or expression drift, until the pointer comes over it. A change of face still blends in. */
  resting?: boolean
  /** How far the eyes follow a nearby pointer, 0 to ignore it. */
  pointerGaze?: number
  silhouette?: CursorSilhouette
  gradient?: [string, string, string]
  picture?: string | null
  eyeColor?: string
  title?: string | null
  className?: string
  style?: React.CSSProperties
}

export interface CursorAvatarHandle {
  blink: () => void
  spin: (durationMs?: number) => void
  setExpression: (index: number) => void
}

const HOVER_SCOPE = 'a, button, [role="button"], [role="link"], [role="option"], [role="menuitem"]'
const POINTER_REACH = 2
const LOOK_SMOOTHING = 0.86
const LEAN_DEGREES = 3
const FIRST_HOVER_BLINK_MS: [number, number] = [250, 700]

const engagedMotion = ({ state, resting }: { state: CursorState; resting: boolean }): BodyMotion => {
  const own: BodyMotion = MOTION[state]
  return resting ? { ...MOTION.idle, tilt: own.tilt, settle: own.settle } : own
}

const between = ([lo, hi]: [number, number]) => lo + Math.random() * (hi - lo)

export const CursorAvatar = React.forwardRef<CursorAvatarHandle, CursorAvatarProps>(
  function CursorAvatar(
    {
      state = 'idle',
      expression,
      size = 160,
      gaze, glance,
      turn = 0,
      lookAround = 0.5,
      flip = false,
      spring = BLEND_OMEGA,
      eyeScale = 1,
      showMouth = true,
      mouthStroke = MOUTH_STROKE,
      motion,
      effects = true,
      glyphs = true,
      autoBlink = true,
      autoExpression = true,
      resting = false,
      pointerGaze = 0,
      silhouette = DEFAULT_SILHOUETTE,
      gradient = DEFAULT_GRADIENT, picture,
      eyeColor,
      title,
      className,
      style,
    },
    ref
  ) {
    const reactId = useId()
    const uid = useMemo(() => 'mascot' + reactId.replace(/[^a-zA-Z0-9]/g, ''), [reactId])
    const svg = useRef<SVGSVGElement | null>(null)
    const eye0 = useRef<SVGPathElement | null>(null)
    const eye1 = useRef<SVGPathElement | null>(null)
    const mouth = useRef<SVGPathElement | null>(null)
    const faceShift = useRef<SVGGElement | null>(null), gradRef = useRef<SVGLinearGradientElement | null>(null)
    const bodyGroup = useRef<SVGGElement | null>(null)
    const bodyContent = useRef<SVGGElement | null>(null)
    const trailLayer = useRef<SVGGElement | null>(null)
    const confettiLayer = useRef<SVGGElement | null>(null)
    const glyphLayer = useRef<SVGGElement | null>(null)
    const ticket = useRef<MascotTicket | null>(null)
    const wake = () => ticket.current?.wake(nextFrameAt(performance.now(), frameFloorMs(engine.current.props.sizePx, engine.current.hovered)))

    const reduced = usePrefersReducedMotion()
    const motionStrength = motion ?? (reduced ? 0 : 1)
    const paint = `url(#${uid}-grad)`
    const sizePx = typeof size === 'number' ? size : 160
    const props = {
      state, expression, gaze, glance, turn, flip, spring, eyeScale, resting, reduced, lookAround,
      motionStrength, effects, glyphs, autoBlink, paint, sizePx, compact: sizePx <= COMPACT_MASCOT_PX,
    }

    const engine = useRef({
      current: clone(EXPRESSIONS[0]),
      target: EXPRESSIONS[0],
      currentMouth: MOUTHS[0].slice(),
      targetMouth: MOUTHS[0],
      currentGaze: [...GAZE[0]],
      targetGaze: [...GAZE[0]],
      expression: 0,
      morph: 1,
      velocity: 0,
      travel: 0,
      drawn: false,
      blinkStart: noTimestamp(),
      nextBlinkAt: noTimestamp(),
      spinStart: noTimestamp(),
      spinDuration: 900,
      last: 0,
      stateStart: 0,
      lastState: state,
      seed: loopSeed(uid),
      blend: new PoseBlend(),
      shown: REST_POSE,
      poseKey: '',
      hovered: false,
      look: [0, 0],
      lookTarget: [0, 0],
      faceStale: true,
      faceMoving: false,
      effectsStill: '',
      props,
    })
    engine.current.props = props

    const selectExpression = (index: number) => {
      const e = engine.current
      const i = ((index % EXPRESSION_COUNT) + EXPRESSION_COUNT) % EXPRESSION_COUNT
      if (i === e.expression && e.morph >= 1) return
      const from = { rings: displayed(e), mouth: displayedMouth(e), gaze: displayedGaze(e) }
      e.current = from.rings
      e.currentMouth = from.mouth
      e.currentGaze = from.gaze
      e.target = EXPRESSIONS[i]
      e.targetMouth = MOUTHS[i]
      e.targetGaze = GAZE[i]
      e.travel = faceTravelUnits(from, { rings: e.target, mouth: e.targetMouth, gaze: e.targetGaze })
      e.expression = i
      e.morph = e.drawn ? 0 : 1
      e.velocity = 0
      e.last = performance.now()
      wake()
    }

    React.useImperativeHandle(
      ref,
      () => ({
        blink: () => {
          if (engine.current.props.reduced) return
          engine.current.blinkStart = performance.now()
          wake()
        },
        spin: (durationMs = 900) => {
          if (engine.current.props.reduced) return
          engine.current.spinDuration = durationMs
          engine.current.spinStart = performance.now()
          wake()
        },
        setExpression: selectExpression,
      }),
      []
    )

    useEffect(() => {
      selectExpression(expression ?? POOLS[state][0])
    }, [state, expression])

    useEffect(() => {
      if (!autoExpression || expression !== undefined || resting || reduced) return
      let timer: ReturnType<typeof setTimeout>
      const tick = () => {
        timer = setTimeout(() => {
          const pool = POOLS[state]
          const alternatives = pool.filter(x => x !== engine.current.expression)
          selectExpression(
            alternatives.length
              ? alternatives[Math.floor(Math.random() * alternatives.length)]
              : pool[0]
          )
          tick()
        }, between(EXPR_CADENCE[state]))
      }
      tick()
      return () => clearTimeout(timer)
    }, [state, autoExpression, expression, resting, reduced])

    useEffect(() => { engine.current.faceStale = true; wake() }, [state, expression, gaze?.x, gaze?.y, turn, eyeScale, lookAround, resting, reduced, motionStrength, effects, glyphs, paint, showMouth, size, autoBlink])
    useEffect(() => {
      const e = engine.current
      if (e.hovered) return
      const nx = !reduced && glance ? clamp(glance.x ?? 0, -1, 1) : 0, ny = !reduced && glance ? clamp(glance.y ?? 0, -1, 1) : 0
      if (nx === e.lookTarget[0] && ny === e.lookTarget[1]) return
      e.lookTarget = [nx, ny]; wake()
    }, [glance?.x, glance?.y, reduced])

    useEffect(() => {
      const el = svg.current
      if (!pointerGaze || reduced || !el) return
      const doc = el.ownerDocument
      const scope = el.parentElement?.closest(HOVER_SCOPE) ?? el
      let inside = false
      let following = false
      const stop = () => {
        if (!following) return
        following = false
        doc.removeEventListener('pointermove', follow)
        doc.documentElement.removeEventListener('pointerleave', stop)
        const e = engine.current
        const g = e.props.glance
        e.hovered = false
        e.lookTarget = !e.props.reduced && g ? [clamp(g.x ?? 0, -1, 1), clamp(g.y ?? 0, -1, 1)] : [0, 0]
        wake()
      }
      const follow = (event: PointerEvent) => {
        const box = el.getBoundingClientRect()
        const reach = Math.max(box.width, 1) * POINTER_REACH
        const dx = (event.clientX - box.left - box.width / 2) / reach
        const dy = (event.clientY - box.top - box.height / 2) / reach
        const distance = Math.hypot(dx, dy)
        if (!inside && distance > 1) return stop()
        const fit = (distance > 1 ? 1 / distance : 1) * pointerGaze
        const e = engine.current
        e.lookTarget = [dx * fit * (e.props.flip ? -1 : 1), dy * fit]
        wake()
      }
      const enter = (event: PointerEvent) => {
        if (event.pointerType === 'touch') return
        inside = true
        if (!following) {
          following = true
          doc.addEventListener('pointermove', follow, { passive: true })
          doc.documentElement.addEventListener('pointerleave', stop)
          const e = engine.current
          e.hovered = true
          e.nextBlinkAt = performance.now() + between(FIRST_HOVER_BLINK_MS)
        }
        follow(event)
      }
      const leave = (event: PointerEvent) => {
        inside = false
        if (following) follow(event)
      }
      scope.addEventListener('pointerenter', enter as EventListener)
      scope.addEventListener('pointerleave', leave as EventListener)
      return () => {
        scope.removeEventListener('pointerenter', enter as EventListener)
        scope.removeEventListener('pointerleave', leave as EventListener)
        stop()
      }
    }, [pointerGaze, reduced])

    useEffect(() => {
      const drawFace = (e: typeof engine.current, now: number, spinTurn: number) => {
        const p = e.props
        const g = displayedGaze(e)
        const look = p.lookAround ?? 0.35
        const ox = g[0] * look
        const oy = g[1] * look
        const rings = displayed(e).map(ring =>
          ring.map((pt): [number, number] => [pt[0] + ox, pt[1] + oy])
        )
        const gx = clamp(p.gaze?.x ?? 0, -1, 1) * GAZE_TRAVEL.x
        const gy = clamp(p.gaze?.y ?? 0, -1, 1) * GAZE_TRAVEL.y
        const radians = (((p.turn ?? 0) + spinTurn) * Math.PI) / 180
        const base = p.eyeScale ?? 1
        const blink = blinkScale(e, now)

        rings.forEach((ring, index) => {
          const el = index === 0 ? eye0.current : eye1.current
          if (!el) return
          const c = ringCentre(ring)
          const baseLongitude = Math.asin(clamp((c[0] - SPHERE_C) / SPHERE_R, -1, 1))
          const longitude = baseLongitude + radians
          const depth = Math.cos(longitude)
          const perspective = Math.max(depth, 0.02) / Math.max(Math.cos(baseLongitude), 0.02)
          put(el, 'd', toPath(ring))
          put(
            el,
            'transform',
            `translate(${(SPHERE_C + SPHERE_R * Math.sin(longitude) + gx).toFixed(2)} ${(
              c[1] + gy
            ).toFixed(2)}) scale(${clamp(perspective * base, 0.02, 2.4).toFixed(4)} ${clamp(
              blink * base,
              0.02,
              2.4
            ).toFixed(4)}) translate(${(-c[0]).toFixed(2)} ${(-c[1]).toFixed(2)})`
          )
          put(el, 'opacity', depth > 0.02 ? '1' : '0')
        })

        const mouthEl = mouth.current
        if (mouthEl) {
          const spec = displayedMouth(e)
          const frameGeom = mouthFrame(rings, spec)
          const baseLongitude = Math.asin(clamp((frameGeom.x - SPHERE_C) / SPHERE_R, -1, 1))
          const longitude = baseLongitude + radians
          const depth = Math.cos(longitude)
          const perspective = Math.max(depth, 0.02) / Math.max(Math.cos(baseLongitude), 0.02)
          put(mouthEl, 'd', mouthPath(frameGeom, spec))
          put(
            mouthEl,
            'transform',
            `translate(${(SPHERE_C + SPHERE_R * Math.sin(longitude) + gx).toFixed(2)} ${(
              frameGeom.y + gy
            ).toFixed(2)}) scale(${clamp(perspective, 0.02, 2.4).toFixed(4)} 1) translate(${(
              -frameGeom.x
            ).toFixed(2)} ${(-frameGeom.y).toFixed(2)})`
          )
          put(mouthEl, 'opacity', depth > 0.02 ? '1' : '0')
        }
      }

      const drawPose = (e: typeof engine.current, now: number, engaged: boolean) => {
        const p = e.props
        if (p.state !== e.lastState) {
          e.lastState = p.state
          e.stateStart = now
        }
        const motion = engagedMotion(p)
        const strength = p.motionStrength ?? 1
        const target = engaged
          ? bodyPose(motion, now - e.stateStart, strength, { seed: e.seed, compact: p.compact })
          : restPose(motion, strength)
        const key = `${p.state}|${engaged}`
        if (key !== e.poseKey) {
          if (e.poseKey && !motion.enter && !p.reduced) e.blend.retarget(now, e.shown, target)
          e.poseKey = key
        }
        const pose = e.blend.apply(now, target)
        pose.rotate += e.look[0] * LEAN_DEGREES
        e.shown = pose
        const pixel = p.compact ? VIEW_SPAN / p.sizePx / Math.max(globalThis.devicePixelRatio ?? 1, 1) : 0
        if (bodyGroup.current) put(bodyGroup.current, 'transform', poseTransform(pose, pixel) || null)
        if (faceShift.current) {
          const fx = pose.fx + e.look[0] * GAZE_TRAVEL.x
          const fy = e.look[1] * GAZE_TRAVEL.y
          put(faceShift.current, 'transform', Math.abs(fx) < 0.005 && Math.abs(fy) < 0.005 ? null : `translate(${fx.toFixed(2)} ${fy.toFixed(2)})`)
        }
        if (gradRef.current) put(gradRef.current, 'gradientTransform', specularTransform(e.look[0], e.look[1], pose.fx))
      }

      const drawEffects = (e: typeof engine.current, now: number, showEffects: boolean, showGlyphs: boolean) => {
        const p = e.props
        const spec = EFFECTS[p.state]
        const glyph = spec?.glyph && showGlyphs ? glyphAmount(spec.glyph, now - e.stateStart) : 0
        const still = `${p.state}|${showEffects}|${showGlyphs}|${glyph}|${p.paint}`
        if (!spec?.confetti && !spec?.trails && e.effectsStill === still) return
        e.effectsStill = still
        updateEffects({
          trails: trailLayer.current,
          confetti: confettiLayer.current,
          glyph: glyphLayer.current,
          bodyContent: bodyContent.current,
          state: p.state,
          elapsed: now - e.stateStart,
          strength: p.motionStrength ?? 1,
          paint: p.paint,
          showEffects,
          showGlyphs,
        })
      }

      const stepLook = (e: typeof engine.current, dt: number) => {
        const k = 1 - Math.pow(LOOK_SMOOTHING, dt * 60)
        let moving = false
        for (const axis of [0, 1]) {
          const gap = e.lookTarget[axis] - e.look[axis]
          if (Math.abs(gap) < 0.002) e.look[axis] = e.lookTarget[axis]
          else {
            e.look[axis] += gap * k
            moving = true
          }
        }
        return moving
      }

      const scheduleBlink = (e: typeof engine.current, now: number, engaged: boolean) => {
        const p = e.props
        const own = BLINK[p.state]
        const cadence = engaged && p.autoBlink && !p.reduced && own ? (p.resting ? HOVER_BLINK_MS : own) : null
        if (!cadence) {
          e.nextBlinkAt = null
          return
        }
        if (e.nextBlinkAt === null) e.nextBlinkAt = now + between(cadence)
        else if (now + FRAME_SLACK_MS >= e.nextBlinkAt) {
          e.blinkStart = now
          e.nextBlinkAt = now + between(cadence)
        }
      }

      const frame = (now: number): number => {
        const e = engine.current
        const p = e.props
        const dt = Math.min(Math.max(now - e.last, 0) / 1000, 0.05)
        const f = p.spring ?? BLEND_OMEGA
        e.last = now
        if (p.reduced || !e.drawn) {
          e.morph = 1
          e.velocity = 0
        }
        if (p.reduced) {
          e.blinkStart = null
          e.spinStart = null
        } else {
          e.velocity += (-2 * f * e.velocity - f * f * (e.morph - 1)) * dt
          e.morph += e.velocity * dt
          const settled = Math.abs(1 - e.morph) * e.travel < 0.05 && Math.abs(e.velocity) * e.travel < 0.5
          if (settled || !Number.isFinite(e.morph)) {
            e.morph = 1
            e.velocity = 0
          }
        }
        e.drawn = true

        const engaged = !p.reduced && (!p.resting || e.hovered)
        scheduleBlink(e, now, engaged)
        const lookMoving = stepLook(e, dt)

        let spinTurn = 0
        if (e.spinStart !== null) {
          const tt = (now - e.spinStart) / e.spinDuration
          if (tt >= 1) e.spinStart = null
          else spinTurn = 360 * tt
        }

        const faceMoving = () => e.morph < 1 || e.blinkStart !== null || e.spinStart !== null
        if (e.faceStale || e.faceMoving || faceMoving()) drawFace(e, now, spinTurn)
        e.faceStale = false
        e.faceMoving = faceMoving()
        drawPose(e, now, engaged)
        const showEffects = p.effects !== false && engaged && !p.resting && !p.compact
        const showGlyphs = p.glyphs !== false && engaged && !p.resting
        drawEffects(e, now, showEffects, showGlyphs)
        const due = nextMascotFrame(now, {
          motion: engagedMotion(p),
          effects: EFFECTS[p.state],
          stateElapsedMs: now - e.stateStart,
          strength: engaged ? p.motionStrength ?? 1 : 0,
          showEffects,
          showGlyphs,
          sizePx: p.sizePx,
          faceUnitsPerMs: morphUnitsPerMs(e.velocity, e.morph, f, e.travel),
          blinkingOrSpinning: e.blinkStart !== null || e.spinStart !== null || lookMoving,
          hovered: e.hovered,
          blending: e.blend.blending,
        })
        const blinkDue = e.nextBlinkAt === null ? Infinity : nextFrameAt(e.nextBlinkAt - FRAME_SLACK_MS - 0.01, frameFloorMs(p.sizePx, e.hovered))
        return Math.min(due, blinkDue)
      }

      engine.current.last = performance.now()
      const added = mascotClock().add(frame, svg.current)
      ticket.current = added
      return () => {
        added.remove()
        ticket.current = null
      }
    }, [])

    const dimension = typeof size === 'number' ? `${size}px` : size
    const label = title === undefined ? mascotLabel(silhouette.name) : title
    const body = useMemo(() => ({ __html: silhouette.body.replace(/\{\{GRADIENT\}\}/g, `url(#${uid}-grad)`) }), [silhouette.body, uid]), clip = useMemo(() => ({ __html: silhouette.clip }), [silhouette.clip])
    const cutFace = !eyeColor && !picture
    const ink = cutFace ? 'black' : eyeColor
    const face = (
      <g clipPath={`url(#${uid}-clip)`} visibility={picture ? 'hidden' : undefined}>
        <g transform={anchorTransform(silhouette.anchor)}><g ref={faceShift}>
          <path ref={eye0} fill={ink} /><path ref={eye1} fill={ink} />
          {showMouth && <path ref={mouth} fill="none" stroke={ink} strokeWidth={mouthStroke} strokeLinecap="round" />}
        </g></g>
      </g>
    )

    return (
      <svg
        ref={svg}
        viewBox={VIEW_BOX}
        width={dimension}
        height={dimension}
        className={className}
        style={style}
        role={label ? 'img' : undefined}
        aria-label={label ?? undefined}
        aria-hidden={label ? undefined : true}
      >
        <defs>
          <linearGradient ref={gradRef} id={`${uid}-grad`} x1="1" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={gradient[0]} />
            <stop offset="55%" stopColor={gradient[1]} />
            <stop offset="100%" stopColor={gradient[2]} />
          </linearGradient>
          {/* The fit goes on the clipPath itself: browsers ignore a <g> inside one, which is also why silhouette.clip is pre-flattened. */}
          <clipPath
            id={`${uid}-clip`}
            transform={silhouette.fit || undefined}
            dangerouslySetInnerHTML={clip}
          />
          {cutFace && <mask id={`${uid}-face`} maskUnits="userSpaceOnUse" x={-VIEW_SPAN} y={-VIEW_SPAN} width={VIEW_SPAN * 3} height={VIEW_SPAN * 3}>
            <rect x={-VIEW_SPAN} y={-VIEW_SPAN} width={VIEW_SPAN * 3} height={VIEW_SPAN * 3} fill="white" />{face}</mask>}
        </defs>
        <g transform={flip ? `translate(${FACE_BOX} 0) scale(-1 1)` : undefined}>
          <g ref={trailLayer} />
          <g ref={bodyGroup}>
          <g ref={bodyContent}>
          {picture ? <image href={picture} x="-15" y="-15" width={VIEW_SPAN} height={VIEW_SPAN} preserveAspectRatio="none" /> : <g mask={cutFace ? `url(#${uid}-face)` : undefined}>
            <g transform={silhouette.fit || undefined} dangerouslySetInnerHTML={body} />
          </g>}
          {!cutFace && face}
          </g>
          <g ref={glyphLayer} style={{ opacity: 0 }} />
          </g>
          <g ref={confettiLayer} />
        </g>
      </svg>
    )
  }
)


function displayed(e: { current: Ring[]; target: Ring[]; morph: number }): Ring[] {
  const m = clamp(e.morph, 0, 1)
  return e.current.map((ring, eye) =>
    ring.map((p, i): [number, number] => [
      p[0] + (e.target[eye][i][0] - p[0]) * m,
      p[1] + (e.target[eye][i][1] - p[1]) * m,
    ])
  )
}

const towards = (from: number[], to: number[], morph: number) => from.map((v, i) => v + (to[i] - v) * clamp(morph, 0, 1))
const displayedMouth = (e: { currentMouth: number[]; targetMouth: number[]; morph: number }) => towards(e.currentMouth, e.targetMouth, e.morph)
const displayedGaze = (e: { currentGaze: number[]; targetGaze: number[]; morph: number }) => towards(e.currentGaze, e.targetGaze, e.morph)

function blinkScale(e: { blinkStart: number | null }, now: number) {
  if (e.blinkStart === null) return 1
  const open = blinkOpenness(now - e.blinkStart)
  if (open === null) e.blinkStart = null
  return open ?? 1
}

export default CursorAvatar
