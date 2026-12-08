import { describe, expect, it, vi } from "vitest";

vi.mock("./mock/demoAuth", () => ({
  demoMode: false,
  demoPassword: "",
}));

import { repository } from "./repository";

describe("production auth boundary", () => {
  it("fails mock login closed", async () => {
    await expect(repository.login("owner", "tokojojo123")).rejects.toThrow(
      "#12",
    );
    await expect(repository.login("owner", "")).rejects.toThrow("#12");
  });
});
