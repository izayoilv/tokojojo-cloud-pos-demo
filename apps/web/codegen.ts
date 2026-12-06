import type { CodegenConfig } from "@graphql-codegen/cli";

const config: CodegenConfig = {
  schema: "../../packages/graphql/schema.graphql",
  documents: ["../../packages/graphql/operations/web/**/*.graphql"],
  generates: {
    "./src/data/gql/schema.ts": {
      plugins: ["typescript"],
      config: {
        useTypeImports: true,
        scalars: {
          DateTime: "string",
        },
      },
    },
    "./src/data/gql/graphql.ts": {
      plugins: ["typescript-operations", "typed-document-node"],
      config: {
        useTypeImports: true,
        importSchemaTypesFrom: "./src/data/gql/schema",
        documentNodeImport: "./typedDocumentNode#TypedDocumentNode",
        scalars: {
          DateTime: "string",
        },
      },
    },
  },
  hooks: {
    afterAllFileWrite: ["prettier --write", "eslint --fix"],
  },
};

export default config;
