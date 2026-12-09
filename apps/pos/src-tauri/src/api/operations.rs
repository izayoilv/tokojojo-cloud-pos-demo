//! Typed GraphQL operations.

use graphql_client::GraphQLQuery;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/me.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct Me;
