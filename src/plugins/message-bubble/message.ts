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

/**
 * アバターの画像 URL を <img src> に使える形にする。使えなければ null。
 * メディアライブラリから選ぶと "/_emdash/api/media/file/…" のようなサイト内のパスが入る。
 * 外部の画像は http(s) のみ通す（javascript: などを弾く）。
 */
export function toAvatarSrc(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const src = value.trim();
	if (!src) return null;
	// "//host" や "/\host" はプロトコル相対で外部を指すので、サイト内のパスとは扱わない
	if (src.startsWith("/")) return /^\/[/\\]/.test(src) ? null : src;
	try {
		const url = new URL(src);
		return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
	} catch {
		return null;
	}
}
