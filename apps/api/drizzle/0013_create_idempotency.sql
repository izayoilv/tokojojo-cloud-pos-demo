ALTER TABLE "write_request_ledger" DROP CONSTRAINT "write_request_ledger_operation_valid";--> statement-breakpoint
ALTER TABLE "write_request_ledger" DROP CONSTRAINT "write_request_ledger_result_type_valid";--> statement-breakpoint
ALTER TABLE "write_request_ledger" ADD CONSTRAINT "write_request_ledger_operation_valid" CHECK ("write_request_ledger"."operation" in ('createPurchase', 'addPurchasePayment', 'createCashFlow', 'createCategory', 'createCustomer', 'createProduct', 'createSupplier', 'createUser'));--> statement-breakpoint
ALTER TABLE "write_request_ledger" ADD CONSTRAINT "write_request_ledger_result_type_valid" CHECK ("write_request_ledger"."result_type" IS NULL
        OR "write_request_ledger"."result_type" IN ('PURCHASE', 'CASH_FLOW', 'CATEGORY', 'CUSTOMER', 'PRODUCT', 'SUPPLIER', 'USER'));
