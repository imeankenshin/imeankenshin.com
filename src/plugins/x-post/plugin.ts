/**
 * 本文に「Xのポスト」ブロックを足す EmDash のネイティブプラグイン。
 *
 * エディタで「/」→「Xのポスト」を選び、ポストの URL（x.com・twitter.com など）を貼る。
 * 記事を保存すると content:beforeSave フックが FxTwitter からポストを取得し、ブロックの post に保存する
 * （取得と変換は post.ts、保存時の処理は save.ts）。サイト側の描画は components.ts の XPost.astro
 * （astro.config.mjs の componentsEntry）で、保存したデータだけで X の埋め込み風のカードを描く。
 *
 * 保存される Portable Text は { _type: "xPost", id: URL, post: スナップショット }。
 * 取得はポストごとに 1 回だけで、あとから取り直す機能は無い（X でポストを編集すると別の ID になる）。
 * 取得に失敗したときは URL だけで表示し、次に保存したときにまた取得する。
 */
import { definePlugin } from "emdash";
import { FXTWITTER_API_HOST, X_POST_BLOCK_TYPE } from "./post";
import { attachXPostSnapshots, createXPostSnapshotSource } from "./save";

export function createPlugin() {
	return definePlugin({
		id: "x-post",
		version: "1.0.0",
		// content:beforeSave には content:write が要る。取得先は FxTwitter の API だけ
		capabilities: ["content:write", "network:request"],
		allowedHosts: [FXTWITTER_API_HOST],
		hooks: {
			"content:beforeSave": {
				// 取得が遅くても保存は止めない（失敗したブロックは URL だけで表示される）。
				// 最も長いのは、ほかの保存の取得を待ち（save.ts の FETCH_WAIT_MS = 10 秒まで）、その取得が
				// 止まっていたので自分か別の保存が引き継いで取得するとき（post.ts の FETCH_TIMEOUT_MS = 8 秒）。
				// 合わせて 18 秒（save.ts の FETCH_WAIT_LIMIT_MS）。KV の読み書きも 19 秒（SOURCE_TIME_LIMIT_MS）で打ち切るので、それより長くする
				timeout: 20_000,
				errorPolicy: "continue",
				handler: async (event, ctx) => {
					const http = ctx.http;
					if (!http) return;
					const source = createXPostSnapshotSource(ctx.kv, (url, init) => http.fetch(url, init), {
						onFetchFailure: (id) => ctx.log.warn("Could not fetch the X post", { id }),
					});
					return attachXPostSnapshots(event.content, source);
				},
			},
		},
		admin: {
			portableTextBlocks: [
				{
					type: X_POST_BLOCK_TYPE,
					label: "Xのポスト",
					description: "X（Twitter）のポストを埋め込み風のカードで表示",
					icon: "link-external",
					category: "Embeds",
					fields: [
						{
							type: "text_input",
							// action_id が "id" のフィールドは、エディタ上でブロックの見出しとして表示される
							action_id: "id",
							label: "ポストの URL",
							placeholder: "https://x.com/username/status/1234567890",
						},
					],
				},
			],
		},
	});
}

export default createPlugin;
