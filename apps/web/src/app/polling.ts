export const DASHBOARD_REFETCH_MS = 30_000;

export function dashboardRefetchInterval(
  visible: boolean,
  status: string,
): number | false {
  return visible && status !== "error" ? DASHBOARD_REFETCH_MS : false;
}
