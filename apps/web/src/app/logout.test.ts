import { describe, expect, it, vi } from "vitest";

import { finishLogout } from "./logout";

const user = {
  id: "USR-01",
  name: "Owner",
  username: "owner",
  role: "OWNER" as const,
  email: "",
  phone: "",
  active: true,
  lastLogin: "",
};

describe("logout continuation", () => {
  it("does not navigate or notify for a superseded logout", () => {
    const navigate = vi.fn();
    const notify = vi.fn();

    finishLogout(
      { serverRevoked: true, superseded: true },
      null,
      navigate,
      notify,
    );

    expect(navigate).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not navigate over a newer session", () => {
    const navigate = vi.fn();
    const notify = vi.fn();

    finishLogout(
      { serverRevoked: true, superseded: false },
      user,
      navigate,
      notify,
    );

    expect(navigate).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("navigates to login and warns when server revocation failed", () => {
    const navigate = vi.fn();
    const notify = vi.fn();

    finishLogout(
      { serverRevoked: false, superseded: false },
      null,
      navigate,
      notify,
    );

    expect(navigate).toHaveBeenCalledWith("/login", { replace: true });
    expect(notify).toHaveBeenCalledWith(
      "Sesi di server mungkin belum dicabut; masuk lalu keluar lagi bila perangkat bersama.",
      "danger",
    );
  });
});
