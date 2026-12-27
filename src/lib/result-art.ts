export const scenes = ["alpine", "coast", "midnight"] as const;
export type Scene = typeof scenes[number];

// Export artwork has its own fixed palette so the PNG looks the same in every app skin.
export const palettes = {
  alpine: { sky: "#93dcd8", haze: "#fff0bb", sun: "#fff8d4", snow: "#fff5d8", far: "#75bcb1", ridge: "#449b95", hill: "#166b68", pine: "#083f42", lake: "#68c2b6", paper: "#fcfaf2", ink: "#112f2d", detail: "#314e49", accent: "#087563", rule: "#d6e2d9" },
  coast: { sky: "#ff9685", haze: "#ffe6ac", sun: "#fff5bd", snow: "#ffdaa6", far: "#f49370", ridge: "#d26759", hill: "#8d4854", pine: "#432e47", lake: "#f89976", paper: "#fff7ed", ink: "#412437", detail: "#68424a", accent: "#a83931", rule: "#f1d9cd" },
  midnight: { sky: "#171e50", haze: "#b591dd", sun: "#fff1bb", snow: "#c9cfee", far: "#8e8fd3", ridge: "#656db5", hill: "#393e86", pine: "#161b45", lake: "#777cce", paper: "#161931", ink: "#fffaf2", detail: "#d8dbf2", accent: "#99ece1", rule: "#38405f" },
};

export const ART_WIDTH = 380;
export const ART_HEIGHT = 112;
type Shape = { fill: string; d: string };

function fir(x: number, y: number, h: number): string {
  const a = h / 10;
  return `M${x} ${y-h}l${a*1.5} ${a*4}h-${a*0.8}l${a*1.5} ${a*3}h-${a}l${a*1.6} ${a*3}h-${a*5.6}l${a*1.6} -${a*3}h-${a}l${a*1.5} -${a*3}h-${a*0.8}Z`;
}

export function landscape(scene: Scene): Shape[] {
  const p = palettes[scene];
  const coast = scene === "coast";
  const night = scene === "midnight";
  const sky = night
    ? "M47 15l1 4 4 1-4 1-1 4-1-4-4-1 4-1ZM187 28l1 3 3 1-3 1-1 3-1-3-3-1 3-1ZM325 10l1 4 4 1-4 1-1 4-1-4-4-1 4-1ZM100 8h2v2h-2ZM280 16h2v2h-2ZM214 13h2v2h-2ZM146 30h2v2h-2ZM23 26h2v2h-2ZM355 25h2v2h-2Z"
    : "M0 24H44Q49 19 57 22Q69 11 81 22L101 24ZM151 38L169 36Q173 29 183 33Q192 24 202 35L222 38ZM300 23L322 20Q327 15 338 18Q351 6 365 18L380 20V23Z";
  const layers: Shape[] = [
    { fill: p.sun, d: sky },
    { fill: p.sun, d: "M262 42a23 23 0 1 1-46 0a23 23 0 1 1 46 0" },
    { fill: p.far, d: coast ? "M0 56Q46 30 102 56T178 64Q208 52 236 64Q310 42 380 54V78H0Z" : "M0 40L41 28 99 57 135 49 157 53 192 41 211 52 225 48 254 58 298 32 320 41 350 30 380 51V79H0Z" },
    { fill: p.ridge, d: coast ? "M0 48Q48 41 78 57Q106 60 137 74H0ZM380 41Q333 43 290 68L264 74H380Z" : "M0 45L47 54 87 29 96 31 114 12 128 28 136 27 151 39 167 42 209 73H0ZM380 32L340 37 320 29 294 51 281 49 252 73H380Z" },
  ];
  if (!coast) layers.push({ fill: p.snow, d: "M70 40L87 29 96 31 114 12 128 28 136 27 151 39 133 33 135 39 119 31 114 24 105 37 100 35 88 43 89 36ZM302 44L320 29 340 37 324 35 322 39 318 35Z" });
  layers.push(
    { fill: p.hill, d: "M0 37Q37 46 49 53Q105 49 133 64L173 73H0ZM380 38Q342 54 318 55Q298 62 263 74H380Z" },
    { fill: p.lake, d: "M0 72H380V112H0Z" },
    { fill: p.haze, d: "M182 73H280L232 76 254 77 210 79 222 77ZM203 82L252 81 261 83 233 83 211 85ZM175 89L243 87 223 90ZM107 83H147L151 84H110ZM268 91H288L296 92H267ZM202 96H227L224 97H194Z" },
    { fill: p.hill, d: "M0 76L133 74 170 76 86 78 119 81 0 89ZM380 74L274 76 313 78 290 81 380 85Z" },
    { fill: p.pine, d: "M0 60Q31 64 56 81L127 91 67 92 148 103 174 112H0ZM380 60L344 76 302 87 335 89 276 98 245 112H380Z" },
    { fill: p.pine, d: coast
      ? "M350 88Q350 47 320 22Q344 50 342 88ZM320 22Q289 4 270 32Q299 20 320 22Q284 22 283 53Q297 30 320 22Q301 43 314 58Q309 39 320 22Q333 23 353 47Q351 28 320 22Q351 15 369 24Q350 4 320 22Q302 0 287 5Q311 12 320 22ZM32 85Q36 56 54 44Q40 62 39 86ZM54 44Q26 31 16 50Q33 41 54 44Q39 24 27 25Q43 32 54 44Q66 24 86 31Q69 33 54 44Q78 38 86 57Q71 45 54 44Q72 55 66 71Q63 52 54 44"
      : fir(0,79,60)+fir(17,84,42)+fir(33,85,57)+fir(48,88,35)+fir(63,87,24)+fir(78,90,16)+fir(93,89,12)+fir(321,87,16)+fir(338,85,29)+fir(351,84,49)+fir(364,83,32)+fir(378,79,62) },
    { fill: p.pine, d: "M171 16Q178 16 181 20Q184 15 194 14Q185 17 181 24Q179 19 171 16ZM199 26Q204 25 207 28Q210 24 215 24Q210 26 207 31Q204 28 199 26Z" },
    { fill: p.paper, d: "M0 99Q58 111 142 105T280 104Q337 110 380 99V113H0Z" },
  );
  return layers;
}

export const cursor = "M2 13Q0 11 4 9L24 1Q29-1 28 4L22 25Q21 29 18 27L12 18Z";
export const eyes = "M13 10Q12 8 14 8L16 12Q17 14 15 14ZM19 8Q18 6 20 6L22 10Q23 12 21 12Z";

/** Align a price only when the entire line is a name and a currency amount. */
export function priceRow(text: string): { name: string; amount: string } | undefined {
  const match = /^([^·]+?)\s+·\s+((?:[A-Z]{3}\s+|\p{Sc}\s*)\d[\d.,\u00a0\u202f]*)$/u.exec(text);
  if (!match?.[1] || !match[2] || /[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text)) return undefined;
  return { name: match[1], amount: match[2] };
}
