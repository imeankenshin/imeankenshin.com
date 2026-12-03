/** 「吹き出し」ブロックの寄せる側。値は Portable Text の side に保存される */
export const MESSAGE_SIDE_LABELS = {
	left: "左（相手）",
	right: "右（自分）",
} as const;

export type MessageSide = keyof typeof MESSAGE_SIDE_LABELS;

/** 保存された値を寄せる側にする。未設定や知らない値は左にする */
export function toMessageSide(value: unknown): MessageSide {
	return typeof value === "string" && Object.hasOwn(MESSAGE_SIDE_LABELS, value)
		? (value as MessageSide)
		: "left";
}

/** 名前が空のとき、読み上げで話し手を区別するための呼び名 */
export const MESSAGE_SPEAKER_FALLBACK = {
	left: "相手",
	right: "自分",
} as const satisfies Record<MessageSide, string>;

// サイト内のパスを解釈するための仮の基準 URL。解釈後もこのオリジンなら、サイト内のパスとみなす
const SITE_BASE = "https://site.invalid";

/**
 * アバターの画像 URL を <img src> に使える形にする。使えなければ null。
 * メディアライブラリから選ぶと "/_emdash/api/media/file/…" のようなサイト内のパスが入る。
 * 外部の画像は http(s) のみ通す（javascript: などを弾く）。
 */
export function toAvatarSrc(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const src = value.trim();
	if (!src) return null;
	try {
		if (src.startsWith("/")) {
			// ブラウザと同じ規則で解釈してから確かめる。"//host" や "/\host"、
			// 途中のタブ・改行を取り除くと "//host" になるものは外部を指すので弾く
			const url = new URL(src, SITE_BASE);
			if (url.origin !== SITE_BASE) return null;
			// "/x/..//host" は解釈後のパスが "//host" になり、<img src> に入れると外部を指す。
			// 組み立て直した値そのものが "//" で始まらないことを確かめる
			const path = url.pathname + url.search + url.hash;
			return path.startsWith("//") ? null : path;
		}
		const url = new URL(src);
		return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
	} catch {
		return null;
	}
}

/**
 * 本文（Portable Text）にある吹き出しのテキストを集める。
 * EmDash の extractPlainText は段落などの通常のブロックしか読まないので、読了時間の見積もりで足す。
 */
export function extractMessageBubbleText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { text: string } =>
				typeof block === "object" &&
				block !== null &&
				block._type === "messageBubble" &&
				typeof block.text === "string",
		)
		.map((block) => block.text.trim())
		.filter(Boolean)
		.join("\n");
}
