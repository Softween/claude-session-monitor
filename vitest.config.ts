import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    // Wall-clock time: a Mac short of memory may stop a test worker for 30 s, and a test that timed out meanwhile runs on into the next one.
    testTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: ["src/core.ts", "src/view.ts", "src/providers/**/*.ts"],
      reporter: ["text-summary"],
    },
  },
});
