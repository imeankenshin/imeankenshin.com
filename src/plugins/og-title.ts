import { definePlugin } from "emdash";

/**
 * og:title と twitter:title を <title> と同じ「ページ名＋区切り文字＋サイト名」にする。
 *
 * EmDash の <EmDashHead> はページ名だけを og:title に出し、SEO パネルのタイトルがあれば
 * それをそのまま使う。プラグインの値はそれより優先されるので、ここで上書きする。
 * page.title は Base.astro が管理画面の区切り文字設定で組み立てた完全なタイトル。
 */
export function createPlugin() {
	return definePlugin({
		id: "og-title",
		version: "1.0.0",
		hooks: {
			"page:metadata": ({ page }) => {
				if (!page.title) return null;
				return [
					{ kind: "property", property: "og:title", content: page.title },
					{ kind: "meta", name: "twitter:title", content: page.title },
				];
			},
		},
	});
}
