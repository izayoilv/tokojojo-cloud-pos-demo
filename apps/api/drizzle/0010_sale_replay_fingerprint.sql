ALTER TABLE "sales" ADD COLUMN "replay_fingerprint" text;--> statement-breakpoint
ALTER TABLE "sales" ADD CONSTRAINT "sales_replay_fingerprint_format" CHECK ("sales"."replay_fingerprint" IS NULL
        OR "sales"."replay_fingerprint" ~ '^[0-9a-f]{64}$');
