import { MutationCache, QueryCache, QueryClient } from "@tanstack/solid-query";

import { isSessionError, shouldRetryQuery } from "../data/graphql/errors";
import { expireAuthSession } from "./auth";

export function createAppQueryClient(): QueryClient {
  const holder: { client?: QueryClient } = {};

  const handleError = (error: unknown) => {
    if (!isSessionError(error)) return;

    holder.client?.clear();
    expireAuthSession(error.code);
  };

  const queryClient = new QueryClient({
    queryCache: new QueryCache({ onError: handleError }),
    mutationCache: new MutationCache({ onError: handleError }),
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: shouldRetryQuery,
        retryDelay: (failureCount) => Math.min(1000 * 2 ** failureCount, 8000),
      },
      mutations: {
        retry: false,
      },
    },
  });

  holder.client = queryClient;

  return queryClient;
}
