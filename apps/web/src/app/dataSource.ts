export type DataSource = "api" | "mock";

export function dataSource(): DataSource {
  return import.meta.env.DEV && import.meta.env.VITE_DATA_SOURCE === "mock"
    ? "mock"
    : "api";
}

export function isMockDataSource(): boolean {
  return dataSource() === "mock";
}
