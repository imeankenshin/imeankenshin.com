import { defineMiddleware } from "astro:middleware";
import { LINK_PREVIEW_USER_AGENT } from "./utils/link-metadata";
import { htmlToMarkdown, prefersMarkdown } from "./utils/markdown";
import { canonicalizeHomeInSitemap } from "./utils/sitemap";

// Route rules also match failed renders. Run after the page and layout have
// contributed hints so a later layout cannot accidentally re-enable caching.
export const onRequest = defineMiddleware(async (context, next) => {
	const response = await next();
	// Image transforms own their browser cache policy; /[slug] must not add a
	// page TTL or page invalidation tags to the injected endpoint.
	if (context.url.pathname === "/_image") context.cache?.set(false);
	const isPreview =
		context.url.searchParams.has("_preview") || context.url.searchParams.has("_edit");
	// robots.txt can return a permissive fallback with status 200 on DB failure.
	// リンク先情報の取得（src/utils/link-metadata.ts）がこのサイト自身を読みに来たときは、
	// 再帰しないようリンクブロックを URL だけで描画している。その HTML を読者向けに保存しない。
	const isLinkPreviewFetch = context.request.headers.get("User-Agent") === LINK_PREVIEW_USER_AGENT;
	if (
		response.status >= 400 ||
		isPreview ||
		isLinkPreviewFetch ||
		context.url.pathname === "/robots.txt"
	) {
		context.cache?.set(false);
		// Redirects and fetched responses may have immutable headers in workerd.
		const uncached = new Response(response.body, response);
		uncached.headers.set("Cache-Control", isPreview ? "private, no-store" : "no-store");
		return uncached;
	}
	// EmDash's generated sitemap uses the CMS slug, which redirects on this site.
	if (
		response.ok &&
		response.body &&
		/^\/sitemap-pages(?:-\d+)?\.xml$/.test(context.url.pathname)
	) {
		const xml = await response.text();
		const canonicalXml = canonicalizeHomeInSitemap(xml);
		const sitemap = new Response(canonicalXml, response);
		if (canonicalXml !== xml) {
			sitemap.headers.delete("Content-Length");
			sitemap.headers.delete("ETag");
		}
		return sitemap;
	}
	if (isPublicPage(context.url.pathname, response)) {
		return negotiatePage(context.request, context.url, response);
	}
	return response;
});

/** Pages that have a Markdown version: rendered public HTML, not the admin UI. */
function isPublicPage(pathname: string, response: Response) {
	return (
		response.status === 200 &&
		!pathname.startsWith("/_emdash/") &&
		(response.headers.get("Content-Type") ?? "").startsWith("text/html")
	);
}

/**
 * Markdown for Agents: `Accept: text/markdown` gets the page as Markdown at the same URL.
 * The Workers cache in front of the Worker keys variants by the raw `Accept` value
 * (it does not normalize), so both variants carry `Vary: Accept` and the same cache tags.
 * The `Link` header advertises the Markdown version (RFC 8288) on the HTML.
 */
async function negotiatePage(request: Request, url: URL, response: Response) {
	const self = `<${url.pathname}${url.search}>`;
	const isRead = request.method === "GET" || request.method === "HEAD";
	if (!isRead || !prefersMarkdown(request.headers.get("Accept"))) {
		const html = new Response(response.body, response);
		html.headers.append("Vary", "Accept");
		html.headers.append("Link", `${self}; rel="alternate"; type="text/markdown"`);
		return html;
	}
	const markdown = new Response(htmlToMarkdown(await response.text(), url), response);
	markdown.headers.set("Content-Type", "text/markdown; charset=utf-8");
	markdown.headers.append("Vary", "Accept");
	markdown.headers.append("Link", `${self}; rel="alternate"; type="text/html"`);
	markdown.headers.delete("Content-Length");
	// A validator of the HTML must not validate the Markdown.
	markdown.headers.delete("ETag");
	return markdown;
}
