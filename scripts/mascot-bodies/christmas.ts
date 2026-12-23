/**
 * The Christmas pack: Santa, reindeer, snowman, tree, elf, bauble, present, bell, gingerbread
 * man and stocking. Hats, trees and wrapping take the bot's colour; the reindeer and the
 * gingerbread man keep their own.
 *
 * Every drawing lives in a 240-unit square centred on x = 120.
 *
 * Loaded by `node --experimental-strip-types`, so only erasable type syntax.
 */

import { box, circle, ellipse, grow, intersect, mirror, polygon, polyStroke, smooth, stroke, subtract, union, type Field } from "./draw.ts"
import { GREY, INK, LIGHT_GREY, type Def } from "./carved.ts"

const SNOW = "#f7f4ef"
const SKIN = "#f4cfb4"
const GOLD = "#ffc93c"
const BERRY = "#d93a3f"
const HOLLY = "#2f9e5b"

type Point = [number, number]

/** A five-point star, point up. */
const star = (cx: number, cy: number, r: number): Field =>
  grow(polygon(Array.from({ length: 10 }, (_, i): Point => {
    const a = (Math.PI * i) / 5
    const rr = i % 2 ? r * 0.45 : r
    return [cx + rr * Math.sin(a), cy - rr * Math.cos(a)]
  })), 2.5)

/** A fur trim with a scalloped lower edge. */
const fur = (x0: number, y0: number, x1: number, y1: number): Field => {
  const r = (y1 - y0) / 2
  const n = Math.round((x1 - x0) / (r * 1.4))
  return smooth(3, box(x0, y0, x1, y1 - 4, r), ...Array.from({ length: n + 1 }, (_, i) => circle(x0 + ((x1 - x0) * i) / n, y1 - r * 0.8, r * 0.72)))
}

const santaHat = stroke([120, 96], [116, 46], [154, 18], [198, 46], 58, 7)
const santaPom = circle(200, 54, 17)
const santaHead = ellipse(120, 150, 72, 62)
const santaBrim = fur(36, 82, 204, 114)
const santaBeard = smooth(6,
  intersect(ellipse(120, 160, 82, 76), box(0, 164, 240, 240)),
  ...[-60, -30, 0, 30, 60].map((dx) => circle(120 + dx, 214 - Math.abs(dx) * 0.4, 22)),
)
const santaTache = smooth(4, mirror(ellipse(98, 166, 24, 12)))
const santaFace = subtract(santaHead, union(grow(santaBrim, 2), santaBeard))

const deerHead = smooth(10, ellipse(120, 142, 70, 72), ellipse(120, 194, 50, 36))
const deerEars = mirror(grow(polygon([[60, 118], [16, 100], [58, 146]]), 7))
const deerAntlers = mirror(union(
  polyStroke([[94, 80, 7], [80, 48, 6], [60, 16, 4.5]]),
  polyStroke([[82, 54, 5], [50, 44, 4]]),
  polyStroke([[70, 32, 4.5], [88, 10, 3.5]]),
))
const deerMuzzle = ellipse(120, 196, 50, 32)
const deerNose = circle(120, 178, 15)
const deerShine = circle(114, 172, 4.5)
const deerFace = subtract(deerHead, deerMuzzle)

const snowHead = circle(120, 140, 76)
const snowCrown = box(78, 6, 162, 70, 6)
const snowBrim = box(52, 62, 188, 76, 7)
const snowBand = intersect(snowCrown, box(0, 48, 240, 62))
const snowScarf = smooth(3, box(48, 196, 192, 222, 13), box(140, 206, 168, 250, 8))
const snowNose = grow(polygon([[116, 148], [116, 162], [160, 158]]), 3)
const snowFace = subtract(snowHead, union(grow(snowBrim, 2), grow(snowScarf, 2)))

const tree = smooth(4,
  grow(polygon([[120, 36], [172, 96], [68, 96]]), 6),
  grow(polygon([[120, 70], [200, 156], [40, 156]]), 6),
  grow(polygon([[120, 118], [220, 212], [20, 212]]), 6),
)
const treeTrunk = box(102, 200, 138, 242, 4)
const treeStar = star(120, 28, 24)
const treeBaubles: Array<[Field, string]> = [
  [union(circle(62, 204, 8), circle(186, 140, 7)), BERRY],
  [union(circle(178, 202, 8), circle(90, 98, 7)), GOLD],
  [union(circle(150, 102, 7), circle(52, 144, 7)), SNOW],
]

const elfHat = stroke([120, 96], [120, 50], [98, 20], [56, 16], 54, 6)
const elfBell = circle(50, 18, 11)
const elfBrim = box(42, 84, 198, 106, 11)
const elfHead = ellipse(120, 156, 66, 64)
const elfEars = mirror(grow(polygon([[64, 140], [14, 112], [62, 176]]), 4))
const elfFace = subtract(elfHead, grow(elfBrim, 2))

const bauble = circle(120, 144, 88)
const baubleCap = box(96, 40, 144, 64, 5)
const baubleLoop = subtract(circle(120, 30, 13), circle(120, 30, 7.5))
const baubleBands = intersect(bauble, union(box(0, 86, 240, 96), box(0, 196, 240, 206)))
const baubleDots = intersect(bauble, union(...[44, 80, 120, 160, 196].map((x) => circle(x, 216, 4))))

const giftBox = box(36, 110, 204, 234, 12)
const giftLid = box(26, 76, 214, 106, 10)
const giftRibbon = union(intersect(union(giftBox, giftLid), box(108, 0, 132, 240)))
const giftBow = smooth(3, mirror(grow(polygon([[120, 74], [72, 36], [70, 72]]), 7)), circle(120, 70, 12))

const bell = smooth(8,
  circle(120, 96, 66),
  polygon([[56, 100], [184, 100], [206, 190], [34, 190]]),
  box(20, 180, 220, 210, 14),
)
const bellLip = intersect(bell, box(0, 184, 240, 240))
const bellClapper = circle(120, 220, 16)
const hollyLeaves = mirror(grow(polygon([[116, 34], [68, 14], [62, 40]]), 5))
const hollyBerries = union(circle(111, 34, 8), circle(129, 34, 8), circle(120, 22, 8))

const GINGER = "#c27a3e"
const ginger = smooth(8,
  circle(120, 74, 62),
  ellipse(120, 172, 48, 46),
  polyStroke([[40, 162, 20], [200, 162, 20]]),
  mirror(polyStroke([[104, 198, 22], [84, 224, 19]])),
)
const icing = union(
  mirror(polyStroke([[32, 150, 2.6], [40, 160, 2.6], [32, 170, 2.6]])),
  mirror(polyStroke([[70, 216, 2.6], [82, 210, 2.6], [94, 218, 2.6]])),
)
const gingerButtons: Array<[Field, string]> = [[circle(120, 160, 8), BERRY], [circle(120, 188, 8), HOLLY]]

const stockingLeg = box(52, 60, 152, 178, 12)
const stocking = smooth(22, stockingLeg, ellipse(142, 192, 82, 44))
const stockingCuff = smooth(3, box(42, 22, 162, 72, 16))
const stockingToe = intersect(stocking, circle(226, 198, 38))
const stockingHeel = intersect(stocking, circle(52, 214, 32))
const stockingLoop = subtract(circle(54, 18, 13), circle(54, 18, 7.5))
const stockingFace = subtract(stocking, grow(stockingCuff, 2))

export const CHRISTMAS: Def[] = [
  {
    id: "santa", name: "Santa", paint: "bot", bone: null, face: santaFace,
    eyes: { cx: 120, cy: 138, dx: 28, w: 20, h: 36, round: 32, ink: INK, mouthY: 188 },
    parts: [[santaHat, "body"], [santaPom, SNOW], [santaHead, SKIN], [santaBeard, SNOW], [santaTache, SNOW], [santaBrim, SNOW]],
  },
  {
    id: "reindeer", name: "Reindeer", paint: "bone", bone: "#9c6239", face: deerFace,
    eyes: { cx: 120, cy: 132, dx: 28, w: 22, h: 40, round: 36, ink: INK, mouthY: 208 },
    parts: [[deerAntlers, "#d9b98c"], [deerEars, "#7f4c2a"], [deerHead, "body"], [deerMuzzle, "#d7a77a"], [deerNose, BERRY], [deerShine, "#ff9a9a"]],
  },
  {
    id: "snowman", name: "Snowman", paint: "pale", bone: null, face: snowFace,
    eyes: { cx: 120, cy: 120, dx: 28, w: 22, h: 40, round: 36, ink: INK, mouthY: 174 },
    parts: [[snowHead, "body"], [snowCrown, GREY], [snowBand, BERRY], [snowBrim, GREY], [snowScarf, "accent"], [snowNose, "#f08a24"]],
  },
  {
    id: "tree", name: "Tree", paint: "bot", bone: null, face: tree,
    eyes: { cx: 120, cy: 148, dx: 28, w: 22, h: 42, round: 38, ink: INK },
    parts: [[treeTrunk, "#7a4b2a"], [tree, "body"], ...treeBaubles, [treeStar, GOLD]],
  },
  {
    id: "elf", name: "Elf", paint: "bot", bone: null, face: elfFace,
    eyes: { cx: 120, cy: 148, dx: 26, w: 20, h: 38, round: 34, ink: INK },
    parts: [[elfEars, SKIN], [elfHat, "body"], [elfBell, GOLD], [elfHead, SKIN], [elfBrim, BERRY]],
  },
  {
    id: "bauble", name: "Bauble", paint: "bot", bone: null, face: bauble,
    eyes: { cx: 120, cy: 140, dx: 32, w: 26, h: 48, round: 42, ink: INK },
    parts: [[baubleLoop, LIGHT_GREY], [bauble, "body"], [baubleBands, GOLD], [baubleDots, SNOW], [baubleCap, "#c9b27a"]],
  },
  {
    id: "present", name: "Present", paint: "bot", bone: null, face: giftBox,
    eyes: { cx: 120, cy: 156, dx: 36, w: 24, h: 44, round: 40, ink: INK },
    parts: [[giftBox, "body"], [giftLid, "body"], [giftRibbon, SNOW], [giftBow, SNOW]],
  },
  {
    id: "bell", name: "Bell", paint: "bot", bone: null, face: bell,
    eyes: { cx: 120, cy: 116, dx: 30, w: 24, h: 46, round: 40, ink: INK },
    parts: [[bellClapper, GREY], [bell, "body"], [bellLip, GOLD], [hollyLeaves, HOLLY], [hollyBerries, BERRY]],
  },
  {
    id: "gingerbread", name: "Gingerbread", paint: "bone", bone: GINGER, face: circle(120, 74, 62),
    eyes: { cx: 120, cy: 66, dx: 24, w: 18, h: 34, round: 30, ink: INK },
    parts: [[ginger, "body"], [icing, SNOW], ...gingerButtons],
  },
  {
    id: "stocking", name: "Stocking", paint: "bot", bone: null, face: stockingFace,
    eyes: { cx: 102, cy: 116, dx: 24, w: 20, h: 38, round: 34, ink: INK },
    parts: [[stockingLoop, LIGHT_GREY], [stocking, "body"], [stockingToe, SNOW], [stockingHeel, SNOW], [stockingCuff, SNOW]],
  },
]
