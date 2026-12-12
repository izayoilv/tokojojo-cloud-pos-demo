use rusqlite_migration::{M, Migrations};

pub const MIGRATION_COUNT: usize = 3;
pub const SUPPORTED_SCHEMA_VERSION: i64 = MIGRATION_COUNT as i64;

// Money and quantities are decimal TEXT, never REAL. Timestamps are RFC 3339
// UTC TEXT. All tables are STRICT so a wrong Rust type cannot silently land
// in the encrypted cache.
pub(crate) const INITIAL_SCHEMA: &str = r#"
CREATE TABLE meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    device_id TEXT,
    device_status TEXT CHECK (device_status IN ('PENDING', 'ACTIVE', 'REVOKED')),
    client_seq INTEGER NOT NULL DEFAULT 0 CHECK (client_seq >= 0),
    last_sync_at TEXT,
    last_catalog_sync_at TEXT,
    last_stock_sync_at TEXT,
    last_server_time TEXT,
    customers_complete INTEGER NOT NULL DEFAULT 0 CHECK (customers_complete IN (0, 1)),
    stock_complete INTEGER NOT NULL DEFAULT 0 CHECK (stock_complete IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;

INSERT INTO meta (
    id, client_seq, customers_complete, stock_complete, created_at, updated_at
) VALUES (
    1, 0, 0, 0,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

CREATE TABLE local_users (
    id TEXT PRIMARY KEY NOT NULL,
    username TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'CASHIER', 'WAREHOUSE')),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE device_keys (
    key_id TEXT PRIMARY KEY NOT NULL,
    device_id TEXT,
    key_alg TEXT NOT NULL DEFAULT 'ed25519',
    public_key TEXT NOT NULL,
    private_seed TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'RETIRED', 'REVOKED')),
    activated_at TEXT,
    accepted_until TEXT,
    retired_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (accepted_until IS NULL OR activated_at IS NULL OR accepted_until >= activated_at)
) STRICT;

CREATE TABLE auth_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    user_id TEXT,
    access_token TEXT,
    access_expires_at TEXT,
    refresh_token TEXT,
    refresh_expires_at TEXT,
    offline_token TEXT,
    offline_expires_at TEXT,
    grace_until TEXT,
    key_set_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(key_set_json)),
    server_time TEXT,
    updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE catalog_categories (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE catalog_products (
    id TEXT PRIMARY KEY NOT NULL,
    sku TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    category_id TEXT NOT NULL REFERENCES catalog_categories(id) ON DELETE CASCADE,
    base_unit TEXT NOT NULL,
    avg_cost TEXT,
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE catalog_product_units (
    id TEXT PRIMARY KEY NOT NULL,
    product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
    unit_name TEXT NOT NULL,
    conversion_qty TEXT NOT NULL,
    selling_price TEXT NOT NULL,
    barcode TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (product_id, unit_name)
) STRICT;

CREATE TABLE stock_balances (
    product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
    location TEXT NOT NULL CHECK (location IN ('STORE', 'WAREHOUSE')),
    qty TEXT NOT NULL,
    min_qty TEXT,
    status TEXT NOT NULL CHECK (status IN ('OK', 'LOW', 'OUT')),
    is_negative INTEGER NOT NULL DEFAULT 0 CHECK (is_negative IN (0, 1)),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (product_id, location)
) STRICT;

CREATE TABLE customers (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    phone TEXT,
    address TEXT,
    notes TEXT,
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    outstanding_receivable TEXT NOT NULL DEFAULT '0',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE shifts (
    client_shift_id TEXT PRIMARY KEY NOT NULL,
    server_id TEXT UNIQUE,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    user_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED')),
    source TEXT NOT NULL CHECK (source IN ('ONLINE', 'OFFLINE')),
    opening_cash TEXT NOT NULL,
    expected_cash TEXT,
    actual_cash TEXT,
    opened_at TEXT NOT NULL,
    opened_at_client TEXT,
    closed_at TEXT,
    closed_at_client TEXT,
    sync_state TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (sync_state IN ('PENDING', 'SYNCED', 'QUARANTINED')),
    sync_error_code TEXT,
    sync_error_message TEXT,
    server_received_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE sales (
    client_order_id TEXT PRIMARY KEY NOT NULL,
    server_id TEXT UNIQUE,
    invoice_no TEXT,
    client_seq INTEGER NOT NULL UNIQUE CHECK (client_seq > 0),
    shift_id TEXT NOT NULL REFERENCES shifts(client_shift_id) ON DELETE RESTRICT,
    user_id TEXT NOT NULL,
    username TEXT NOT NULL,
    user_name TEXT NOT NULL,
    customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
    customer_name TEXT,
    settlement TEXT NOT NULL
        CHECK (settlement IN ('CASH', 'QRIS', 'TRANSFER', 'DEBIT', 'DEBT', 'MIXED')),
    source TEXT NOT NULL CHECK (source IN ('ONLINE', 'OFFLINE', 'GRACE')),
    status TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED', 'VOIDED')),
    subtotal TEXT NOT NULL,
    discount TEXT NOT NULL DEFAULT '0',
    total_amount TEXT NOT NULL,
    signature TEXT,
    sync_state TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (sync_state IN ('PENDING', 'SYNCED', 'QUARANTINED')),
    sync_error_code TEXT,
    sync_error_message TEXT,
    client_created_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    server_received_at TEXT,
    updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE sale_items (
    id TEXT PRIMARY KEY NOT NULL,
    sale_id TEXT NOT NULL REFERENCES sales(client_order_id) ON DELETE CASCADE,
    line_no INTEGER NOT NULL CHECK (line_no >= 1),
    product_id TEXT NOT NULL,
    product_unit_id TEXT NOT NULL,
    sku TEXT NOT NULL,
    product_name TEXT NOT NULL,
    unit_name TEXT NOT NULL,
    qty TEXT NOT NULL,
    qty_base TEXT NOT NULL,
    unit_price TEXT NOT NULL,
    discount TEXT NOT NULL DEFAULT '0',
    subtotal TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (sale_id, line_no)
) STRICT;

CREATE TABLE sale_payments (
    id TEXT PRIMARY KEY NOT NULL,
    sale_id TEXT NOT NULL REFERENCES sales(client_order_id) ON DELETE CASCADE,
    line_no INTEGER NOT NULL CHECK (line_no >= 1),
    method TEXT NOT NULL CHECK (method IN ('CASH', 'QRIS', 'TRANSFER', 'DEBIT')),
    amount TEXT NOT NULL,
    cash_received TEXT,
    change TEXT,
    payment_ref TEXT,
    paid_at TEXT NOT NULL,
    shift_id TEXT REFERENCES shifts(client_shift_id) ON DELETE SET NULL,
    received_by_user_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (sale_id, line_no)
) STRICT;

CREATE TABLE stock_movements (
    id TEXT PRIMARY KEY NOT NULL,
    sale_id TEXT REFERENCES sales(client_order_id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    location TEXT NOT NULL CHECK (location IN ('STORE', 'WAREHOUSE')),
    movement_type TEXT NOT NULL CHECK (movement_type IN (
        'ADJUSTMENT', 'OPNAME', 'PURCHASE', 'PURCHASE_CANCEL', 'RETURN',
        'SALE', 'SALE_VOID', 'TRANSFER_IN', 'TRANSFER_OUT'
    )),
    qty_change TEXT NOT NULL,
    reference_type TEXT NOT NULL
        CHECK (reference_type IN ('MANUAL', 'OPNAME', 'PURCHASE', 'RETURN', 'SALE', 'TRANSFER')),
    reference_id TEXT,
    flagged INTEGER NOT NULL DEFAULT 0 CHECK (flagged IN (0, 1)),
    flag_reason TEXT,
    notes TEXT,
    created_by_user_id TEXT,
    created_at TEXT NOT NULL,
    CHECK (flagged = 0 OR flag_reason IS NOT NULL)
) STRICT;

CREATE TABLE sync_batches (
    client_batch_id TEXT PRIMARY KEY NOT NULL,
    server_batch_id TEXT UNIQUE,
    batch_hash TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
    order_count INTEGER NOT NULL CHECK (order_count >= 0),
    shift_count INTEGER NOT NULL CHECK (shift_count >= 0),
    status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'IN_FLIGHT', 'COMPLETED', 'QUARANTINED')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_attempt_at TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (order_count + shift_count > 0)
) STRICT;

CREATE TABLE sync_queue (
    id INTEGER PRIMARY KEY,
    item_type TEXT NOT NULL CHECK (item_type IN ('SHIFT', 'SALE')),
    item_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'BATCHED', 'SYNCED', 'QUARANTINED')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TEXT,
    last_attempt_at TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    batch_id TEXT REFERENCES sync_batches(client_batch_id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (item_type, item_id)
) STRICT;

CREATE TABLE sync_batch_items (
    batch_id TEXT NOT NULL REFERENCES sync_batches(client_batch_id) ON DELETE CASCADE,
    item_type TEXT NOT NULL CHECK (item_type IN ('SHIFT', 'SALE')),
    item_id TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK (status IN ('PENDING', 'ACCEPTED', 'DUPLICATE', 'FLAGGED', 'REJECTED')),
    code TEXT,
    message TEXT,
    server_id TEXT,
    quarantined INTEGER NOT NULL DEFAULT 0 CHECK (quarantined IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (batch_id, item_type, item_id)
) STRICT;

CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY,
    occurred_at TEXT NOT NULL,
    category TEXT NOT NULL,
    event TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO', 'WARN', 'ERROR')),
    actor_user_id TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json))
) STRICT;

CREATE INDEX local_users_active_idx ON local_users (is_active);

CREATE INDEX device_keys_status_idx ON device_keys (status);
CREATE INDEX device_keys_accepted_until_idx ON device_keys (accepted_until);

CREATE INDEX catalog_products_category_idx ON catalog_products (category_id);
CREATE INDEX catalog_products_active_idx ON catalog_products (is_active);
CREATE INDEX catalog_products_name_idx ON catalog_products (name);

CREATE INDEX catalog_product_units_product_idx ON catalog_product_units (product_id);
CREATE UNIQUE INDEX catalog_product_units_barcode_idx
    ON catalog_product_units (barcode) WHERE barcode IS NOT NULL;

CREATE INDEX stock_balances_location_status_idx ON stock_balances (location, status);

CREATE INDEX customers_active_name_idx ON customers (is_active, name);
CREATE INDEX customers_phone_idx ON customers (phone);

CREATE UNIQUE INDEX shifts_one_open_per_user_idx
    ON shifts (user_id) WHERE status = 'OPEN';
CREATE INDEX shifts_user_idx ON shifts (user_id);
CREATE INDEX shifts_status_idx ON shifts (status);
CREATE INDEX shifts_opened_at_idx ON shifts (opened_at);
CREATE INDEX shifts_sync_state_idx ON shifts (sync_state);

CREATE INDEX sales_sync_state_idx ON sales (sync_state);
CREATE INDEX sales_shift_idx ON sales (shift_id);
CREATE INDEX sales_user_idx ON sales (user_id);
CREATE INDEX sales_created_at_idx ON sales (created_at);
CREATE INDEX sales_customer_idx ON sales (customer_id);

CREATE INDEX sale_items_sale_idx ON sale_items (sale_id);
CREATE INDEX sale_items_product_idx ON sale_items (product_id);

CREATE INDEX sale_payments_sale_idx ON sale_payments (sale_id, paid_at);
CREATE INDEX sale_payments_shift_idx ON sale_payments (shift_id);
CREATE INDEX sale_payments_paid_at_idx ON sale_payments (paid_at);

CREATE INDEX stock_movements_product_location_date_idx
    ON stock_movements (product_id, location, created_at);
CREATE INDEX stock_movements_reference_idx
    ON stock_movements (reference_type, reference_id);
CREATE INDEX stock_movements_sale_idx ON stock_movements (sale_id);
CREATE INDEX stock_movements_created_idx ON stock_movements (created_at);
CREATE INDEX stock_movements_flagged_idx
    ON stock_movements (created_at) WHERE flagged = 1;

CREATE INDEX sync_batches_status_idx ON sync_batches (status);
CREATE INDEX sync_batches_created_at_idx ON sync_batches (created_at);

CREATE INDEX sync_queue_status_next_attempt_idx ON sync_queue (status, next_attempt_at);
CREATE INDEX sync_queue_batch_idx ON sync_queue (batch_id);

CREATE INDEX sync_batch_items_status_idx ON sync_batch_items (status);
CREATE INDEX sync_batch_items_quarantined_idx
    ON sync_batch_items (updated_at) WHERE quarantined = 1;

CREATE INDEX audit_log_occurred_at_idx ON audit_log (occurred_at);
CREATE INDEX audit_log_category_event_idx ON audit_log (category, event);
CREATE INDEX audit_log_severity_idx ON audit_log (severity);
"#;

// Forward-only online return/void mirror. The server stays authoritative for
// refunds, gaps, and stock; these columns only reproduce its answer locally.
const RETURN_MIRROR_SCHEMA: &str = r#"
ALTER TABLE sales ADD COLUMN refunded_amount TEXT NOT NULL DEFAULT '0';
ALTER TABLE sales ADD COLUMN voided_at TEXT;
ALTER TABLE sales ADD COLUMN void_reason TEXT;
ALTER TABLE sales ADD COLUMN returns_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(returns_json));
ALTER TABLE sales ADD COLUMN mirror_refresh_pending INTEGER NOT NULL DEFAULT 0
    CHECK (mirror_refresh_pending IN (0, 1));
ALTER TABLE sale_items ADD COLUMN server_item_id TEXT;

CREATE UNIQUE INDEX sale_items_server_item_idx
    ON sale_items (server_item_id) WHERE server_item_id IS NOT NULL;
"#;

// A return attempt that is about to call the API, or whose response was lost.
// The key lets the server replay the same return; the payload lets the POS
// reject an edited retry instead of reporting the wrong refund as success.
const PENDING_RETURNS_SCHEMA: &str = r#"
CREATE TABLE pending_returns (
    sale_id TEXT PRIMARY KEY NOT NULL
        REFERENCES sales(client_order_id) ON DELETE CASCADE,
    client_return_id TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) STRICT;
"#;

pub fn migrations() -> Migrations<'static> {
    Migrations::new(vec![
        M::up(INITIAL_SCHEMA),
        M::up(RETURN_MIRROR_SCHEMA),
        M::up(PENDING_RETURNS_SCHEMA),
    ])
}
