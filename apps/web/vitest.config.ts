import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [solid()],
  test: {
    environment: "node",
    env: {
      VITE_DATA_SOURCE: "mock",
    },
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
