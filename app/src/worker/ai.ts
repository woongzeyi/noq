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

/** The whole check at once: rules, then ILMU when it's set up. */
export async function prePrintCheck(env: Env, p: Parsed3mf, filename: string): Promise<AiCheck> {
	const { rules, askAi } = await ruleCheck(env, p, filename);
	return askAi ? askAi() : rules;
}

/**
 * The rule checks, which take milliseconds, plus `askAi` when ILMU is set up and switched on. Uploads
 * show the rules straight away and run `askAi` in the background; it never throws and falls back to the
 * rules if ILMU fails twice.
 */
export async function ruleCheck(
	env: Env,
	p: Parsed3mf,
	filename: string,
): Promise<{ rules: AiCheck; askAi: (() => Promise<AiCheck>) | null }> {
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
			`Sliced for ${p.printerModel}, but the hub has ${[...new Set(printers.map((x) => x.model))].join(", ")}.`,
		);
	if (!p.printerModel) warnings.push("The file doesn't say which printer it was sliced for.");
	const matching = spools.filter((s) => s.material.toUpperCase() === p.material.toUpperCase());
	const strict = settings.colorMatch === "strict";
	const colour = colourName(p.colorHex);
	const sameColour = matching.filter((s) => colourClose(s.color_hex, p.colorHex));
	if (!matching.length) warnings.push(`No ${p.material} spool in stock.`);
	else if (strict && !sameColour.length)
		warnings.push(
			`No ${colour} ${p.material} spool in stock (there's ${[...new Set(matching.map((s) => colourName(s.color_hex)))].join(", ")}). It won't print until one is added or the hub matches by material only.`,
		);
	else if (!(strict ? sameColour : matching).some((s) => s.remaining_g >= p.estGrams))
		warnings.push(
			`No ${strict ? `${colour} ` : ""}${p.material} spool has ${p.estGrams.toFixed(0)} g left.`,
		);
	if (!p.hasGcode)
		warnings.push(
			"The sliced G-code wasn't found in the file. Export it with File → Export plate sliced file.",
		);

	const things = `${warnings.length} thing${warnings.length > 1 ? "s" : ""}`;
	const looksFine = `Looks fine: ${fmtDuration(p.estSeconds)}, ${p.estGrams.toFixed(1)} g ${p.material}${p.supportUsed ? ", with supports" : ""}.`;
	const ruleSummary = warnings.length ? `${things} to check before approving.` : looksFine;
	const rulesOnly: AiCheck = {
		source: "rules",
		summary: ruleSummary,
		warnings,
		forStudent: {
			summary: warnings.length ? `${things} to look at before you submit.` : looksFine,
			warnings,
		},
	};

	if (!env.ILMU_API_KEY || !env.ILMU_API_BASE || !env.ILMU_MODEL || !settings.aiCheck)
		return { rules: rulesOnly, askAi: null };

	const askAi = async (): Promise<AiCheck> => {
		for (let attempt = 1; ; attempt++) {
			try {
				return await callIlmu();
			} catch (e) {
				console.error(
					`AI pre-print check failed (attempt ${attempt}):`,
					e instanceof Error ? e.message : e,
				);
				if (attempt >= 2) return rulesOnly;
			}
		}
	};
	return { rules: rulesOnly, askAi };

	async function callIlmu(): Promise<AiCheck> {
		const facts = {
			filename,
			objects: p.objectNames.slice(0, 10),
			estimatedTime: fmtDuration(p.estSeconds),
			estimatedGrams: p.estGrams,
			filaments: p.filaments.map((f) => ({ ...f, colour: colourName(f.colorHex) })),
			slicedFor: p.printerModel || "unknown",
			supports: p.supportUsed,
			outsidePlate: p.outsidePlate,
			labPrinters: [...new Set(printers.map((x) => x.model))],
			labMatchesSpoolsBy: strict ? "material and colour" : "material only",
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
			signal: AbortSignal.timeout(12_000),
			body: JSON.stringify({
				model: env.ILMU_MODEL,
				temperature: 0.2,
				messages: [
					{
						role: "system",
						content: [
							"You check a student's sliced Bambu Lab 3D print for a university 3D printer hub.",
							"Write two versions of your check, one for each reader, and reply with JSON only:",
							'{"technician": {"summary": "...", "warnings": ["..."]}, "student": {"summary": "...", "warnings": ["..."]}}',
							"technician: for the lab technician deciding whether to approve. Summary: one sentence, at most 25 words, on what matters for approval. Warnings: failure risk, waste, wrong printer or material, prints that tie up a printer for long.",
							"student: for the student who uploaded the file and is about to submit it. Speak to them as 'you', in plain words. Summary: one sentence, at most 25 words. Warnings: only things they can fix or decide on before submitting (supports, orientation, material, a print that takes very long), each with what to do. Never mention approving, the technician's decision, or 'the student'.",
							"Both: only warn about real problems. The rule warnings in the facts are already shown to both readers, so don't repeat them in the warnings or the summary. At most 3 warnings each; use an empty list when there's nothing to add.",
						].join("\n"),
					},
					{ role: "user", content: JSON.stringify(facts) },
				],
			}),
		});
		if (!res.ok) throw new Error(`ILMU API ${res.status}`);
		const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
		const content = data.choices?.[0]?.message?.content ?? "";
		type Version = { summary?: string; warnings?: string[] };
		const json = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1)) as {
			technician?: Version;
			student?: Version;
		};
		const version = (
			v: Version | undefined,
			fallback: { summary: string; warnings: string[] },
		) => ({
			summary: String(v?.summary || fallback.summary).slice(0, 300),
			warnings: [
				...warnings,
				...(Array.isArray(v?.warnings) ? v.warnings : [])
					.slice(0, 3)
					.map((w) => String(w).slice(0, 200)),
			],
		});
		if (!json.technician && !json.student) throw new Error("ILMU reply had neither version");
		return {
			source: "ilmu",
			...version(json.technician, rulesOnly),
			forStudent: version(json.student, rulesOnly.forStudent!),
		};
	}
}
