/**
 * リンク先ページの情報（タイトル・説明・画像・ファビコン）。
 *
 * 本文の「リンク」ブロック（src/plugins/link-card）がメンション・ブックマーク表示に使う。
 * 描画時にリンク先の HTML の <head> を読み、結果は Cache API に保存する。
 * 取得できなかったときは null を返し、ブロックは URL だけで表示する。
 */

export interface LinkMetadata {
	title?: string;
	description?: string;
	/** og:image など、ページを代表する画像の URL */
	image?: string;
	/** ファビコンの URL */
	icon?: string;
}

/** リンク先に送る User-Agent。このサイト自身へのリンクで描画が再帰しないよう、受け取った側でも見る */
export const LINK_PREVIEW_USER_AGENT = "Mozilla/5.0 (compatible; LinkPreviewFetcher/1.0; +bot)";

const FETCH_TIMEOUT_MS = 4000;
/** <head> が終わらないページでも、ここまで読んだら打ち切る */
const MAX_HTML_BYTES = 512 * 1024;
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 7;
/** 失敗は短めに覚えておき、落ちているサイトを描画のたびに待たない */
const FAILURE_CACHE_TTL_SECONDS = 60 * 60;

/** http(s) の URL だけを通す。それ以外（javascript: など）や壊れた値は null */
export function parseHttpUrl(value: unknown, base?: string | URL): URL | null {
	if (typeof value !== "string" || !value.trim()) return null;
	try {
		const url = new URL(value.trim(), base);
		return url.protocol === "http:" || url.protocol === "https:" ? url : null;
	} catch {
		return null;
	}
}

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
		if (entity[0] !== "#") return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
		const code =
			entity[1]?.toLowerCase() === "x"
				? Number.parseInt(entity.slice(2), 16)
				: Number.parseInt(entity.slice(1), 10);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
	});
}

function collapse(text: string | undefined): string | undefined {
	return text?.replace(/\s+/g, " ").trim() || undefined;
}

/** タグの属性。値の文字参照（&amp; など）はここで 1 回だけ戻す */
function parseAttributes(tag: string): Record<string, string> {
	const attributes: Record<string, string> = {};
	for (const match of tag.matchAll(/([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
		const name = match[1]!.toLowerCase();
		attributes[name] ??= decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
	}
	return attributes;
}

// 属性の並び。引用符の中の ">" ではタグを終わらせない
const ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
// <head> を前から順に区切る。コメントと script などの中身は 1 つのかたまりとして読み飛ばすので、
// その中や属性値の中に書かれた <meta> や </head> は拾わない。閉じていなければ末尾までをその中身とみなす
const HEAD_TOKEN = new RegExp(
	[
		`<!--[\\s\\S]*?(?:-->|$)`,
		`<(script|style|template|title)\\b${ATTRS}>([\\s\\S]*?)(?:<\\/\\1\\s*>|$)`,
		`<(meta|link|base)\\b${ATTRS}>`,
		// 属性の途中で HTML が切れているタグ。続きが届くまで、その中の文字列を境界と見なさない
		`<(?:meta|link|base|script|style|template|title)\\b${ATTRS}(?:"[^"]*|'[^']*)?$`,
		`<\\/head\\s*>|<body\\b`,
	].join("|"),
	"gi",
);

interface ScannedHead {
	/** <meta>・<link>・<base> の属性。出てきた順 */
	tags: { name: string; attributes: Record<string, string> }[];
	title?: string;
	/** </head>（または <body>）まで読めたか。false なら HTML が途中で切れている */
	ended: boolean;
}

function scanHead(html: string): ScannedHead {
	const head: ScannedHead = { tags: [], ended: false };
	for (const match of html.matchAll(HEAD_TOKEN)) {
		const [token, rawTextName, rawText, tagName] = match;
		if (rawTextName) {
			if (rawTextName.toLowerCase() === "title") head.title ??= rawText;
		} else if (tagName) {
			head.tags.push({ name: tagName.toLowerCase(), attributes: parseAttributes(token) });
		} else if (/^<(?:\/head|body)/i.test(token)) {
			// <head> より後ろは見ない（本文のインライン SVG にも <title> がある）
			head.ended = true;
			break;
		}
	}
	return head;
}

/** HTML（<head> まであれば足りる）からリンク先の情報を取り出す。相対 URL は baseUrl から解決する */
export function parseLinkMetadata(html: string, baseUrl: string | URL): LinkMetadata {
	const head = scanHead(html);

	const meta = new Map<string, string>();
	// rel は空白区切り。"fluid-icon" や "mask-icon" はファビコンではないので、単語として一致するものだけ拾う
	let iconHref: string | undefined;
	let touchIconHref: string | undefined;
	let baseHref: string | undefined;
	for (const { name: tagName, attributes } of head.tags) {
		if (tagName === "meta") {
			const name = (attributes.property ?? attributes.name)?.toLowerCase();
			const content = collapse(attributes.content);
			if (name && content && !meta.has(name)) meta.set(name, content);
		} else if (tagName === "base") {
			baseHref ??= attributes.href;
		} else if (attributes.rel && attributes.href) {
			const tokens = attributes.rel.toLowerCase().split(/\s+/);
			if (tokens.includes("icon")) iconHref ??= attributes.href;
			// apple-touch-icon は大きい画像なので、ふつうのファビコンが無いときだけ使う
			else if (tokens.some((token) => token.startsWith("apple-touch-icon")))
				touchIconHref ??= attributes.href;
		}
	}

	// 相対 URL の基準。<base href> があればそれに従う
	const documentBase = parseHttpUrl(baseHref, baseUrl) ?? baseUrl;
	const resolve = (value: string | undefined) => parseHttpUrl(value, documentBase)?.href;

	return {
		title:
			meta.get("og:title") ??
			meta.get("twitter:title") ??
			collapse(head.title === undefined ? undefined : decodeEntities(head.title)),
		description:
			meta.get("og:description") ?? meta.get("description") ?? meta.get("twitter:description"),
		image: resolve(meta.get("og:image") ?? meta.get("twitter:image")),
		icon: resolve(iconHref ?? touchIconHref) ?? parseHttpUrl("/favicon.ico", baseUrl)?.href,
	};
}

/** レスポンスの先頭（</head> まで、最大 MAX_HTML_BYTES）を読む */
async function readHead(response: Response): Promise<Uint8Array> {
	const reader = response.body!.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	// タグは ASCII なので、文字コードが分かる前でも latin1 として区切れる
	const ascii = new TextDecoder("latin1");
	const texts: string[] = [];
	// 前のチャンクの末尾。チャンクをまたいだ "</head" + ">" も見つけられるよう、少しだけ持ち越す
	let carried = "";
	try {
		while (size < MAX_HTML_BYTES) {
			const { done, value } = await reader.read();
			if (done) break;
			// 上限をまたぐチャンクは、上限までで切る
			const chunk = value.subarray(0, MAX_HTML_BYTES - size);
			chunks.push(chunk);
			size += chunk.byteLength;
			const text = ascii.decode(chunk);
			texts.push(text);
			// 境界らしい文字列が届いたときだけ、全体を解析と同じ区切り方で確かめる（スクリプトやコメントの中の
			// "</head>" では止めない）。チャンクのたびに全体をつなげて走査すると、大きな <head> で遅くなる
			const arrived = carried + text;
			carried = arrived.slice(-8);
			if (/<\/head|<body/i.test(arrived) && scanHead(texts.join("")).ended) break;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** Shift_JIS や EUC-JP のページもあるので、ヘッダーか <meta> の charset で読む */
function decodeHtml(bytes: Uint8Array, contentType: string): string {
	const charset =
		/charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
		/<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i.exec(
			new TextDecoder("latin1").decode(bytes.subarray(0, 2048)),
		)?.[1];
	try {
		return new TextDecoder(charset ?? "utf-8").decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

async function fetchLinkMetadata(url: URL): Promise<LinkMetadata | null> {
	try {
		const response = await fetch(url, {
			headers: {
				Accept: "text/html,application/xhtml+xml",
				"User-Agent": LINK_PREVIEW_USER_AGENT,
			},
			redirect: "follow",
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		const contentType = response.headers.get("Content-Type") ?? "";
		if (!response.ok || !response.body || !/html/i.test(contentType)) {
			await response.body?.cancel().catch(() => {});
			return null;
		}
		const html = decodeHtml(await readHead(response), contentType);
		// リダイレクトされていたら、相対 URL は移動先から解決する
		const metadata = parseLinkMetadata(html, response.url || url);
		// 補った /favicon.ico しか無いなら、取れなかったものとして扱う（タイトルを JavaScript で入れるページなど）
		return metadata.title || metadata.description || metadata.image ? metadata : null;
	} catch {
		return null;
	}
}

/**
 * リンク先の情報を返す。結果は Cache API に保存する（成功は 1 週間、失敗は 1 時間）。
 *
 * request は描画中のページへのリクエスト。この関数自身が送ったリクエストの描画中なら
 * 何も取得しない（このサイトのページ同士がリンクし合っていても再帰しない）。
 */
export async function getLinkMetadata(
	href: string,
	request: Request,
): Promise<LinkMetadata | null> {
	const url = parseHttpUrl(href);
	if (!url) return null;
	if (request.headers.get("User-Agent") === LINK_PREVIEW_USER_AGENT) return null;

	// Cache API が使えない環境（caches が無い・キーを受け付けない）でも描画は続ける
	const cache = await Promise.resolve()
		.then(() => caches.open("link-metadata"))
		.catch(() => undefined);
	const cacheKey = `https://link-metadata.invalid/?url=${encodeURIComponent(url.href)}`;
	const cached = await cache?.match(cacheKey).catch(() => undefined);
	if (cached) {
		const stored = await cached.json<LinkMetadata | null>().catch(() => undefined);
		if (stored !== undefined) return stored;
	}

	const metadata = await fetchLinkMetadata(url);
	const maxAge = metadata ? CACHE_TTL_SECONDS : FAILURE_CACHE_TTL_SECONDS;
	await cache
		?.put(
			cacheKey,
			Response.json(metadata, { headers: { "Cache-Control": `public, max-age=${maxAge}` } }),
		)
		.catch(() => {});
	return metadata;
}
