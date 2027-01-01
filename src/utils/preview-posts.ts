import type { ContentEntry, EmDashCollections } from "emdash";
import type { PostViews } from "./post-views";

// PR プレビューでだけ使う。DB・検索インデックス・KV には書き込まない。
function samplePost(
	id: string,
	date: string,
	title: string,
	excerpt: string,
	body: string,
	count: number,
): ContentEntry<EmDashCollections["posts"]> & { views: PostViews } {
	const publishedAt = new Date(date);
	return {
		id,
		views: { count, since: date },
		edit: {},
		data: {
			id,
			slug: id,
			status: "published",
			title,
			excerpt,
			publishedAt,
			createdAt: publishedAt,
			updatedAt: publishedAt,
			content: [excerpt, body].map((text, index) => ({
				_type: "block",
				_key: String(index),
				style: "normal",
				children: [{ _type: "span", _key: "text", text, marks: [] }],
				markDefs: [],
			})),
		},
	};
}

// 新しい順。タイトルの折り返しと PV の桁区切りを確認できるようにする。
export const previewPosts =
	import.meta.env.MODE === "preview"
		? [
				samplePost(
					"preview-walk",
					"2026-12-31",
					"いつもより少し早く家を出て、知らない道を歩いてみた",
					"駅までの近道を一本外れると、小さなパン屋の前に出た。",
					"焼きたてのパンを買って、川沿いのベンチで朝ごはんにした。いつも乗る電車が橋を渡っていくのが見えた。",
					12345,
				),
				samplePost(
					"preview-notebook",
					"2026-11-14",
					"ノートの一行目",
					"新しいノートの最初のページには、今日の日付だけを書くことにしている。",
					"一行目が埋まると、二行目からは気楽に書ける。今日の二行目は、読みかけの本の続きを忘れないためのメモだ。",
					87,
				),
			]
		: [];
