import handler, { createScheduledHandler, PluginBridge } from "@emdash-cms/cloudflare/worker";
import { isPublicPreviewRequest } from "./utils/preview";
import { refreshPostViews } from "./utils/post-views";

export { PluginBridge };

const generalCron = "0 0 * * *";
const runEmDash = createScheduledHandler({ generalCron });

export default {
	...handler,
	async fetch(request, env, context) {
		if (!handler.fetch) throw new Error("EmDash fetch handler is missing");
		if ((env as { SITE_PREVIEW?: string }).SITE_PREVIEW !== "true") {
			return handler.fetch(request, env, context);
		}

		// プレビューは公開ページの確認用。管理画面・認証・更新 API を公開しない。
		if (!isPublicPreviewRequest(request)) {
			return new Response("Not found", { status: 404 });
		}
		const original = await handler.fetch(request, env, context);
		const response = new Response(original.body, original);
		response.headers.set("X-Robots-Tag", "noindex, nofollow");
		return response;
	},
	// cloudflare.config.ts の triggers.scheduled と同じ式にする（違う式の実行は無視される）
	scheduled(controller, env, context) {
		const { SESSION, ANALYTICS_ACCOUNT_ID, ANALYTICS_API_TOKEN } = env as Env & {
			ANALYTICS_API_TOKEN?: string;
		};
		if (controller.cron === generalCron && ANALYTICS_ACCOUNT_ID && ANALYTICS_API_TOKEN) {
			context.waitUntil(
				refreshPostViews(
					SESSION,
					ANALYTICS_ACCOUNT_ID,
					ANALYTICS_API_TOKEN,
					controller.scheduledTime,
				),
			);
		}
		return runEmDash(controller, env, context);
	},
} satisfies ExportedHandler;
