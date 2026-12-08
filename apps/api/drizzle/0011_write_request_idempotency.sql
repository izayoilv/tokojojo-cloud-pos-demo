CREATE TABLE "write_request_ledger" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"device_id" uuid,
	"operation" text NOT NULL,
	"client_request_id" uuid NOT NULL,
	"payload_fingerprint" text NOT NULL,
	"result_type" text,
	"result_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "write_request_ledger_operation_valid" CHECK ("write_request_ledger"."operation" in ('createPurchase', 'addPurchasePayment', 'createSaleReturn', 'createCashFlow')),
	CONSTRAINT "write_request_ledger_fingerprint_valid" CHECK ("write_request_ledger"."payload_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "write_request_ledger_result_pair" CHECK (("write_request_ledger"."result_type" IS NULL AND "write_request_ledger"."result_id" IS NULL)
        OR ("write_request_ledger"."result_type" IS NOT NULL AND "write_request_ledger"."result_id" IS NOT NULL)),
	CONSTRAINT "write_request_ledger_result_type_valid" CHECK ("write_request_ledger"."result_type" IS NULL
        OR "write_request_ledger"."result_type" IN ('PURCHASE', 'SALE_RETURN', 'CASH_FLOW'))
);
--> statement-breakpoint
ALTER TABLE "write_request_ledger" ADD CONSTRAINT "write_request_ledger_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "write_request_ledger" ADD CONSTRAINT "write_request_ledger_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "write_request_ledger_scope_unique" ON "write_request_ledger" USING btree ("actor_user_id",coalesce("device_id", '00000000-0000-0000-0000-000000000000'::uuid),"operation","client_request_id");--> statement-breakpoint
CREATE INDEX "write_request_ledger_created_at_idx" ON "write_request_ledger" USING btree ("created_at");
