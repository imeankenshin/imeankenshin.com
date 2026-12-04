/**
 * 「Xのポスト」ブロックのデータ。
 *
 * 記事の保存時に FxTwitter の API（https://api.fxtwitter.com）からポストを 1 回だけ取得し、
 * 描画に要る分だけをブロックの post に保存する（スナップショット）。サイトの描画では X に問い合わせない。
 * X の埋め込みスクリプトを使わないので、ページが軽く、元のポストが消えても内容が残る。
 * 画像だけは X の画像サーバー（pbs.twimg.com）から読む。
 */

/** Portable Text の _type */
export const X_POST_BLOCK_TYPE = "xPost";

/** 本文の断片。href があればリンク（URL・メンション・ハッシュタグ） */
export interface XPostTextPart {
	text: string;
	href?: string;
}

export interface XPostMedia {
	kind: "photo" | "video" | "gif";
	/** 画像の URL。動画と GIF はサムネイル */
	src: string;
	width: number;
	height: number;
	alt?: string;
}

/** 本文の URL のリンクカード。画像や動画が無いポストにだけ付く */
export interface XPostCard {
	url: string;
	title?: string;
	domain?: string;
	image?: string;
}

export interface XPostAuthor {
	name: string;
	/** @ の後ろ */
	screenName: string;
	avatar?: string;
	verified?: boolean;
}

export interface XPostContent {
	id: string;
	url: string;
	author: XPostAuthor;
	text: XPostTextPart[];
	/** ISO 8601 */
	createdAt: string;
	media: XPostMedia[];
	card?: XPostCard;
	/** 返信先のユーザー名（@ の後ろ） */
	replyingTo?: string;
	/** 本文の言語（ja・en など）。分からなければ無し */
	lang?: string;
}

export interface XPostSnapshot extends XPostContent {
	/** 引用したポスト。引用の中の引用は持たない */
	quote?: XPostContent;
	/** 取得した日時（ISO 8601） */
	fetchedAt: string;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export const FXTWITTER_API_HOST = "api.fxtwitter.com";
/** FxTwitter の API は、呼び出し元が分かる User-Agent が無いと 401 を返す */
export const X_POST_USER_AGENT = "EmDashXPostBlock/1.0";
/** FxTwitter からの取得を諦めるまでの時間 */
export const FETCH_TIMEOUT_MS = 8000;
const MAX_MEDIA = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** http(s) の URL だけを通す（javascript: などを弾く） */
export function toHttpUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	try {
		const url = new URL(value.trim());
		return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
	} catch {
		return undefined;
	}
}

// X・Twitter と、そのリンクを埋め込み用に書き換えるサービス（FxTwitter など）のホスト
const X_HOST = /^(?:(?:www|mobile)\.)?(?:x|twitter|fxtwitter|fixupx|vxtwitter|fixvx)\.com$/i;
// /ユーザー名/status/ID、/i/status/ID、/i/web/status/ID。後ろに /photo/1 などが続いてもよい
const STATUS_PATH = /^\/(?:i\/web|\w{1,15})\/status(?:es)?\/(\d{1,20})(?:\/|$)/;

/** ポストの URL から ID を取り出す。ポストの URL でなければ null */
export function parseXPostId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	try {
		const url = new URL(value.trim());
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		if (!X_HOST.test(url.hostname)) return null;
		return STATUS_PATH.exec(url.pathname)?.[1] ?? null;
	} catch {
		return null;
	}
}

const xUrl = (path: string) => `https://x.com/${path}`;

/**
 * FxTwitter の raw_text（本文と、URL・メンションなどの位置）を断片にする。
 * 位置は UTF-16 の添字。画像の t.co リンクは除き、URL は短縮前の URL と表示用の文字列にする。
 */
function toTextParts(rawText: unknown, fallbackText: unknown): XPostTextPart[] {
	const text = isRecord(rawText) && typeof rawText.text === "string" ? rawText.text : undefined;
	if (text === undefined) {
		return typeof fallbackText === "string" && fallbackText.trim()
			? [{ text: fallbackText.trim() }]
			: [];
	}

	// 返信の先頭の @ユーザー名 や末尾の画像リンクは表示範囲の外にある
	const range = isRecord(rawText) ? rawText.display_text_range : undefined;
	const [start, end] =
		Array.isArray(range) &&
		Number.isInteger(range[0]) &&
		Number.isInteger(range[1]) &&
		0 <= range[0] &&
		range[0] <= range[1] &&
		range[1] <= text.length
			? (range as [number, number])
			: [0, text.length];

	const facets = (isRecord(rawText) && Array.isArray(rawText.facets) ? rawText.facets : [])
		.filter(
			(facet): facet is { type: string; indices: [number, number] } & Record<string, unknown> =>
				isRecord(facet) &&
				typeof facet.type === "string" &&
				Array.isArray(facet.indices) &&
				Number.isInteger(facet.indices[0]) &&
				Number.isInteger(facet.indices[1]) &&
				start <= facet.indices[0] &&
				facet.indices[0] < facet.indices[1] &&
				facet.indices[1] <= end,
		)
		.toSorted((a, b) => a.indices[0] - b.indices[0]);

	const parts: XPostTextPart[] = [];
	const pushText = (value: string) => {
		if (!value) return;
		const last = parts.at(-1);
		if (last && !last.href) last.text += value;
		else parts.push({ text: value });
	};

	let cursor = start;
	for (const facet of facets) {
		const [from, to] = facet.indices;
		if (from < cursor) continue; // 重なっているものは無視する
		pushText(text.slice(cursor, from));
		cursor = to;
		const original = str(facet.original);
		const handle = original && /^\w{1,15}$/.test(original) ? original : undefined;
		switch (facet.type) {
			case "media":
				break;
			case "url": {
				const href = toHttpUrl(facet.replacement) ?? toHttpUrl(original);
				if (href) parts.push({ text: str(facet.display) ?? href, href });
				else pushText(text.slice(from, to));
				break;
			}
			case "mention":
				if (handle) parts.push({ text: text.slice(from, to), href: xUrl(handle) });
				else pushText(text.slice(from, to));
				break;
			case "hashtag":
				if (original)
					parts.push({
						text: text.slice(from, to),
						href: xUrl(`hashtag/${encodeURIComponent(original)}`),
					});
				else pushText(text.slice(from, to));
				break;
			default:
				pushText(text.slice(from, to));
		}
	}
	pushText(text.slice(cursor, end));

	// 画像リンクを除いた跡などの、前後の空白を落とす
	const first = parts[0];
	if (first && !first.href) first.text = first.text.trimStart();
	const last = parts.at(-1);
	if (last && !last.href) last.text = last.text.trimEnd();
	return parts.filter((part) => part.text);
}

function toMedia(media: unknown): XPostMedia[] {
	const all = isRecord(media) && Array.isArray(media.all) ? media.all : [];
	const items: XPostMedia[] = [];
	for (const item of all) {
		if (!isRecord(item)) continue;
		const kind =
			item.type === "photo" || item.type === "video" || item.type === "gif" ? item.type : undefined;
		const src = toHttpUrl(kind === "photo" ? item.url : item.thumbnail_url);
		const width = num(item.width);
		const height = num(item.height);
		if (!kind || !src || !width || !height) continue;
		const alt = str(item.altText);
		items.push({ kind, src, width, height, ...(alt && { alt }) });
		if (items.length === MAX_MEDIA) break;
	}
	return items;
}

function toCard(card: unknown): XPostCard | undefined {
	if (!isRecord(card)) return undefined;
	const url = toHttpUrl(card.url);
	if (!url) return undefined;
	const title = str(card.title);
	const domain = str(card.domain);
	const image = toHttpUrl(isRecord(card.image) ? card.image.url : undefined);
	return { url, ...(title && { title }), ...(domain && { domain }), ...(image && { image }) };
}

/** X は言語が無い・分からない本文に und・zxx・qme などを付ける。2 文字の言語コードだけを使う */
function toLang(value: unknown): string | undefined {
	return typeof value === "string" && /^[a-z]{2}$/.test(value) ? value : undefined;
}

function toContent(status: unknown): XPostContent | null {
	if (!isRecord(status) || typeof status.id !== "string" || !/^\d{1,20}$/.test(status.id)) {
		return null;
	}
	const author = status.author;
	if (!isRecord(author)) return null;
	const screenName = str(author.screen_name);
	if (!screenName || !/^\w{1,15}$/.test(screenName)) return null;

	const timestamp = num(status.created_timestamp);
	const created = timestamp ? new Date(timestamp * 1000) : new Date(String(status.created_at));
	if (Number.isNaN(created.getTime())) return null;

	const media = toMedia(status.media);
	// 画像や動画があると X もリンクカードを出さない
	const card = media.length === 0 ? toCard(status.card) : undefined;
	let text = toTextParts(status.raw_text, status.text);
	// 本文の最後の URL がリンクカードになっているときは、X と同じく本文からは消す
	const lastPart = text.at(-1);
	if (card && lastPart?.href === card.url) {
		text = text.slice(0, -1);
		const tail = text.at(-1);
		if (tail && !tail.href) tail.text = tail.text.trimEnd();
		text = text.filter((part) => part.text);
	}

	const avatar = toHttpUrl(author.avatar_url);
	const replyingTo = isRecord(status.replying_to) ? str(status.replying_to.screen_name) : undefined;
	const verified = isRecord(author.verification) && author.verification.verified === true;
	const lang = toLang(status.lang);
	return {
		id: status.id,
		url: xUrl(`${screenName}/status/${status.id}`),
		author: {
			name: str(author.name) ?? screenName,
			screenName,
			...(avatar && { avatar }),
			...(verified && { verified }),
		},
		text,
		createdAt: created.toISOString(),
		media,
		...(card && { card }),
		...(replyingTo && /^\w{1,15}$/.test(replyingTo) && { replyingTo }),
		...(lang && { lang }),
	};
}

/** FxTwitter の API（v2）の status をスナップショットにする。形が合わなければ null */
export function toXPostSnapshot(status: unknown, fetchedAt = new Date()): XPostSnapshot | null {
	const content = toContent(status);
	if (!content) return null;
	// 削除などで見られない引用（type: "tombstone"）は toContent が null を返すので付けない
	const quote = isRecord(status) ? toContent(status.quote) : null;
	return { ...content, ...(quote && { quote }), fetchedAt: fetchedAt.toISOString() };
}

/** FxTwitter からポストを取得する。見つからない・失敗した・timeoutMs を過ぎたときは null */
export async function fetchXPostSnapshot(
	id: string,
	fetch: Fetch,
	timeoutMs = FETCH_TIMEOUT_MS,
): Promise<XPostSnapshot | null> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	// signal が効かない fetch でも、この時間で必ず諦める（保存時の待ち時間の計算がこれを前提にしている）
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve(null);
		}, timeoutMs);
	});
	const request = (async () => {
		try {
			const response = await fetch(`https://${FXTWITTER_API_HOST}/2/status/${id}`, {
				headers: { Accept: "application/json", "User-Agent": X_POST_USER_AGENT },
				signal: controller.signal,
			});
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				return null;
			}
			const json: unknown = await response.json();
			const snapshot = toXPostSnapshot(isRecord(json) ? json.status : undefined);
			// 別のポストが返ってきたら使わない
			return snapshot?.id === id ? snapshot : null;
		} catch {
			return null;
		}
	})();
	try {
		return await Promise.race([request, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

function readText(value: unknown): XPostTextPart[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((part) => {
		if (!isRecord(part) || typeof part.text !== "string" || !part.text) return [];
		const href = toHttpUrl(part.href);
		return [href ? { text: part.text, href } : { text: part.text }];
	});
}

function readContent(value: unknown): XPostContent | null {
	if (!isRecord(value) || typeof value.id !== "string" || !isRecord(value.author)) return null;
	const url = toHttpUrl(value.url);
	const screenName = str(value.author.screenName);
	const createdAt = str(value.createdAt);
	if (!url || !screenName || !createdAt || Number.isNaN(Date.parse(createdAt))) return null;
	const avatar = toHttpUrl(value.author.avatar);
	const media = (Array.isArray(value.media) ? value.media : []).flatMap((item): XPostMedia[] => {
		if (!isRecord(item)) return [];
		const kind =
			item.kind === "photo" || item.kind === "video" || item.kind === "gif" ? item.kind : undefined;
		const src = toHttpUrl(item.src);
		const width = num(item.width);
		const height = num(item.height);
		if (!kind || !src || !width || !height) return [];
		const alt = str(item.alt);
		return [{ kind, src, width, height, ...(alt && { alt }) }];
	});
	const card = isRecord(value.card)
		? toCard({ ...value.card, image: { url: value.card.image } })
		: undefined;
	const replyingTo = str(value.replyingTo);
	const lang = toLang(value.lang);
	return {
		id: value.id,
		url,
		author: {
			name: str(value.author.name) ?? screenName,
			screenName,
			...(avatar && { avatar }),
			...(value.author.verified === true && { verified: true }),
		},
		text: readText(value.text),
		createdAt,
		media: media.slice(0, MAX_MEDIA),
		...(card && { card }),
		...(replyingTo && { replyingTo }),
		...(lang && { lang }),
	};
}

/** ブロックに保存されたスナップショットを読む。壊れていれば null（描画は URL だけにする） */
export function readXPostSnapshot(value: unknown): XPostSnapshot | null {
	const content = readContent(value);
	if (!content || !isRecord(value)) return null;
	const quote = readContent(value.quote);
	const fetchedAt = str(value.fetchedAt) ?? content.createdAt;
	return { ...content, ...(quote && { quote }), fetchedAt };
}

/**
 * X の画像サーバーの画像を、表示する大きさの版にする。
 * 例: https://pbs.twimg.com/media/ABC.jpg?name=orig → https://pbs.twimg.com/media/ABC?format=jpg&name=small
 */
export function sizedTwimg(src: string, name: "small" | "medium"): string {
	try {
		const url = new URL(src);
		if (url.hostname !== "pbs.twimg.com" || !url.pathname.startsWith("/media/")) return src;
		const match = /^(\/media\/[\w-]+)\.(jpg|jpeg|png|webp)$/i.exec(url.pathname);
		const format = match?.[2]?.toLowerCase() ?? url.searchParams.get("format");
		if (!format) return src;
		return `https://pbs.twimg.com${match?.[1] ?? url.pathname}?format=${format}&name=${name}`;
	} catch {
		return src;
	}
}
