CREATE TABLE "audiobook_up_next_items" (
	"user_id" integer NOT NULL,
	"book_id" integer NOT NULL,
	"position" integer NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audiobook_up_next_items_user_id_book_id_pk" PRIMARY KEY("user_id","book_id")
);
--> statement-breakpoint
DROP INDEX "book_series_normalized_name_uidx";--> statement-breakpoint
DROP INDEX "book_series_memberships_series_order_book_idx";--> statement-breakpoint
DROP INDEX "bm_series_id_order_book_id_idx";--> statement-breakpoint
DROP INDEX "bm_series_order_sort_idx";--> statement-breakpoint
ALTER TABLE "book_series" ADD COLUMN "kind" varchar(12) DEFAULT 'books' NOT NULL;--> statement-breakpoint
ALTER TABLE "book_series" ADD COLUMN "issue_naming" jsonb;--> statement-breakpoint
ALTER TABLE "book_series_memberships" ADD COLUMN "series_order_date" date;--> statement-breakpoint
ALTER TABLE "book_metadata" ADD COLUMN "published_date_precision" varchar(5);--> statement-breakpoint
ALTER TABLE "book_metadata" ADD COLUMN "issue_end_date" date;--> statement-breakpoint
ALTER TABLE "book_metadata" ADD COLUMN "issue_number_end" varchar(20);--> statement-breakpoint
ALTER TABLE "book_metadata" ADD COLUMN "issue_label" varchar(200);--> statement-breakpoint
ALTER TABLE "book_metadata" ADD COLUMN "issue_special" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "book_metadata" ADD COLUMN "series_order_date" date;--> statement-breakpoint
ALTER TABLE "audiobook_progress" ADD COLUMN "client_kind" text;--> statement-breakpoint
ALTER TABLE "bookmarks" ADD COLUMN "page_index" integer;--> statement-breakpoint
ALTER TABLE "book_file_chapters" ADD COLUMN "extractor_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "audiobook_up_next_items" ADD CONSTRAINT "audiobook_up_next_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audiobook_up_next_items" ADD CONSTRAINT "audiobook_up_next_items_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audiobook_up_next_items_user_position_idx" ON "audiobook_up_next_items" USING btree ("user_id","position");--> statement-breakpoint
CREATE INDEX "audiobook_up_next_items_book_id_idx" ON "audiobook_up_next_items" USING btree ("book_id");--> statement-breakpoint
CREATE UNIQUE INDEX "book_series_normalized_name_kind_uidx" ON "book_series" USING btree ("normalized_name","kind");--> statement-breakpoint
CREATE INDEX "book_series_kind_idx" ON "book_series" USING btree ("kind") WHERE "book_series"."kind" <> 'books';--> statement-breakpoint
CREATE INDEX "book_series_memberships_series_order_date_idx" ON "book_series_memberships" USING btree ("series_id","series_order_date","book_id") WHERE "book_series_memberships"."series_order_date" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "bookmarks_user_book_file_page_uidx" ON "bookmarks" USING btree ("user_id","book_id","book_file_id","page_index") WHERE "bookmarks"."page_index" is not null and "bookmarks"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "book_series_memberships_series_order_book_idx" ON "book_series_memberships" USING btree ("series_id",(CASE WHEN "series_unit" IN ('chapter', 'issue') THEN 1 WHEN "series_unit" IS NULL AND "series_index" IS NULL THEN 2 ELSE 0 END),"series_order_date",(ARRAY[split_part("series_volume_index", '.', 1)::numeric, CASE WHEN "series_volume_index" IS NULL THEN NULL WHEN strpos("series_volume_index", '.') = 0 THEN -1::numeric ELSE split_part("series_volume_index", '.', 2)::numeric END]),(CASE WHEN "series_index" IS NULL THEN NULL ELSE ARRAY[split_part("series_index", '.', 1)::numeric, CASE WHEN strpos("series_index", '.') = 0 THEN -1::numeric ELSE split_part("series_index", '.', 2)::numeric END] END),"series_index" COLLATE "C","book_id");--> statement-breakpoint
CREATE INDEX "bm_series_id_order_book_id_idx" ON "book_metadata" USING btree ("series_id",(CASE WHEN "series_unit" IN ('chapter', 'issue') THEN 1 WHEN "series_unit" IS NULL AND "series_index" IS NULL THEN 2 ELSE 0 END),"series_order_date",(ARRAY[split_part("series_volume_index", '.', 1)::numeric, CASE WHEN "series_volume_index" IS NULL THEN NULL WHEN strpos("series_volume_index", '.') = 0 THEN -1::numeric ELSE split_part("series_volume_index", '.', 2)::numeric END]),(CASE WHEN "series_index" IS NULL THEN NULL ELSE ARRAY[split_part("series_index", '.', 1)::numeric, CASE WHEN strpos("series_index", '.') = 0 THEN -1::numeric ELSE split_part("series_index", '.', 2)::numeric END] END),"series_index" COLLATE "C","book_id");--> statement-breakpoint
CREATE INDEX "bm_series_order_sort_idx" ON "book_metadata" USING btree ((CASE WHEN "series_unit" IN ('chapter', 'issue') THEN 1 WHEN "series_unit" IS NULL AND "series_index" IS NULL THEN 2 ELSE 0 END),"series_order_date",(ARRAY[split_part("series_volume_index", '.', 1)::numeric, CASE WHEN "series_volume_index" IS NULL THEN NULL WHEN strpos("series_volume_index", '.') = 0 THEN -1::numeric ELSE split_part("series_volume_index", '.', 2)::numeric END]),(CASE WHEN "series_index" IS NULL THEN NULL ELSE ARRAY[split_part("series_index", '.', 1)::numeric, CASE WHEN strpos("series_index", '.') = 0 THEN -1::numeric ELSE split_part("series_index", '.', 2)::numeric END] END),"series_index" COLLATE "C","book_id");--> statement-breakpoint
ALTER TABLE "book_series" ADD CONSTRAINT "book_series_kind_chk" CHECK ("book_series"."kind" in ('books', 'periodical'));--> statement-breakpoint
ALTER TABLE "book_metadata" ADD CONSTRAINT "book_metadata_published_date_precision_chk" CHECK ("book_metadata"."published_date_precision" is null or "book_metadata"."published_date_precision" in ('day', 'month', 'year'));--> statement-breakpoint
ALTER TABLE "book_metadata" ADD CONSTRAINT "book_metadata_issue_number_end_format_chk" CHECK ("book_metadata"."issue_number_end" is null or "book_metadata"."issue_number_end" ~ '^[0-9]+([.][0-9]+)?$');--> statement-breakpoint
ALTER TABLE "bookmarks" ADD CONSTRAINT "bookmarks_page_index_chk" CHECK ("bookmarks"."page_index" is null or ("bookmarks"."page_index" >= 0 and "bookmarks"."cfi" is null and "bookmarks"."position_seconds" is null));