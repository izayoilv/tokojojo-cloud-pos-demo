// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { accountSubtitle } from "./AppLayout";

describe("accountSubtitle", () => {
  it("omits the separator when the account email is empty", () => {
    expect(accountSubtitle("Pemilik Toko", "")).toBe("Pemilik Toko");
    expect(accountSubtitle("Pemilik Toko", "   ")).toBe("Pemilik Toko");
  });

  it("appends a present email after the role label", () => {
    expect(accountSubtitle("Pemilik Toko", "owner@example.test")).toBe(
      "Pemilik Toko · owner@example.test",
    );
  });
});
