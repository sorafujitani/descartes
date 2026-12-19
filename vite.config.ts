import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
const ignorePatterns = [
  "**/dist/**",
  "**/.cloudflare/**",
  "**/.build/**",
  "**/storybook-static/**",
];
export default defineConfig({
  fmt: { ignorePatterns: [...ignorePatterns, "pnpm-lock.yaml"] },
  lint: {
    ignorePatterns,
    overrides: [
      {
        files: ["apps/api/{src,dev}/**/*.ts"],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-floating-promises": "error",
          "typescript/no-misused-promises": "error",
          "typescript/no-non-null-assertion": "error",
          "typescript/consistent-type-imports": "error",
          "no-console": ["error", { allow: ["info", "warn"] }],
        },
      },
      {
        files: ["apps/api/tests/**/*.test.ts"],
        plugins: ["vitest"],
        rules: {
          "vitest/no-focused-tests": "error",
          "vitest/no-disabled-tests": "error",
        },
      },
    ],
  },
  // Worker modules import the workerd-only DurableObject base class.
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(
        new URL("apps/api/tests/cloudflare-workers.ts", import.meta.url),
      ),
    },
  },
  test: {
    include: ["tests/**/*.test.ts", "apps/api/tests/**/*.test.ts", "apps/web/src/**/*.test.ts"],
  },
});
