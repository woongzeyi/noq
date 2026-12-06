// Filament colours: matching a sliced file's colour to a real spool, and naming a colour for people.

const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/** Slicer presets and real spools rarely share the exact hex, so near matches count. */
export function colourClose(a: string, b: string): boolean {
	const [x, y] = [rgb(a), rgb(b)];
	if (x.some(Number.isNaN) || y.some(Number.isNaN)) return a.toUpperCase() === b.toUpperCase();
	return Math.hypot(x[0]! - y[0]!, x[1]! - y[1]!, x[2]! - y[2]!) < 60;
}

const NAMES: [string, number, number, number][] = [
	["black", 0, 0, 0],
	["white", 255, 255, 255],
	["grey", 140, 140, 140],
	["silver", 192, 192, 192],
	["red", 200, 30, 30],
	["orange", 240, 130, 20],
	["yellow", 245, 215, 30],
	["green", 0, 160, 70],
	["teal", 0, 140, 140],
	["blue", 30, 80, 200],
	["light blue", 120, 180, 235],
	["purple", 120, 50, 160],
	["pink", 240, 130, 180],
	["brown", 120, 75, 40],
	["beige", 225, 205, 165],
];

/** The nearest everyday colour name for a hex colour, e.g. "#00AE42" → "green". */
export function colourName(hex: string): string {
	const c = rgb(hex);
	if (c.some(Number.isNaN)) return hex;
	let best = NAMES[0]!;
	let bestD = Infinity;
	for (const n of NAMES) {
		const d = Math.hypot(c[0]! - n[1], c[1]! - n[2], c[2]! - n[3]);
		if (d < bestD) [best, bestD] = [n, d];
	}
	return best[0];
}
