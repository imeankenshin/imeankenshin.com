/** Resolved media reference from getSiteSettings() */
export interface MediaReference {
	mediaId: string;
	alt?: string;
	url?: string;
}

export interface StarterSiteIdentitySettings {
	title?: string;
	tagline?: string;
	logo?: MediaReference;
	favicon?: MediaReference;
	seo?: { titleSeparator?: string };
}

const DEFAULT_SITE_TITLE = "Kenshin";
const DEFAULT_SITE_TAGLINE = "ソフトウェアをつくっています。";
// 管理画面（設定 > SEO）で区切り文字が未設定のときの値。EmDash の getSeoMeta() の既定値と同じ
const DEFAULT_TITLE_SEPARATOR = " | ";

export function resolveStarterSiteIdentity(settings?: StarterSiteIdentitySettings) {
	return {
		siteTitle: settings?.title ?? DEFAULT_SITE_TITLE,
		siteTagline: settings?.tagline ?? DEFAULT_SITE_TAGLINE,
		// 入力された文字列をそのまま使う（前後の空白も含めて区切り文字とみなす）
		titleSeparator: settings?.seo?.titleSeparator || DEFAULT_TITLE_SEPARATOR,
		siteLogo: settings?.logo?.url ? settings.logo : null,
		// 管理画面で favicon を設定したときは EmDashHead がそれを出すので、既定のロゴ（public/favicon.svg）は出さない
		useDefaultFavicon: !settings?.favicon?.url,
	};
}
