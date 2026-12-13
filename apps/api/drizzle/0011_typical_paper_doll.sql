ALTER TABLE "sale_returns" ADD COLUMN "client_return_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "sale_returns_sale_client_return_id_unique" ON "sale_returns" USING btree ("sale_id","client_return_id");
