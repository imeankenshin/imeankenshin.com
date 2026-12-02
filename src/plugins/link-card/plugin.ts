/**
 * 本文に「リンク」ブロックを足す EmDash のネイティブプラグイン。
 *
 * エディタで「/」→「リンク」を選び、URL と表示方法（メンション・URL・ブックマーク）を入れる。
 * 保存される Portable Text は { _type: "linkCard", id: URL, display: 表示方法 }。
 * サイト側の描画は components.ts の LinkCard.astro（astro.config.mjs の componentsEntry）。
 */
import { definePlugin } from "emdash";
import { LINK_DISPLAY_LABELS } from "./display";

export function createPlugin() {
	return definePlugin({
		id: "link-card",
		version: "1.0.0",
		admin: {
			portableTextBlocks: [
				{
					type: "linkCard",
					label: "リンク",
					description: "URL をメンション・URL・ブックマークのいずれかで表示",
					icon: "link",
					category: "Embeds",
					fields: [
						{
							type: "text_input",
							// action_id が "id" のフィールドは、エディタ上でブロックの見出しとして表示される
							action_id: "id",
							label: "URL",
							placeholder: "https://example.com",
						},
						{
							type: "select",
							action_id: "display",
							label: "表示方法",
							initial_value: "bookmark",
							options: Object.entries(LINK_DISPLAY_LABELS).map(([value, label]) => ({
								label,
								value,
							})),
						},
					],
				},
			],
		},
	});
}

export default createPlugin;
