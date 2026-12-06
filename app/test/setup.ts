// Intercepts outbound requests (AgentMail, Resend, Telegram, ILMU) so tests never reach a real service,
// and records them so tests can check what would have been sent.
import { afterEach, beforeEach, vi } from "vitest";

export interface Outbound {
	url: string;
	method: string;
	body: unknown;
}

/** Requests made by the Worker during the current test. */
export const outbound: Outbound[] = [];

/** Lets a test replace the canned response for a host. */
export const responders = new Map<string, (req: Outbound) => Response | Promise<Response>>();

const realFetch = globalThis.fetch;

function defaultResponse(url: URL, req: Outbound): Response {
	if (url.hostname === "api.telegram.org")
		return Response.json({ ok: true, result: { message_id: 4242 } });
	if (url.hostname === "api.agentmail.to")
		return Response.json({ message_id: "m1", thread_id: "t1" });
	if (url.hostname === "api.resend.com") return Response.json({ id: "r1" });
	if (url.hostname === "api.ilmu.ai")
		return Response.json({
			choices: [
				{
					message: {
						content: JSON.stringify({
							technician: { summary: "Looks fine to print.", warnings: ["Model warning."] },
							student: { summary: "Your print looks good.", warnings: ["Tip for you."] },
						}),
					},
				},
			],
		});
	throw new Error(`Unexpected outbound request in a test: ${req.method} ${url.href}`);
}

beforeEach(() => {
	outbound.length = 0;
	responders.clear();
	vi.spyOn(globalThis, "fetch").mockImplementation(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const url = new URL(request.url);
			// Requests to the Worker itself (SELF) and to local services go through untouched.
			if (url.hostname === "app.test" || url.hostname === "localhost")
				return realFetch(input, init);
			let body: unknown = null;
			const type = request.headers.get("content-type") ?? "";
			if (type.includes("json")) body = await request.clone().json();
			else if (type.includes("form"))
				body = Object.fromEntries((await request.clone().formData()).entries());
			const req = { url: request.url, method: request.method, body };
			outbound.push(req);
			const custom = responders.get(url.hostname);
			return custom ? custom(req) : defaultResponse(url, req);
		},
	);
});

afterEach(() => {
	vi.restoreAllMocks();
});
