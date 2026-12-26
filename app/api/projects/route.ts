/**
 * GET  /api/projects — every `learn` project (live-probed status).
 * POST /api/projects — {action: "stop", path}: stop a running project.
 * Same-origin requests on loopback or the published tailnet host only
 * (src/server/projects.ts).
 */
import { projectList, projectsRequestAllowed, stopProject } from "@/src/server";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" };
const error = (message: string, status: number) => Response.json({ error: message }, { status, headers: HEADERS });

export async function GET(request: Request) {
	if (!projectsRequestAllowed(request, false)) return error("Projects require a same-origin LearnHarness request.", 403);
	return Response.json({ projects: await projectList() }, { headers: HEADERS });
}

export async function POST(request: Request) {
	if (!projectsRequestAllowed(request, true)) return error("Projects require a same-origin LearnHarness request.", 403);
	const body = (await request.json().catch(() => null)) as { action?: unknown; path?: unknown } | null;
	if (body?.action !== "stop" || typeof body.path !== "string") return error('Expected {action: "stop", path}.', 400);
	const outcome = await stopProject(body.path);
	return outcome.ok ? Response.json({ ok: true }, { headers: HEADERS }) : error(outcome.error, outcome.status);
}
