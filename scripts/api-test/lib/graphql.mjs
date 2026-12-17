import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

const require = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const graphql = require("graphql");

export const {
  buildSchema,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  parse,
} = graphql;

export function loadSchema(root) {
  const fs = require("node:fs");
  const path = require("node:path");
  const sdl = fs.readFileSync(
    path.join(root, "packages/graphql/schema.graphql"),
    "utf8",
  );
  return buildSchema(sdl);
}

export function makeClient(baseUrl, fixedHeaders = {}) {
  async function request(query, variables, options = {}) {
    const headers = {
      "content-type": "application/json",
      ...fixedHeaders,
      ...(options.headers ?? {}),
    };
    const response = await fetch(new URL("/graphql", baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
    return {
      response,
      body,
      status: response.status,
      headers: response.headers,
    };
  }

  async function gql(query, variables, options = {}) {
    const result = await request(query, variables, options);
    return expectGraphqlSuccess(result);
  }

  return { baseUrl, request, gql, headers: fixedHeaders };
}

function selectionFor(type) {
  const named = getNamedType(type);
  return isObjectType(named) || isInterfaceType(named) || isUnionType(named)
    ? " { __typename }"
    : "";
}

function typeRef(type) {
  if (isNonNullType(type)) return `${typeRef(type.ofType)}!`;
  if (isListType(type)) return `[${typeRef(type.ofType)}]`;
  return type.name;
}

function scalarValue(type) {
  if (type.name === "ID") return randomUUID();
  if (type.name === "Int") return 1;
  if (type.name === "Float") return 1.5;
  if (type.name === "Boolean") return true;
  if (type.name === "DateTime") return "2026-01-01T00:00:00Z";
  return "probe";
}

export function dummyValue(type, depth = 0) {
  if (isNonNullType(type)) return dummyValue(type.ofType, depth);
  if (isListType(type)) return [];
  if (isEnumType(type)) return type.getValues()[0]?.name;
  if (isScalarType(type)) return scalarValue(type);
  if (isInputObjectType(type) && depth < 3) {
    const out = {};
    for (const field of Object.values(type.getFields())) {
      if (isNonNullType(field.type))
        out[field.name] = dummyValue(field.type, depth + 1);
    }
    return out;
  }
  return null;
}

export function buildProbe(schema, operation, kind) {
  const root =
    kind === "mutation" ? schema.getMutationType() : schema.getQueryType();
  const field = root.getFields()[operation];
  const vars = [];
  const values = {};
  const definitions = [];
  for (const arg of field.args) {
    const varName = `$${arg.name}`;
    definitions.push(`${varName}: ${typeRef(arg.type)}`);
    vars.push(varName);
    values[arg.name] = dummyValue(arg.type);
  }
  const args = field.args.length
    ? `(${field.args.map((a) => `${a.name}: $${a.name}`).join(", ")})`
    : "";
  const operationType = kind === "mutation" ? "mutation" : "query";
  const variableDefs = definitions.length ? `(${definitions.join(", ")})` : "";
  const query = `${operationType} Probe${variableDefs} { ${operation}${args}${selectionFor(field.type)} }`;
  return { query, variables: values, operation, kind };
}

export function operationList(schema) {
  const out = [];
  for (const [kind, root] of [
    ["query", schema.getQueryType()],
    ["mutation", schema.getMutationType()],
  ]) {
    for (const name of Object.keys(root.getFields())) out.push({ name, kind });
  }
  return out;
}

export function expectGraphqlSuccess(result, field) {
  if (result?.status !== 200) {
    const error = new Error(`expected HTTP 200, got ${result?.status}`);
    error.result = result;
    throw error;
  }
  if (result.body?.errors) {
    const error = new Error(errorMessage(result));
    error.result = result;
    throw error;
  }
  const data = result.body?.data;
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    const error = new Error("GraphQL response data object missing");
    error.result = result;
    throw error;
  }
  if (field !== undefined) {
    if (!Object.hasOwn(data, field)) {
      const error = new Error(`GraphQL response missing field ${field}`);
      error.result = result;
      throw error;
    }
    if (data[field] === null || data[field] === undefined) {
      const error = new Error(`GraphQL field ${field} returned null`);
      error.result = result;
      throw error;
    }
    return data[field];
  }
  return data;
}

export function errorCode(result) {
  return result?.body?.errors?.[0]?.extensions?.code ?? null;
}

export function errorMessage(result) {
  return result?.body?.errors?.map((e) => e.message).join("; ") ?? "";
}
