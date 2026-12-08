import { defineConfig } from "vitest/config";

// Real provider requests are opt-in and use their own config without the unit-test I/O guard.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/schema-portability.live.test.ts"],
  },
});
