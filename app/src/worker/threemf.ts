// Reads a sliced Bambu Studio .3mf (a zip) and pulls out what the scheduler needs:
// estimated time and grams, filament type/colour, target printer, and the plate preview.
//
// Layout produced by Bambu Studio (verify against a real A1 export):
//   Metadata/slice_info.config   XML: <plate> with prediction (s), weight (g), <filament .../>
//   Metadata/plate_<n>.png       render of the plate (also plate_<n>_small.png, top_<n>.png)
//   Metadata/plate_<n>.gcode     the sliced G-code that the printer actually runs

import { unzipSync } from "fflate";
import type { FilamentUse } from "../shared/types.ts";

/** Bambu printer_model_id values -> human names. Unknown ids are shown raw. */
const MODEL_IDS: Record<string, string> = {
	N2S: "A1",
	N1: "A1 mini",
	C11: "P1P",
	C12: "P1S",
	"BL-P001": "X1 Carbon",
	"BL-P002": "X1",
	C13: "X1E",
	O1D: "H2D",
};

export interface Parsed3mf {
	plateIndex: number;
	estSeconds: number;
	estGrams: number;
	printerModel: string; // "A1", "A1 mini", or raw id, or "" if unknown
	filaments: FilamentUse[];
	material: string; // main filament type
	colorHex: string; // main filament colour
	supportUsed: boolean;
	outsidePlate: boolean;
	objectNames: string[];
	preview: Uint8Array | null;
	hasGcode: boolean;
}

export class NotSlicedError extends Error {}

function attrs(tag: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const m of tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) out[m[1]!] = m[2]!;
	return out;
}

export function parse3mf(bytes: Uint8Array): Parsed3mf {
	let files: Record<string, Uint8Array>;
	try {
		// Only decompress the small files we need; G-code can be large.
		files = unzipSync(bytes, {
			filter: (f) =>
				f.name === "Metadata/slice_info.config" ||
				/^Metadata\/(plate|top)_\d+(_small)?\.png$/.test(f.name),
		});
	} catch {
		throw new Error("This isn't a valid .3mf file (it couldn't be opened as a zip).");
	}
	const names = listZipNames(bytes);

	const sliceInfo = files["Metadata/slice_info.config"];
	if (!sliceInfo) {
		throw new NotSlicedError(
			"This .3mf hasn't been sliced. Open it in Bambu Studio, slice the plate, then use File → Export → Export plate sliced file.",
		);
	}
	const xml = new TextDecoder().decode(sliceInfo);

	// Pick the first plate that has a prediction (the sliced one).
	const plates = [...xml.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((m) => m[1]!);
	let chosen: string | undefined;
	let meta: Record<string, string> = {};
	for (const p of plates) {
		const md: Record<string, string> = {};
		for (const m of p.matchAll(/<metadata\s+[^>]*\/>/g)) {
			const a = attrs(m[0]);
			if (a.key) md[a.key] = a.value ?? "";
		}
		if (md.prediction && Number(md.prediction) > 0) {
			chosen = p;
			meta = md;
			break;
		}
	}
	if (!chosen) {
		throw new NotSlicedError(
			"No sliced plate found in this .3mf. Slice the plate in Bambu Studio and export it as a sliced file.",
		);
	}

	const plateIndex = Number(meta.index) || 1;
	const filaments: FilamentUse[] = [...chosen.matchAll(/<filament\s+[^>]*\/>/g)].map((m) => {
		const a = attrs(m[0]);
		return {
			type: (a.type || "PLA").toUpperCase(),
			colorHex: normaliseHex(a.color || "#FFFFFF"),
			grams: Number(a.used_g) || 0,
		};
	});
	const estGrams = Number(meta.weight) || filaments.reduce((s, f) => s + f.grams, 0);
	const main = [...filaments].sort((a, b) => b.grams - a.grams)[0];
	const objectNames = [...chosen.matchAll(/<object\s+[^>]*\/>/g)]
		.map((m) => attrs(m[0]).name)
		.filter((n): n is string => !!n);

	const preview =
		files[`Metadata/plate_${plateIndex}.png`] ??
		files[`Metadata/top_${plateIndex}.png`] ??
		files[`Metadata/plate_${plateIndex}_small.png`] ??
		Object.entries(files).find(([n]) => n.endsWith(".png"))?.[1] ??
		null;

	const modelId = meta.printer_model_id ?? "";
	return {
		plateIndex,
		estSeconds: Math.round(Number(meta.prediction)),
		estGrams: Math.round(estGrams * 100) / 100,
		printerModel: MODEL_IDS[modelId] ?? modelId,
		filaments,
		material: main?.type ?? "PLA",
		colorHex: main?.colorHex ?? "#FFFFFF",
		supportUsed: meta.support_used === "true",
		outsidePlate: meta.outside === "true",
		objectNames,
		preview,
		hasGcode: names.includes(`Metadata/plate_${plateIndex}.gcode`),
	};
}

function normaliseHex(c: string): string {
	const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(c.trim());
	return m ? `#${m[1]!.toUpperCase()}` : "#FFFFFF";
}

/** Lists file names from the zip central directory without decompressing anything. */
function listZipNames(bytes: Uint8Array): string[] {
	const names: string[] = [];
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	// Find the end-of-central-directory record.
	let eocd = -1;
	for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
		if (dv.getUint32(i, true) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) return names;
	const count = dv.getUint16(eocd + 10, true);
	let p = dv.getUint32(eocd + 16, true);
	const dec = new TextDecoder();
	for (let n = 0; n < count && p + 46 <= bytes.length; n++) {
		if (dv.getUint32(p, true) !== 0x02014b50) break;
		const nameLen = dv.getUint16(p + 28, true);
		const extraLen = dv.getUint16(p + 30, true);
		const commentLen = dv.getUint16(p + 32, true);
		names.push(dec.decode(bytes.subarray(p + 46, p + 46 + nameLen)));
		p += 46 + nameLen + extraLen + commentLen;
	}
	return names;
}
