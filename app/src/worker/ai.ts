// AI pre-print check. Rule-based warnings always run; when an ILMU API key is set, the
// model writes a short summary for the technician and can add warnings of its own.
// It only advises; it never blocks a submission.
//
// The ILMU API is assumed to be OpenAI-compatible (POST {base}/chat/completions).
// Confirm the base URL and model name against the ILMU docs and set ILMU_API_BASE,
// ILMU_MODEL and the ILMU_API_KEY secret.

import type { AiCheck } from "../shared/types.ts";
import { colourClose, colourName } from "./colours.ts";
import { fmtDuration, getSettings, type SpoolRow } from "./db.ts";
import type { Parsed3mf } from "./threemf.ts";

export async function prePrintCheck(env: Env, p: Parsed3mf, filename: string): Promise<AiCheck> {
	const { results: spools } = await env.DB.prepare(
		`SELECT * FROM spools WHERE archived = 0`,
	).all<SpoolRow>();
	const { results: printers } = await env.DB.prepare(
		`SELECT model FROM printers WHERE status != 'offline'`,
	).all<{
		model: string;
	}>();

	const settings = await getSettings(env.DB);
	const warnings: string[] = [];
	if (p.estSeconds > 6 * 3600) warnings.push(`Long print: about ${fmtDuration(p.estSeconds)}.`);
	if (p.estGrams > 150) warnings.push(`Uses a lot of filament: ${p.estGrams.toFixed(0)} g.`);
	if (p.outsidePlate) warnings.push("Part of the model is outside the build plate.");
	if (p.filaments.filter((f) => f.grams > 0).length > 1)
		warnings.push(
			"Uses more than one filament. The A1 printers here have no AMS, so it may need manual swaps.",
		);
	if (p.printerModel && printers.length && !printers.some((x) => x.model === p.printerModel))
		warnings.push(
			`Sliced for ${p.printerModel}, but the lab has ${[...new Set(printers.map((x) => x.model))].join(", ")}.`,
		);
	if (!p.printerModel) warnings.push("The file doesn't say which printer it was sliced for.");
	const matching = spools.filter((s) => s.material.toUpperCase() === p.material.toUpperCase());
	const strict = settings.colorMatch === "strict";
	const colour = colourName(p.colorHex);
	const sameColour = matching.filter((s) => colourClose(s.color_hex, p.colorHex));
	if (!matching.length) warnings.push(`No ${p.material} spool in stock.`);
	else if (strict && !sameColour.length)
		warnings.push(
			`No ${colour} ${p.material} spool in stock (there's ${[...new Set(matching.map((s) => colourName(s.color_hex)))].join(", ")}). It won't print until one is added or the lab matches by material only.`,
		);
	else if (!(strict ? sameColour : matching).some((s) => s.remaining_g >= p.estGrams))
		warnings.push(
			`No ${strict ? `${colour} ` : ""}${p.material} spool has ${p.estGrams.toFixed(0)} g left.`,
		);
	if (!p.hasGcode)
		warnings.push(
			"The sliced G-code wasn't found in the file. Export it with File → Export plate sliced file.",
		);

	const ruleSummary = warnings.length
		? `${warnings.length} thing${warnings.length > 1 ? "s" : ""} to check before approving.`
		: `Looks fine: ${fmtDuration(p.estSeconds)}, ${p.estGrams.toFixed(1)} g ${p.material}${p.supportUsed ? ", with supports" : ""}.`;

	if (!env.ILMU_API_KEY || !env.ILMU_API_BASE || !env.ILMU_MODEL || !settings.aiCheck) {
		return { source: "rules", summary: ruleSummary, warnings };
	}

	try {
		const facts = {
			filename,
			objects: p.objectNames.slice(0, 10),
			estimatedTime: fmtDuration(p.estSeconds),
			estimatedGrams: p.estGrams,
			filaments: p.filaments,
			slicedFor: p.printerModel || "unknown",
			supports: p.supportUsed,
			outsidePlate: p.outsidePlate,
			labPrinters: [...new Set(printers.map((x) => x.model))],
			spoolsInStock: spools.map((s) => ({
				material: s.material,
				colour: s.color_name,
				gramsLeft: Math.round(s.remaining_g),
			})),
			ruleWarnings: warnings,
		};
		const res = await fetch(`${String(env.ILMU_API_BASE).replace(/\/$/, "")}/chat/completions`, {
			method: "POST",
			headers: { authorization: `Bearer ${env.ILMU_API_KEY}`, "content-type": "application/json" },
			signal: AbortSignal.timeout(10_000),
			body: JSON.stringify({
				model: env.ILMU_MODEL,
				temperature: 0.2,
				messages: [
					{
						role: "system",
						content:
							"You help a busy university makerspace lab technician decide whether to approve a student's 3D print. " +
							"Given facts about a sliced Bambu Lab file, reply with JSON only: " +
							'{"summary": "<one sentence, max 25 words>", "warnings": ["<short warning>", ...]}. ' +
							"Only warn about real problems (failure risk, waste, wrong printer or material, very long prints). " +
							"Do not repeat the rule warnings already listed. Use at most 3 warnings.",
					},
					{ role: "user", content: JSON.stringify(facts) },
				],
			}),
		});
		if (!res.ok) throw new Error(`ILMU API ${res.status}`);
		const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
		const content = data.choices?.[0]?.message?.content ?? "";
		const json = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1)) as {
			summary?: string;
			warnings?: string[];
		};
		return {
			source: "ilmu",
			summary: (json.summary || ruleSummary).slice(0, 300),
			warnings: [
				...warnings,
				...(json.warnings ?? []).slice(0, 3).map((w) => String(w).slice(0, 200)),
			],
		};
	} catch (e) {
		console.error(
			"AI pre-print check failed, using rules only:",
			e instanceof Error ? e.message : e,
		);
		return { source: "rules", summary: ruleSummary, warnings };
	}
}
