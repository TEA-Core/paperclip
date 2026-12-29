-- paperclip:migration-compat online_compatible: nullable jsonb column addition is metadata-only and old readers continue to see null.
ALTER TABLE "records" ADD COLUMN "source_trust" jsonb;