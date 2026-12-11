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

// Auth payload responses also carry bearer tokens, so they stay without Debug.
#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/login.graphql",
    response_derives = "Clone, PartialEq, Eq"
)]
pub struct Login;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/refresh.graphql",
    response_derives = "Clone, PartialEq, Eq"
)]
pub struct Refresh;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/upgrade_offline_session.graphql",
    response_derives = "Clone, PartialEq, Eq"
)]
pub struct UpgradeOfflineSession;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/logout.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct Logout;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/rotate_device_key.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct RotateDeviceKey;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/pos_users.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct PosUsers;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/catalog_sync.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct CatalogSync;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/stock_balances.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct StockBalances;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/customers.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct Customers;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/create_customer.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct CreateCustomer;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/store_settings.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct StoreSettings;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/receipt_settings.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct ReceiptSettings;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/open_shift.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct OpenShift;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/current_shift.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct CurrentShift;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/close_shift.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct CloseShift;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/create_sale.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct CreateSale;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/sale.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct Sale;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/create_sale_return.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct CreateSaleReturn;

#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/void_sale.graphql",
    response_derives = "Debug, Clone, PartialEq, Eq"
)]
pub struct VoidSale;

// The stored `sync_batches.payload_json` is exactly this operation's input, so
// the variables are deserialized from persisted bytes on every retry.
#[derive(GraphQLQuery)]
#[graphql(
    schema_path = "../../../packages/graphql/schema.graphql",
    query_path = "src/api/operations/sync_offline_batch.graphql",
    variables_derives = "Debug, Clone, PartialEq, Eq, Deserialize",
    response_derives = "Debug, Clone, PartialEq, Eq",
    skip_serializing_none
)]
pub struct SyncOfflineBatch;

#[cfg(test)]
mod tests {
    fn operation_attribute(source: &str, marker: &str) -> String {
        let operation = source
            .find(marker)
            .unwrap_or_else(|| panic!("{marker} must exist"));
        let attribute_start = source[..operation]
            .rfind("#[graphql(")
            .unwrap_or_else(|| panic!("{marker} graphql attribute must exist"));
        source[attribute_start..operation].to_owned()
    }

    #[test]
    fn enrollment_response_does_not_derive_debug() {
        let source = include_str!("operations.rs");
        let attribute = operation_attribute(source, "pub struct EnrollDevice;");

        assert!(
            !attribute.contains("Debug"),
            "EnrollDevice must not derive Debug because its response carries tokens: {attribute}"
        );
    }

    #[test]
    fn auth_payload_responses_do_not_derive_debug() {
        let source = include_str!("operations.rs");

        for marker in [
            "pub struct Login;",
            "pub struct Refresh;",
            "pub struct UpgradeOfflineSession;",
        ] {
            let attribute = operation_attribute(source, marker);
            assert!(
                !attribute.contains("Debug"),
                "{marker} must not derive Debug because its response carries tokens: {attribute}"
            );
        }
    }
}
