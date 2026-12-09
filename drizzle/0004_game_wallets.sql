CREATE TABLE "game"."wallet_ops" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "game"."wallet_ops_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"player_id" text NOT NULL,
	"kind" text NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"bet_id" text,
	"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wallet_ops_kind_check" CHECK ("game"."wallet_ops"."kind" IN ('grant', 'stake', 'payout', 'refund', 'void', 'topup')),
	CONSTRAINT "wallet_ops_bet_check" CHECK (("game"."wallet_ops"."bet_id" IS NULL) = ("game"."wallet_ops"."kind" IN ('grant', 'topup')))
);
--> statement-breakpoint
CREATE TABLE "game"."wallets" (
	"player_id" text PRIMARY KEY NOT NULL,
	"balance" numeric(14, 2) NOT NULL,
	"updated_at" timestamp(6) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "game"."wallet_ops" ADD CONSTRAINT "wallet_ops_player_id_wallets_player_id_fk" FOREIGN KEY ("player_id") REFERENCES "game"."wallets"("player_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game"."wallet_ops" ADD CONSTRAINT "wallet_ops_bet_id_bets_bet_id_fk" FOREIGN KEY ("bet_id") REFERENCES "game"."bets"("bet_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wallet_ops_bet_kind_idx" ON "game"."wallet_ops" USING btree ("bet_id","kind") WHERE "game"."wallet_ops"."bet_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "wallet_ops_player_idx" ON "game"."wallet_ops" USING btree ("player_id");