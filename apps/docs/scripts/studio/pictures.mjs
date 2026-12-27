// Every picture and clip in the docs, from pictures/AREA.mjs. Each file exports PICTURES (and CLIPS): which screen, what to press, which part to keep.
import { readdirSync } from 'node:fs';

const files = readdirSync(new URL('./pictures/', import.meta.url)).filter((name) => name.endsWith('.mjs')).sort();
const areas = await Promise.all(files.map((name) => import(`./pictures/${name}`)));
export const PICTURES = Object.assign({}, ...areas.map((area) => area.PICTURES));
export const CLIPS = Object.assign({}, ...areas.map((area) => area.CLIPS));
