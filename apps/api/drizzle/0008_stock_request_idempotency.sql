CREATE TABLE "stock_request_ledger" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"device_id" uuid,
	"operation" text NOT NULL,
	"client_request_id" uuid NOT NULL,
	"payload_fingerprint" text NOT NULL,
	"result_type" text,
	"result_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_request_ledger_operation_valid" CHECK ("stock_request_ledger"."operation" in ('receiveStock', 'adjustStock', 'createTransfer', 'createOpname')),
	CONSTRAINT "stock_request_ledger_fingerprint_valid" CHECK ("stock_request_ledger"."payload_fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "stock_request_ledger_result_pair" CHECK (("stock_request_ledger"."result_type" IS NULL AND "stock_request_ledger"."result_id" IS NULL)
        OR ("stock_request_ledger"."result_type" IS NOT NULL AND "stock_request_ledger"."result_id" IS NOT NULL)),
	CONSTRAINT "stock_request_ledger_result_type_valid" CHECK ("stock_request_ledger"."result_type" IS NULL
        OR "stock_request_ledger"."result_type" IN ('PURCHASE', 'OPNAME', 'TRANSFER'))
);
--> statement-breakpoint
ALTER TABLE "stock_request_ledger" ADD CONSTRAINT "stock_request_ledger_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_request_ledger" ADD CONSTRAINT "stock_request_ledger_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stock_request_ledger_scope_unique" ON "stock_request_ledger" USING btree ("actor_user_id",coalesce("device_id", '00000000-0000-0000-0000-000000000000'::uuid),"operation","client_request_id");--> statement-breakpoint
CREATE INDEX "stock_request_ledger_created_at_idx" ON "stock_request_ledger" USING btree ("created_at");
