//! Typed GraphQL operations.

use graphql_client::GraphQLQuery;

/// The schema's `DateTime` scalar is transported as an RFC 3339 string.
pub type DateTime = String;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/me.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct Me;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/enroll_device.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct EnrollDevice;
