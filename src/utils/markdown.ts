import { NodeHtmlMarkdown, type TranslatorConfigObject } from "node-html-markdown";
import { parse, type HTMLElement } from "node-html-parser";

/**
 * Whether a request asks for the Markdown version of a page (Markdown for Agents).
 * True when `text/markdown` is listed explicitly and its quality is at least that of
 * `text/html`, so `Accept: text/markdown, text/html` gets Markdown. HTML's quality comes
 * from its most specific range (`text/html`, then `text/*`, then `*\/*`, as in RFC 9110).
 * Wildcards never select Markdown: browsers send them, and HTML stays their default.
 */
export function prefersMarkdown(accept: string | null): boolean {
	if (!accept) return false;
	let markdown = 0;
	const html = new Map<string, number>();
	for (const range of accept.split(",")) {
		const [type = "", ...params] = range.split(";").map((part) => part.trim().toLowerCase());
		const qParam = params.find((param) => param.startsWith("q="));
		const q = qParam ? Number(qParam.slice(2)) || 0 : 1;
		if (type === "text/markdown") markdown = Math.max(markdown, q);
		else if (type === "text/html" || type === "text/*" || type === "*/*") {
			html.set(type, Math.max(html.get(type) ?? 0, q));
		}
	}
	const htmlQuality = html.get("text/html") ?? html.get("text/*") ?? html.get("*/*") ?? 0;
	return markdown > 0 && markdown >= htmlQuality;
}

// Not page content: interface, navigation (table of contents, adjacent posts) and
// decorative images (empty alt, such as avatars and the cover image).
const NON_CONTENT = [
	"script",
	"style",
	"noscript",
	"template",
	"svg",
	"button",
	"nav",
	"[hidden]",
	'[aria-hidden="true"]',
	'img[alt=""]',
	"img:not([alt])",
].join(", ");

// node-html-markdown percent-encodes `_` and `*` in link URLs (x.com/miyayu_jp becomes
// x.com/miyayu%5Fjp). Inside `(...)` only parentheses and spaces need escaping.
const escapeUrl = (url: string) =>
	url.replaceAll("(", "%28").replaceAll(")", "%29").replaceAll(" ", "%20");

const translators: TranslatorConfigObject = {
	a: ({ node, visitor }) => {
		const href = node.getAttribute("href");
		if (!href) return {};
		const title = node.getAttribute("title");
		return {
			postprocess: ({ content }) => content.replace(/(?:\r?\n)+/g, " "),
			childTranslators: visitor.instance.aTagTranslators,
			prefix: "[",
			postfix: `](${escapeUrl(href)}${title ? ` "${title.replaceAll('"', '\\"')}"` : ""})`,
		};
	},
	img: ({ node }) => {
		const src = node.getAttribute("src");
		if (!src || /^data:/i.test(src)) return { ignore: true };
		const alt = (node.getAttribute("alt") ?? "").replace(/[[\]\\]/g, "\\$&");
		return { content: `![${alt}](${escapeUrl(src)})`, recurse: false };
	},
};

const converter = new NodeHtmlMarkdown({ maxConsecutiveNewlines: 2 }, translators);

function absolutize(element: HTMLElement, attribute: string, base: URL) {
	const value = element.getAttribute(attribute);
	if (value === undefined) return;
	try {
		element.setAttribute(attribute, new URL(value, base).href);
	} catch {
		// Leave URLs the browser could not resolve either.
	}
}

/** Quotes a front matter value. A JSON string is a valid YAML double-quoted scalar. */
const yamlString = (value: string) => JSON.stringify(value);

/**
 * The Markdown version of a rendered page: front matter with the page's title,
 * description and canonical URL, then the content of `<main>`. The header, footer and
 * navigation are left out. Links and images use absolute URLs so the text stands alone.
 */
export function htmlToMarkdown(html: string, pageUrl: URL): string {
	const root = parse(html);
	const title = root.querySelector("title")?.textContent.trim();
	const description = root
		.querySelector('meta[name="description"]')
		?.getAttribute("content")
		?.trim();
	const canonical = root.querySelector('link[rel="canonical"]')?.getAttribute("href");
	const url = canonical ? new URL(canonical, pageUrl).href : pageUrl.href;

	const main = root.querySelector("main") ?? root.querySelector("body") ?? root;
	for (const element of main.querySelectorAll(NON_CONTENT)) element.remove();
	for (const link of main.querySelectorAll("a[href]")) {
		// Links left empty by the removals (icon-only links) carry nothing in Markdown.
		if (!link.textContent.trim() && !link.querySelector("img")) {
			link.remove();
			continue;
		}
		absolutize(link, "href", pageUrl);
	}
	for (const image of main.querySelectorAll("img[src]")) absolutize(image, "src", pageUrl);

	const frontMatter = [
		"---",
		...(title ? [`title: ${yamlString(title)}`] : []),
		...(description ? [`description: ${yamlString(description)}`] : []),
		`url: ${yamlString(url)}`,
		"---",
	].join("\n");
	const body = converter.translate(main.innerHTML).trim();
	return `${frontMatter}\n\n${body}\n`;
}
