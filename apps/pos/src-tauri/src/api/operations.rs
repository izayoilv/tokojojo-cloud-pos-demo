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

// No `Debug`: the enrollment response carries access/refresh/offline tokens.
#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/enroll_device.graphql",
    response_derives = "Clone, PartialEq, Eq"
)]
pub struct EnrollDevice;

#[cfg(test)]
mod tests {
    #[test]
    fn enrollment_response_does_not_derive_debug() {
        let source = include_str!("operations.rs");
        let operation = source
            .find("pub struct EnrollDevice;")
            .expect("EnrollDevice operation must exist");
        let attribute_start = source[..operation]
            .rfind("#[graphql(")
            .expect("EnrollDevice graphql attribute must exist");
        let attribute = &source[attribute_start..operation];

        assert!(
            !attribute.contains("Debug"),
            "EnrollDevice must not derive Debug because its response carries tokens: {attribute}"
        );
    }
}
