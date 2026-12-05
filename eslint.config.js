import oracles from "@tanstack/eslint-plugin-oracles";
import tsParser from "@typescript-eslint/parser";

// oracle ファイル（tests/*.oracle.test.ts）と production の probe の形だけを見る ESLint。
// ふだんの lint は oxlint（package.json の lint）
export default [
	{ ignores: ["dist/**", ".astro/**", ".wrangler/**", ".cloudflare/**"] },
	{ ...oracles.configs.recommended, languageOptions: { parser: tsParser } },
	{ ...oracles.configs.production, languageOptions: { parser: tsParser } },
];
