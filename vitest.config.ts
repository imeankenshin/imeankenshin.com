import { defineConfig } from "vitest/config";

// oracle（@tanstack/oracles）だけを Vitest で動かす。ほかのテストは node --test（package.json の test）
export default defineConfig({
	test: { include: ["tests/**/*.oracle.test.ts"] },
});
