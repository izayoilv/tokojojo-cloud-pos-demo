import { createApiRepository } from "./apiRepository";
import type { MockRepository } from "./mock/repository";

/**
 * Repository type shared by the API adapter and the development mock. The mock
 * module is imported only through the guarded dynamic import below, so a
 * production build never includes its records or demo credentials.
 */
export type Repository = MockRepository;

const apiRepository = createApiRepository();

let mockRepositoryPromise: Promise<MockRepository> | undefined;

async function loadMockRepository(): Promise<MockRepository> {
  if (import.meta.env.DEV && import.meta.env.VITE_DATA_SOURCE === "mock") {
    mockRepositoryPromise ??= import("./mock/repository").then(
      (module) => module.mockRepository,
    );
    return mockRepositoryPromise;
  }

  throw new Error(
    "Mock repository hanya tersedia di development dengan VITE_DATA_SOURCE=mock.",
  );
}

/**
 * Every repository method goes through this facade. In API mode only the
 * GraphQL adapter can run; an unimplemented method throws instead of silently
 * falling back to the mock.
 */
export const repository: Repository = Object.fromEntries(
  Object.keys(apiRepository).map((method) => [
    method,
    async (...args: unknown[]) => {
      const implementation =
        import.meta.env.DEV && import.meta.env.VITE_DATA_SOURCE === "mock"
          ? await loadMockRepository()
          : apiRepository;
      const handler = (
        implementation as unknown as Record<
          string,
          (...parameters: unknown[]) => Promise<unknown>
        >
      )[method];

      if (typeof handler !== "function") {
        throw new Error(
          `Repository method "${method}" tidak tersedia dalam mode API.`,
        );
      }

      return handler.apply(implementation, args);
    },
  ]),
) as Repository;
