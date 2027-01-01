import { bindings, defineConfig, triggers } from "cf/config";

// Cloudflare CLI (cf) と @astrojs/cloudflare（@cloudflare/vite-plugin）が読む Worker 設定。
// `--mode` で切り替える（未指定のビルドは Vite の既定どおり production）。
// モード間で設定は継承されないので、共通部分は下の定数にまとめる。
// https://developers.cloudflare.com/cf/projects/cloudflare-config/

const common = {
	compatibilityDate: "2026-02-24",
	compatibilityFlags: ["nodejs_compat"],
	entrypoint: "./src/worker.ts",
	// Worker を Neon (aws-ap-southeast-1) の近くで動かす
	placement: { region: "aws:ap-southeast-1" },
	observability: { enabled: true },
	previewUrls: false,
};

export default defineConfig((ctx) => {
	switch (ctx.mode) {
		// PR プレビュー（`--mode preview`）。CI は PR_NUMBER を渡して PR ごとに別の Worker にする。
		// 本番からは分離した共有リソース（Neon の preview ブランチ・R2・KV）を使う。
		case "preview": {
			const pr = process.env.PR_NUMBER;
			return {
				worker: {
					...common,
					name: pr ? `imeankenshin-com-pr-${pr}` : "imeankenshin-com-preview",
					workersDev: true,
					// プレビューでは Cron Trigger を実行しない（triggers を設定しない）
					env: {
						SITE_PREVIEW: bindings.text("true"),
						HYPERDRIVE: bindings.hyperdrive({ id: "67be4b66e35b4ff99678e0c50f3fc0ad" }),
						SESSION: bindings.kv({ id: "67da3e5f5433456786ddca46581d471c" }),
						MEDIA: bindings.r2({ name: "imeankenshin-media-preview" }),
					},
				},
			};
		}
		default: {
			return {
				worker: {
					...common,
					name: "imeankenshin-com",
					// 本番は独自ドメイン（Cloudflare 管理ゾーン）のみ
					domains: ["imeankenshin.com"],
					workersDev: false,
					// 予約公開・メンテナンス用（src/worker.ts の scheduled ハンドラ）。
					// Neon の compute 使用量を抑えるため、毎日 0:00 UTC（日本時間 9:00）に実行。
					// 変更するときは src/worker.ts の generalCron も同じ式にする。
					triggers: [triggers.scheduled({ schedule: "0 0 * * *" })],
					env: {
						ANALYTICS_ACCOUNT_ID: bindings.text(process.env.CLOUDFLARE_ACCOUNT_ID ?? ""),
						HYPERDRIVE: bindings.hyperdrive({
							// `pnpm cf:hyperdrive:create` で作成した ID
							id: "e3208792404e485fa51315ad5dbe09d2",
							// ローカル開発用（docker compose の Postgres）。本番では使われない
							dev: { connectionString: "postgres://emdash:emdash@localhost:55432/emdash" },
						}),
						// Astro のセッション用（@astrojs/cloudflare が使う）
						SESSION: bindings.kv({ id: "0bd0f940d1524e60b29f970d47373a45" }),
						MEDIA: bindings.r2({ name: "imeankenshin-media" }),
					},
				},
			};
		}
	}
});
