-- paperclip:migration-compat requires_staging: The old writer can select the wrong history row after a legacy-key collision. Stop old attribution writers before applying; start only the new release. Staged PR only; deploy approval is separate.
CREATE UNIQUE INDEX IF NOT EXISTS "issue_child_carrier_attributions_history_uq" ON "issue_child_carrier_attributions" USING btree ("company_id","child_issue_id","provider",lower("owner"),lower("repo"),"ancestor_issue_id","pull_request_number","head_sha");
--> statement-breakpoint
DROP INDEX IF EXISTS "issue_child_carrier_attributions_child_pr_head_uq";