// Unit tests for the pre-print check: rule warnings, the ILMU model's advice, and the fallback when ILMU fails.

import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { prePrintCheck } from "../src/worker/ai.ts";
import { parse3mf } from "../src/worker/threemf.ts";
import { login, make3mf, resetDemo } from "./helpers.ts";
import { outbound, responders } from "./setup.ts";

const noKey = { ...env, ILMU_API_KEY: undefined } as unknown as Env;

beforeAll(async () => {
	await resetDemo(await login("technician")); // seeded spools: white/black PLA on printers, red PLA, grey PETG
});

describe("rule checks (no ILMU key)", () => {
	it("passes an ordinary print with a summary and no warnings", async () => {
		const r = await prePrintCheck(noKey, parse3mf(make3mf({ seconds: 3600, grams: 20 })), "ok.3mf");
		expect(r).toMatchObject({
			source: "rules",
			summary: expect.stringContaining("Looks fine"),
			warnings: [],
		});
		expect(outbound).toHaveLength(0);
	});

	it("warns about long prints, heavy prints, parts off the plate, several filaments and missing G-code", async () => {
		const p = parse3mf(
			make3mf({
				seconds: 7 * 3600,
				grams: 200,
				outside: true,
				gcode: false,
				filaments: [
					{ type: "PLA", color: "#FFFFFF", grams: 150 },
					{ type: "PLA", color: "#000000", grams: 50 },
				],
			}),
		);
		const r = await prePrintCheck(noKey, p, "big.3mf");
		expect(r.source).toBe("rules");
		expect(r.warnings.join(" | ")).toMatch(
			/Long print.*\|.*a lot of filament.*\|.*outside the build plate.*\|.*more than one filament.*\|.*G-code wasn't found/,
		);
		expect(r.summary).toMatch(/5 things to check/);
	});

	it("warns when the file is sliced for a printer the lab doesn't have, or for no printer", async () => {
		expect(
			(await prePrintCheck(noKey, parse3mf(make3mf({ model: "C12" })), "p1s.3mf")).warnings,
		).toContainEqual(expect.stringMatching(/Sliced for P1S, but the hub has/));
		expect(
			(await prePrintCheck(noKey, parse3mf(make3mf({ model: "" })), "x.3mf")).warnings,
		).toContainEqual(expect.stringMatching(/doesn't say which printer/));
	});

	it("warns when no spool of that material is in stock, or none has enough left", async () => {
		expect(
			(await prePrintCheck(noKey, parse3mf(make3mf({ material: "TPU" })), "tpu.3mf")).warnings,
		).toContain("No TPU spool in stock.");
		expect(
			(
				await prePrintCheck(
					noKey,
					parse3mf(make3mf({ material: "PETG", color: "#8E9089", grams: 1200 })),
					"x.3mf",
				)
			).warnings,
		).toContain("No grey PETG spool has 1200 g left.");
	});

	it("warns when no spool of that colour is in stock, unless the lab matches by material only", async () => {
		const green = parse3mf(make3mf({ material: "PLA", color: "#00AE42" }));
		expect((await prePrintCheck(noKey, green, "green.3mf")).warnings).toContainEqual(
			expect.stringMatching(/^No green PLA spool in stock \(there's white, black, red\)/),
		);
		const tech = await login("technician");
		await tech.put("/settings", { colorMatch: "material_only" });
		expect((await prePrintCheck(noKey, green, "green.3mf")).warnings).toEqual([]);
		await tech.put("/settings", { colorMatch: "strict" });
	});
});

describe("ILMU check", () => {
	it("uses rules only when the lab has switched the AI check off", async () => {
		const tech = await login("technician");
		await tech.put("/settings", { aiCheck: false });
		const r = await prePrintCheck(env, parse3mf(make3mf()), "off.3mf");
		expect(r.source).toBe("rules");
		expect(outbound).toHaveLength(0);
		await tech.put("/settings", { aiCheck: true });
	});

	it("asks ILMU's model for a technician and a student version, each after the rule warnings", async () => {
		const r = await prePrintCheck(env, parse3mf(make3mf({ seconds: 7 * 3600 })), "long.3mf");
		expect(r.source).toBe("ilmu");
		expect(r.summary).toBe("Looks fine to print.");
		expect(r.warnings).toEqual([expect.stringMatching(/^Long print/), "Model warning."]);
		expect(r.forStudent).toEqual({
			summary: "Your print looks good.",
			warnings: [expect.stringMatching(/^Long print/), "Tip for you."],
		});

		expect(outbound).toHaveLength(1);
		const req = outbound[0]!;
		expect(req.url).toBe("https://api.ilmu.ai/v1/chat/completions");
		const body = req.body as { model: string; messages: { role: string; content: string }[] };
		expect(body.model).toBe("ilmu-glm-5.3-flash");
		const facts = JSON.parse(body.messages[1]!.content);
		expect(facts).toMatchObject({
			filename: "long.3mf",
			slicedFor: "A1",
			ruleWarnings: [expect.stringMatching(/^Long print/)],
		});
	});

	it("keeps at most three model warnings and accepts JSON wrapped in other text", async () => {
		responders.set("api.ilmu.ai", () =>
			Response.json({
				choices: [
					{
						message: {
							content:
								'Sure! ```json\n{"technician":{"summary":"ok","warnings":["a","b","c","d"]},"student":{"summary":"fine"}}\n```',
						},
					},
				],
			}),
		);
		const r = await prePrintCheck(env, parse3mf(make3mf()), "x.3mf");
		expect(r).toEqual({
			source: "ilmu",
			summary: "ok",
			warnings: ["a", "b", "c"],
			forStudent: { summary: "fine", warnings: [] },
		});
	});

	it("tries ILMU a second time before giving up", async () => {
		let calls = 0;
		responders.set("api.ilmu.ai", () =>
			++calls === 1
				? new Response("overloaded", { status: 503 })
				: Response.json({
						choices: [
							{
								message: {
									content: JSON.stringify({
										technician: { summary: "Second try.", warnings: [] },
										student: { summary: "Second try for you.", warnings: [] },
									}),
								},
							},
						],
					}),
		);
		const r = await prePrintCheck(env, parse3mf(make3mf()), "x.3mf");
		expect(calls).toBe(2);
		expect(r).toMatchObject({ source: "ilmu", summary: "Second try." });
	});

	it("falls back to the rule checks when ILMU returns an error", async () => {
		responders.set("api.ilmu.ai", () => new Response("overloaded", { status: 503 }));
		const r = await prePrintCheck(env, parse3mf(make3mf({ seconds: 7 * 3600 })), "x.3mf");
		expect(r.source).toBe("rules");
		expect(r.warnings).toEqual([expect.stringMatching(/^Long print/)]);
	});

	it("falls back to the rule checks when ILMU's answer isn't JSON", async () => {
		responders.set("api.ilmu.ai", () =>
			Response.json({ choices: [{ message: { content: "I can't help with that." } }] }),
		);
		expect((await prePrintCheck(env, parse3mf(make3mf()), "x.3mf")).source).toBe("rules");
	});

	it("falls back to the rule checks when ILMU can't be reached", async () => {
		responders.set("api.ilmu.ai", () => {
			throw new TypeError("network down");
		});
		expect((await prePrintCheck(env, parse3mf(make3mf()), "x.3mf")).source).toBe("rules");
	});
});
