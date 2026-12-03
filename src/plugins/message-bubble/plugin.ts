/**
 * 本文に「吹き出し」ブロック（iOS のメッセージ風）を足す EmDash のネイティブプラグイン。
 *
 * エディタで「/」→「吹き出し」を選び、寄せる側・名前（任意）・テキスト・アバター画像を入れる。
 * 保存される Portable Text は { _type: "messageBubble", side: "left" | "right", name: 名前, text: 本文, avatar: 画像 URL }。
 * サイト側の描画は components.ts の MessageBubble.astro（astro.config.mjs の componentsEntry）。
 */
import { definePlugin } from "emdash";
import { MESSAGE_SIDE_LABELS } from "./message";

export function createPlugin() {
	return definePlugin({
		id: "message-bubble",
		version: "1.0.0",
		admin: {
			portableTextBlocks: [
				{
					type: "messageBubble",
					label: "吹き出し",
					description: "メッセージアプリのような吹き出しで会話を表示",
					category: "Sections",
					fields: [
						{
							type: "select",
							action_id: "side",
							label: "寄せる側",
							initial_value: "left",
							options: Object.entries(MESSAGE_SIDE_LABELS).map(([value, label]) => ({
								label,
								value,
							})),
						},
						{
							type: "text_input",
							action_id: "name",
							label: "名前（アバターで話し手を区別するなら入力）",
							// アバターは読み上げられない（alt が空）ので、話し手の区別は名前で伝える
							placeholder: "空なら表示しない",
						},
						{
							type: "text_input",
							action_id: "text",
							label: "テキスト",
							multiline: true,
						},
						{
							type: "media_picker",
							action_id: "avatar",
							label: "アバター",
							mime_type_filter: "image/",
						},
					],
				},
			],
		},
	});
}

export default createPlugin;
