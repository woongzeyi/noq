// Unit tests for the sliced .3mf parser (docs/PROJECT.md 5.5 step 1 and 5.9).

import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { NotSlicedError, parse3mf } from "../src/worker/threemf.ts";
import { PNG, make3mf } from "./helpers.ts";

describe("parse3mf", () => {
	it("reads time, grams, material, colour, printer model and the plate preview", () => {
		const p = parse3mf(
			make3mf({
				seconds: 4321,
				grams: 18.456,
				material: "petg",
				color: "#c12e1fff",
				model: "N2S",
				object: "Phone stand",
			}),
		);
		expect(p).toMatchObject({
			plateIndex: 1,
			estSeconds: 4321,
			estGrams: 18.46,
			material: "PETG",
			colorHex: "#C12E1F",
			printerModel: "A1",
			objectNames: ["Phone stand"],
			hasGcode: true,
			supportUsed: false,
			outsidePlate: false,
		});
		expect(p.preview).toEqual(PNG);
	});

	it("names known Bambu printer models and keeps unknown ids raw", () => {
		expect(parse3mf(make3mf({ model: "N1" })).printerModel).toBe("A1 mini");
		expect(parse3mf(make3mf({ model: "C12" })).printerModel).toBe("P1S");
		expect(parse3mf(make3mf({ model: "ZZ9" })).printerModel).toBe("ZZ9");
	});

	it("uses the sliced plate's number for the preview and G-code", () => {
		const p = parse3mf(make3mf({ plate: 3 }));
		expect(p.plateIndex).toBe(3);
		expect(p.preview).toEqual(PNG);
		expect(p.hasGcode).toBe(true);
	});

	it("picks the filament with the most grams as the main one", () => {
		const p = parse3mf(
			make3mf({
				grams: 30,
				filaments: [
					{ type: "PLA", color: "#000000", grams: 5 },
					{ type: "PETG", color: "#FF0000", grams: 25 },
				],
			}),
		);
		expect(p.material).toBe("PETG");
		expect(p.colorHex).toBe("#FF0000");
		expect(p.filaments).toHaveLength(2);
	});

	it("flags supports, parts outside the plate, and a missing preview or G-code", () => {
		const p = parse3mf(make3mf({ support: true, outside: true, preview: false, gcode: false }));
		expect(p.supportUsed).toBe(true);
		expect(p.outsidePlate).toBe(true);
		expect(p.preview).toBeNull();
		expect(p.hasGcode).toBe(false);
	});

	it("rejects a project that hasn't been sliced", () => {
		expect(() => parse3mf(make3mf({ sliced: false }))).toThrow(NotSlicedError);
	});

	it("rejects a sliced file with no plate prediction", () => {
		expect(() => parse3mf(make3mf({ seconds: 0 }))).toThrow(NotSlicedError);
	});

	it("rejects something that isn't a zip", () => {
		expect(() => parse3mf(strToU8("solid cube\nendsolid"))).toThrow(/isn't a valid .3mf/);
		expect(() => parse3mf(strToU8("solid cube\nendsolid"))).not.toThrow(NotSlicedError);
	});

	it("rejects a zip with no slice info", () => {
		expect(() => parse3mf(zipSync({ "readme.txt": strToU8("hi") }))).toThrow(NotSlicedError);
	});
});
