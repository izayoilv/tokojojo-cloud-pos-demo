import type { User } from "../data/types";
import type { LogoutResult } from "./auth";

type LogoutNotification = (message: string, tone: "warning" | "danger") => void;

export function finishLogout(
  result: LogoutResult,
  currentUser: User | null,
  navigate: (path: string, options: { replace: boolean }) => void,
  notify: LogoutNotification,
): void {
  if (result.superseded || currentUser) return;

  navigate("/login", { replace: true });
  notify(
    result.serverRevoked
      ? "Sesi berakhir. Sampai jumpa."
      : "Sesi di server mungkin belum dicabut; masuk lalu keluar lagi bila perangkat bersama.",
    result.serverRevoked ? "warning" : "danger",
  );
}
