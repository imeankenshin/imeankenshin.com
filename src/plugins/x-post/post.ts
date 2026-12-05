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
	/** 別のポストの画像を付けたときの、その画像のページ。無ければこのポストの画像のページ */
	href?: string;
}

/** 本文の URL のリンクカード。画像や動画が無いポストにだけ付く */
export interface XPostCard {
	url: string;
	title?: string;
	domain?: string;
	image?: string;
}

/** 投票。取得した時点の結果 */
export interface XPostPoll {
	/** percentage は小数第 1 位に丸めた値。count は票数（以前に保存したものには無い） */
	choices: { label: string; percentage: number; count?: number }[];
	totalVotes: number;
	/** 締め切り（ISO 8601） */
	endsAt?: string;
	/**
	 * 最終結果か。FxTwitter が締め切り後と答え（time_left_en が "Final results"）、かつ締め切りから
	 * POLL_FINAL_MARGIN_MS 以上たってから取得したときだけ true
	 */
	final?: true;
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
	poll?: XPostPoll;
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
/** X のユーザー名（@ の後ろ） */
const HANDLE = /^\w{1,15}$/;
/** ポストの ID */
const POST_ID = /^\d{1,20}$/;

/** 文字（コードポイント）単位の位置を UTF-16 の添字にする */
function codePointToUtf16(text: string, offset: number): number {
	let index = 0;
	for (let count = 0; count < offset && index < text.length; count++) {
		index += (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
	}
	return index;
}

const HTML_ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };

/**
 * X は本文の & < > を &amp; &lt; &gt; にして返す。元に戻した本文と、
 * 元の本文の UTF-16 の添字を戻した本文の添字にする関数を返す
 */
function unescapeHtml(raw: string): { text: string; fromRaw: (index: number) => number } {
	const map: number[] = [];
	let text = "";
	for (let i = 0; i < raw.length;) {
		const entity = /^&(?:amp|lt|gt);/.exec(raw.slice(i, i + 5))?.[0];
		const length = entity?.length ?? 1;
		for (let j = 0; j < length; j++) map[i + j] = text.length;
		text += entity ? HTML_ENTITIES[entity] : raw[i];
		i += length;
	}
	map[raw.length] = text.length;
	return { text, fromRaw: (index) => map[Math.min(index, raw.length)] ?? text.length };
}

const LINKED_FACETS = new Set(["media", "url", "mention", "hashtag"]);

/** facet（type は LINKED_FACETS のどれか）の位置の文字列が、facet の内容と合っているか */
function facetMatches(type: string, slice: string, original: string | undefined): boolean {
	if (type === "media" || type === "url") return slice === original;
	// X のユーザー名とハッシュタグは大文字小文字を区別しない
	return (
		(type === "mention" ? /^[@＠]/ : /^[#＃]/).test(slice) &&
		slice.slice(1).toLowerCase() === original?.toLowerCase()
	);
}

function isOffsetPair(value: unknown): value is [number, number] {
	return (
		Array.isArray(value) &&
		Number.isInteger(value[0]) &&
		Number.isInteger(value[1]) &&
		0 <= value[0] &&
		value[0] <= value[1]
	);
}

/**
 * FxTwitter の raw_text（本文と、URL・メンションなどの位置）を断片にする。
 * 画像の t.co リンクは除き、URL は短縮前の URL と表示用の文字列にする。
 *
 * 位置の数え方はポストによって違う（文字単位か UTF-16 か、&amp; などを戻す前か後か）。
 * 各 facet について、位置の文字列が facet の内容と合う数え方を探して使う。どれでも合わない facet
 * （長文のポストの画像の位置は短い版の本文のもの、など）は使わない。表示範囲は、facet で多く合った数え方で読む。
 * 票が並んだら（絵文字で増える単位と &amp; などで増える文字が偶然釣り合うと起きる）、表示範囲の終わりが
 * 本文の終わりに落ちる数え方を選ぶ。表示範囲の端がサロゲートペアの間に落ちる数え方は、表示範囲には使わない
 */
function toTextParts(rawText: unknown, fallbackText: unknown): XPostTextPart[] {
	const raw = isRecord(rawText) && typeof rawText.text === "string" ? rawText.text : undefined;
	if (raw === undefined) {
		return typeof fallbackText === "string" && fallbackText.trim()
			? [{ text: fallbackText.trim() }]
			: [];
	}
	const { text, fromRaw } = unescapeHtml(raw);
	// 位置の数え方の候補。どれも戻した本文の UTF-16 の添字にする
	const readings: ((offset: number) => number)[] = [
		(offset) => codePointToUtf16(text, offset),
		(offset) => fromRaw(codePointToUtf16(raw, offset)),
		(offset) => Math.min(offset, text.length),
		(offset) => fromRaw(offset),
	];

	type Facet = Record<string, unknown> & { type: string; indices: [number, number] };
	// facet ごとに、位置の文字列が内容と合う数え方をすべて挙げ、合った数え方に票を入れる
	const votes = readings.map(() => 0);
	const candidates: { facet: Facet; matched: number[] }[] = [];
	for (const facet of isRecord(rawText) && Array.isArray(rawText.facets) ? rawText.facets : []) {
		// 太字などの書式や画像の位置（inline_media）は扱わない
		if (!isRecord(facet) || typeof facet.type !== "string" || !LINKED_FACETS.has(facet.type))
			continue;
		if (!isOffsetPair(facet.indices)) continue;
		const [from, to] = facet.indices;
		const matched = readings.flatMap((read, index) => {
			const slice = text.slice(read(from), read(to));
			return slice !== "" && facetMatches(facet.type as string, slice, str(facet.original))
				? [index]
				: [];
		});
		if (matched.length === 0) continue;
		for (const index of matched) votes[index]!++;
		candidates.push({ facet: facet as Facet, matched });
	}
	// 最も多く合った数え方を本文全体の数え方とする。facet は、合った中で票の多い数え方で読む（合った数え方は必ず 1 つ以上ある）
	const best = (indices: number[]) => indices.reduce((a, b) => (votes[b]! > votes[a]! ? b : a));
	const facets = candidates.map(({ facet, matched }): Facet => {
		const read = readings[best(matched)]!;
		return { ...facet, indices: [read(facet.indices[0]), read(facet.indices[1])] };
	});

	/** 表示範囲を、facet で多く合った数え方で読む */
	const readRange = (range: [number, number]): [number, number] => {
		// 票が並ぶ数え方は、どれもすべての facet に同じ位置で合う。違いが出るのは表示範囲の終わりが本文の
		// 終わりのとき（画像リンクなどの facet が後ろにあれば、その前で終わりがそろう）。正しくない数え方では、
		// 終わりが文字の途中（&amp; の途中）や本文の途中に落ちる
		const endsText = (index: number) => readings[index]!(range[1]) === text.length;
		// 表示範囲の端がサロゲートペアの間に落ちる数え方は使わない（絵文字が半分に割れる）。
		// 文字単位の数え方は必ず文字の境目に落ちるので、候補は空にならない
		const whole = readings.flatMap((read, index) =>
			range.some((offset) => /^[\uDC00-\uDFFF]/.test(text.slice(read(offset)))) ? [] : [index],
		);
		const mostVotes = Math.max(...whole.map((index) => votes[index]!));
		const tied = whole.filter((index) => votes[index] === mostVotes);
		const read = readings[tied.find(endsText) ?? tied[0]!]!;
		return [read(range[0]), read(range[1])];
	};
	// 返信の先頭の @ユーザー名 や末尾の画像リンクは表示範囲の外にある。
	// 本文の外を指す範囲（壊れたデータ）は使わず、本文をすべて出す
	const rawRange = isRecord(rawText) ? rawText.display_text_range : undefined;
	const [start, end] =
		isOffsetPair(rawRange) && rawRange[1] <= raw.length ? readRange(rawRange) : [0, text.length];
	const shown = facets
		.filter(({ indices: [from, to] }) => start <= from && to <= end)
		.toSorted((a, b) => a.indices[0] - b.indices[0]);

	const parts: XPostTextPart[] = [];
	const pushText = (value: string) => {
		if (!value) return;
		const last = parts.at(-1);
		if (last && !last.href) last.text += value;
		else parts.push({ text: value });
	};

	let cursor = start;
	for (const facet of shown) {
		const [from, to] = facet.indices;
		if (from < cursor) continue; // 重なっているものは無視する
		pushText(text.slice(cursor, from));
		cursor = to;
		const original = str(facet.original);
		const handle = original && HANDLE.test(original) ? original : undefined;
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
			// 使う facet は original が合ったものだけなので、original は必ずある
			case "hashtag":
				parts.push({
					text: text.slice(from, to),
					href: xUrl(`hashtag/${encodeURIComponent(original!)}`),
				});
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

/** 別のポストの画像を指す X の URL だけを通す（このポストの画像なら undefined） */
function otherPostMediaUrl(value: unknown, postId: string): string | undefined {
	const href = toHttpUrl(value);
	const id = parseXPostId(href);
	return href && id && id !== postId && new URL(href).hostname === "x.com" ? href : undefined;
}

/**
 * 画像と動画。links は、本文の画像の facet の、画像の ID からリンク先への対応
 * （別のポストの画像を付けたポストでは、リンク先がそのポストになる）
 */
function toMedia(media: unknown, postId: string, links: Map<string, unknown>): XPostMedia[] {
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
		const href =
			typeof item.id === "string" ? otherPostMediaUrl(links.get(item.id), postId) : undefined;
		items.push({ kind, src, width, height, ...(alt && { alt }), ...(href && { href }) });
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

/** 投票。FxTwitter（ends_at・total_votes）と保存済み（endsAt・totalVotes）のどちらの形でも読む */
/**
 * 最も票の多い選択肢の添字（X と同じく太字にする）。票数があれば票数で比べる。
 * 票数が無く、丸めた割合が並ぶときは、どれが多いか分からないので選ばない
 */
export function pollLeaders(poll: XPostPoll): Set<number> {
	const counts = poll.choices.map((choice) => choice.count);
	if (counts.every((count) => count !== undefined)) {
		const max = Math.max(...counts);
		return new Set(max > 0 ? counts.flatMap((count, index) => (count === max ? [index] : [])) : []);
	}
	const percentages = poll.choices.map((choice) => choice.percentage);
	const max = Math.max(...percentages);
	const top = percentages.flatMap((percentage, index) => (percentage === max ? [index] : []));
	return new Set(top.length === 1 && max > 0 ? top : []);
}

/**
 * FxTwitter は残りの秒を切り捨てるので、締め切りの 1 秒前までに読んだ票でも "Final results" と答える。
 * 取得（FETCH_TIMEOUT_MS で打ち切る）が締め切りからこれだけ後なら、締め切り前に読んだ票ではない
 */
const POLL_FINAL_MARGIN_MS = 60_000;

/** fetchedAt は FxTwitter から取得したとき。無ければ保存したスナップショットを読み直している */
function toPoll(poll: unknown, fetchedAt?: Date): XPostPoll | undefined {
	if (!isRecord(poll) || !Array.isArray(poll.choices)) return undefined;
	const choices = poll.choices.flatMap((choice) => {
		if (!isRecord(choice)) return [];
		const label = str(choice.label);
		const { percentage, count } = choice;
		const hasCount = typeof count === "number" && Number.isInteger(count) && count >= 0;
		return label && typeof percentage === "number" && percentage >= 0 && percentage <= 100
			? [{ label, percentage, ...(hasCount && { count }) }]
			: [];
	});
	const totalVotes = poll.total_votes ?? poll.totalVotes;
	// 選択肢が欠けると割合の意味が変わるので、1 つでも読めなければ投票ごと出さない
	if (choices.length !== poll.choices.length || choices.length < 2 || choices.length > 4) {
		return undefined;
	}
	if (typeof totalVotes !== "number" || !Number.isInteger(totalVotes) || totalVotes < 0) {
		return undefined;
	}
	const endsAt = str(poll.ends_at ?? poll.endsAt);
	const endsAtTime = endsAt ? Date.parse(endsAt) : Number.NaN;
	const final = fetchedAt
		? poll.time_left_en === "Final results" &&
			fetchedAt.getTime() - endsAtTime >= POLL_FINAL_MARGIN_MS
		: poll.final === true;
	return {
		choices,
		totalVotes,
		...(!Number.isNaN(endsAtTime) && { endsAt: new Date(endsAtTime).toISOString() }),
		...(final && { final: true as const }),
	};
}

const X_ARTICLE_URL = "https://x.com/i/article/";

/** X の記事（FxTwitter の article）をリンクカードにする */
function toArticleCard(article: unknown): XPostCard | undefined {
	if (!isRecord(article) || typeof article.id !== "string" || !POST_ID.test(article.id)) {
		return undefined;
	}
	const title = str(article.title);
	if (!title) return undefined;
	const cover = isRecord(article.cover_media) ? article.cover_media.media_info : undefined;
	const image = toHttpUrl(isRecord(cover) ? cover.original_img_url : undefined);
	return { url: `${X_ARTICLE_URL}${article.id}`, title, domain: "x.com", ...(image && { image }) };
}

/** X は言語が無い・分からない本文に und・zxx・qme などを付ける。2 文字の言語コードだけを使う */
function toLang(value: unknown): string | undefined {
	return typeof value === "string" && /^[a-z]{2}$/.test(value) ? value : undefined;
}

function toContent(status: unknown, fetchedAt: Date): XPostContent | null {
	if (!isRecord(status) || typeof status.id !== "string" || !POST_ID.test(status.id)) {
		return null;
	}
	const author = status.author;
	if (!isRecord(author)) return null;
	const screenName = str(author.screen_name);
	if (!screenName || !HANDLE.test(screenName)) return null;

	const timestamp = num(status.created_timestamp);
	const created = timestamp ? new Date(timestamp * 1000) : new Date(String(status.created_at));
	if (Number.isNaN(created.getTime())) return null;

	const facets =
		isRecord(status.raw_text) && Array.isArray(status.raw_text.facets)
			? status.raw_text.facets
			: [];
	const mediaLinks = new Map(
		facets.flatMap((facet) =>
			isRecord(facet) && facet.type === "media" && typeof facet.id === "string"
				? [[facet.id, facet.replacement] as const]
				: [],
		),
	);
	const media = toMedia(status.media, status.id, mediaLinks);
	// 画像や動画があると X もリンクカードを出さない。X の記事だけのポストは、記事をカードにする
	const card =
		media.length === 0 ? (toCard(status.card) ?? toArticleCard(status.article)) : undefined;
	let text = toTextParts(status.raw_text, status.text);
	// 記事だけのポストの本文は、記事の短縮 URL だけ（リンクの facet も無い）。カードがあるので消す
	if (card?.url.startsWith(X_ARTICLE_URL)) {
		const tail = text.at(-1);
		if (tail && !tail.href) tail.text = tail.text.replace(/\s*https:\/\/t\.co\/\w+$/, "");
		text = text.filter((part) => part.text);
	}
	// 本文の最後の URL がリンクカードになっているときは、X と同じく本文からは消す
	const lastPart = text.at(-1);
	if (card && lastPart?.href === card.url) {
		text = text.slice(0, -1);
		const tail = text.at(-1);
		if (tail && !tail.href) tail.text = tail.text.trimEnd();
		text = text.filter((part) => part.text);
	}

	const poll = toPoll(status.poll, fetchedAt);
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
		...(poll && { poll }),
		...(replyingTo && HANDLE.test(replyingTo) && { replyingTo }),
		...(lang && { lang }),
	};
}

/** FxTwitter の API（v2）の status をスナップショットにする。形が合わなければ null */
export function toXPostSnapshot(status: unknown, fetchedAt = new Date()): XPostSnapshot | null {
	const content = toContent(status, fetchedAt);
	if (!content) return null;
	// 削除などで見られない引用（type: "tombstone"）は toContent が null を返すので付けない
	const quote = isRecord(status) ? toContent(status.quote, fetchedAt) : null;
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
	if (!isRecord(value) || !isRecord(value.author)) return null;
	// 取得時に必ず入る項目がそろっていなければ壊れているとみなす（保存時に取り直す）
	if (typeof value.id !== "string" || !POST_ID.test(value.id)) return null;
	if (!Array.isArray(value.text) || !Array.isArray(value.media)) return null;
	const screenName = str(value.author.screenName);
	const createdAt = str(value.createdAt);
	if (!screenName || !HANDLE.test(screenName)) return null;
	if (!createdAt || Number.isNaN(Date.parse(createdAt))) return null;
	const avatar = toHttpUrl(value.author.avatar);
	const media = value.media.flatMap((item): XPostMedia[] => {
		if (!isRecord(item)) return [];
		const kind =
			item.kind === "photo" || item.kind === "video" || item.kind === "gif" ? item.kind : undefined;
		const src = toHttpUrl(item.src);
		const width = num(item.width);
		const height = num(item.height);
		if (!kind || !src || !width || !height) return [];
		const alt = str(item.alt);
		const href = typeof value.id === "string" ? otherPostMediaUrl(item.href, value.id) : undefined;
		return [{ kind, src, width, height, ...(alt && { alt }), ...(href && { href }) }];
	});
	const card = isRecord(value.card)
		? toCard({ ...value.card, image: { url: value.card.image } })
		: undefined;
	const poll = toPoll(value.poll);
	const replyingTo = str(value.replyingTo);
	const lang = toLang(value.lang);
	const text = readText(value.text);
	// 取得時に作った配列から全部が落ちるのは壊れているとき（空の配列はそのまま）
	if (
		(value.text.length > 0 && text.length === 0) ||
		(value.media.length > 0 && media.length === 0)
	) {
		return null;
	}
	return {
		id: value.id,
		// 保存された url は使わず、ユーザー名と ID から作り直す
		url: xUrl(`${screenName}/status/${value.id}`),
		author: {
			name: str(value.author.name) ?? screenName,
			screenName,
			...(avatar && { avatar }),
			...(value.author.verified === true && { verified: true }),
		},
		text,
		createdAt,
		media: media.slice(0, MAX_MEDIA),
		...(card && { card }),
		...(poll && { poll }),
		...(replyingTo && HANDLE.test(replyingTo) && { replyingTo }),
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
