/** 「リンク」ブロックの表示方法。値は Portable Text の display に保存される */
export const LINK_DISPLAY_LABELS = {
	mention: "メンション（アイコン・サイト名・タイトル）",
	url: "URL",
	bookmark: "ブックマーク（カード）",
} as const;

export type LinkDisplay = keyof typeof LINK_DISPLAY_LABELS;

/** 保存された値を表示方法にする。未設定や知らない値は URL 表示にする */
export function toLinkDisplay(value: unknown): LinkDisplay {
	return typeof value === "string" && Object.hasOwn(LINK_DISPLAY_LABELS, value)
		? (value as LinkDisplay)
		: "url";
}
