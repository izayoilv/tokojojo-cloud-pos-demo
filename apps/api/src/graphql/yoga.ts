import type { IncomingMessage, ServerResponse } from "node:http";

import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection";
import type { GraphQLSchema } from "graphql";
import { createYoga } from "graphql-yoga";

import { type AuthServices, createAuthServices } from "../auth/services.ts";
import { loadRuntimeEnv } from "../config/env.ts";
import { resolveClientIp } from "../http/client-ip.ts";
import { createRequestContext, type RequestContext } from "./context.ts";
import { maskGraphQLError } from "./errors.ts";
import { appSchema } from "./schema.ts";

export interface GraphQLServerOptions {
  isProduction?: boolean;
  schema?: GraphQLSchema;
  auth?: AuthServices;
  allowedOrigins?: readonly string[];
  trustedProxies?: readonly string[];
}

/**
 * Yoga owns GraphQL parsing/execution only. Express owns request ids, CORS,
 * origin checks, and the JSON body limit.
 */
export function createGraphQLServer(
  options: GraphQLServerOptions = {},
): ReturnType<
  typeof createYoga<
    { req: IncomingMessage; res: ServerResponse },
    RequestContext
  >
> {
  const runtimeEnv = loadRuntimeEnv();
  const isProduction = options.isProduction ?? runtimeEnv.isProduction;
  const auth =
    options.auth ?? createAuthServices({ appEnv: runtimeEnv.appEnv });
  const allowedOrigins = options.allowedOrigins ?? [];

  return createYoga<
    { req: IncomingMessage; res: ServerResponse },
    RequestContext
  >({
    schema: options.schema ?? appSchema,
    graphqlEndpoint: "/graphql",
    cors: false,
    graphiql: !isProduction,
    landingPage: !isProduction,
    maskedErrors: {
      isDev: false,
      maskError: (error, message) => maskGraphQLError(error, message),
    },
    plugins: isProduction ? [useDisableIntrospection()] : [],
    context: ({ request, req, res }) =>
      createRequestContext(request, {
        auth,
        allowedOrigins,
        response: res ?? null,
        ip: resolveClientIp({
          peerAddress: req?.socket?.remoteAddress ?? null,
          headers: req?.headers ?? request.headers,
          trustedProxies: options.trustedProxies,
        }),
      }),
  });
}
