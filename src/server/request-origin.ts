import { configuredTailnetHost } from "../store/tailnet.ts";

/** The origin this request addressed: the server's own scheme plus the
 * Host header. Never trusts forwarded-origin headers. The one exception is
 * server config, not request data: when Host names the tailnet host our
 * launcher published (LH_TAILNET_HOST), the browser reached us through
 * `tailscale serve`, which terminates HTTPS — so the origin is https. */
export function addressedRequestOrigin(request: Request, env: Record<string, string | undefined> = process.env): string | undefined {
	try {
		const url = new URL(request.url);
		const host = request.headers.get("host") ?? url.host;
		const addressed = new URL(`${url.protocol}//${host}`);
		if (!["http:", "https:"].includes(addressed.protocol) || addressed.username || addressed.password || addressed.pathname !== "/" || addressed.search || addressed.hash) return;
		const tailnet = configuredTailnetHost(env);
		if (tailnet && addressed.hostname === tailnet) return new URL(`https://${addressed.host}`).origin;
		return addressed.origin;
	} catch { return; }
}
