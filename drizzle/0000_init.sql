CREATE SCHEMA "game";
--> statement-breakpoint
CREATE TABLE "bet_awards" (
	"bet_id" text NOT NULL,
	"tournament_id" uuid NOT NULL,
	"player_id" text NOT NULL,
	"points" bigint NOT NULL,
	"settled_at" timestamp(6) with time zone NOT NULL,
	CONSTRAINT "bet_awards_bet_id_tournament_id_pk" PRIMARY KEY("bet_id","tournament_id"),
	CONSTRAINT "bet_awards_points_check" CHECK ("bet_awards"."points" > 0)
);
--> statement-breakpoint
CREATE TABLE "bets" (
	"bet_id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"player_id" text,
	"currency" text,
	"stake" numeric(21, 8),
	"win_amount" numeric(21, 8),
	"rate_to_usd" numeric(20, 10),
	"points" bigint,
	"settled_at" timestamp(6) with time zone,
	"rolled_back_at" timestamp(6) with time zone,
	"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bets_status_check" CHECK ("bets"."status" IN ('settled', 'rolled_back')),
	CONSTRAINT "bets_rollback_time_check" CHECK (("bets"."status" = 'rolled_back') = ("bets"."rolled_back_at" IS NOT NULL)),
	CONSTRAINT "bets_settled_fields_check" CHECK (num_nulls("bets"."player_id", "bets"."currency", "bets"."stake", "bets"."win_amount", "bets"."rate_to_usd", "bets"."points", "bets"."settled_at") IN (0, 7)
          AND ("bets"."status" = 'rolled_back' OR "bets"."player_id" IS NOT NULL)),
	CONSTRAINT "bets_points_check" CHECK ("bets"."points" >= 0)
);
--> statement-breakpoint
CREATE TABLE "game"."bets" (
	"bet_id" text PRIMARY KEY NOT NULL,
	"round_id" bigint NOT NULL,
	"player_id" text NOT NULL,
	"side" text NOT NULL,
	"stake" numeric(14, 2) NOT NULL,
	"win_amount" numeric(14, 2),
	"is_bot" boolean DEFAULT false NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "game"."rounds" (
	"id" bigint PRIMARY KEY NOT NULL,
	"opens_at" timestamp(6) with time zone NOT NULL,
	"locks_at" timestamp(6) with time zone NOT NULL,
	"closes_at" timestamp(6) with time zone NOT NULL,
	"status" text NOT NULL,
	"lock_price" numeric(20, 8),
	"close_price" numeric(20, 8),
	"winning_side" text,
	"cancel_reason" text,
	"published_at" timestamp(6) with time zone
);
--> statement-breakpoint
CREATE TABLE "tournament_scores" (
	"tournament_id" uuid NOT NULL,
	"player_id" text NOT NULL,
	"points" bigint NOT NULL,
	"reached_at" timestamp(6) with time zone NOT NULL,
	CONSTRAINT "tournament_scores_tournament_id_player_id_pk" PRIMARY KEY("tournament_id","player_id"),
	CONSTRAINT "tournament_scores_points_check" CHECK ("tournament_scores"."points" > 0)
);
--> statement-breakpoint
CREATE TABLE "tournaments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"starts_at" timestamp(6) with time zone NOT NULL,
	"ends_at" timestamp(6) with time zone NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(6) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tournaments_window_check" CHECK ("tournaments"."ends_at" > "tournaments"."starts_at")
);
--> statement-breakpoint
ALTER TABLE "bet_awards" ADD CONSTRAINT "bet_awards_bet_id_bets_bet_id_fk" FOREIGN KEY ("bet_id") REFERENCES "public"."bets"("bet_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bet_awards" ADD CONSTRAINT "bet_awards_tournament_id_tournaments_id_fk" FOREIGN KEY ("tournament_id") REFERENCES "public"."tournaments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game"."bets" ADD CONSTRAINT "bets_round_id_rounds_id_fk" FOREIGN KEY ("round_id") REFERENCES "game"."rounds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tournament_scores" ADD CONSTRAINT "tournament_scores_tournament_id_tournaments_id_fk" FOREIGN KEY ("tournament_id") REFERENCES "public"."tournaments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bet_awards_player_idx" ON "bet_awards" USING btree ("tournament_id","player_id","settled_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "game_bets_round_idx" ON "game"."bets" USING btree ("round_id");--> statement-breakpoint
CREATE INDEX "game_bets_player_idx" ON "game"."bets" USING btree ("player_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "rounds_unpublished_idx" ON "game"."rounds" USING btree ("closes_at") WHERE "game"."rounds"."published_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tournament_scores_rank_idx" ON "tournament_scores" USING btree ("tournament_id","points" DESC NULLS LAST,"reached_at","player_id");--> statement-breakpoint
CREATE INDEX "tournaments_window_idx" ON "tournaments" USING btree ("starts_at","ends_at");