-- IRB privacy migration: saved-location coordinates, display name, and free-text
-- description must no longer be required (or newly collected) server-side — they
-- live exclusively on-device from this point forward (see
-- src/services/LocationRepository.ts in the app repo, and
-- utils/locationPrivacy.js / routes/location.js in this repo).
--
-- This migration does NOT delete any existing data. `lat`/`long`/`name` simply
-- become nullable (with no default) so that a location created after this
-- migration can be inserted with only `user_id`/`type`, leaving those three
-- columns genuinely NULL instead of silently inheriting the old
-- NOT NULL DEFAULT 'Home Location' placeholder. Existing rows are untouched —
-- their lat/long/name remain exactly as they are until the owning device
-- completes the one-time legacy-export flow (routes/location.js
-- GET/POST /locations/legacy-export[/ack]) and the later, separately-authorized
-- column-drop migration described in this project's rollout runbook.
--
-- `legacy_exported_at` marks a pre-migration row (one that still has non-NULL
-- lat/long) as having been downloaded to and acknowledged by the owning
-- device. It is NULL for every row until the device's one-time migration
-- completes for that row, and is never set for a row created after this
-- migration (those rows have NULL lat/long to begin with, so there is nothing
-- to export). Idempotent/restartable: the export endpoint always re-queries
-- `WHERE legacy_exported_at IS NULL`, so an interrupted migration simply picks
-- up the same not-yet-acknowledged rows on retry.
--
-- NOTE: this project has no automated migration runner (see package.json —
-- no "migrate" script). Apply this by hand against the target database BEFORE
-- deploying the code in this change set. Re-running this file against a
-- database that has already been migrated will fail on the duplicate column
-- (`legacy_exported_at`) — that is expected and safe to ignore, same contract
-- as migrations/002_add_location_activities.sql.

ALTER TABLE locations
  MODIFY COLUMN lat decimal(10,8) NULL DEFAULT NULL,
  MODIFY COLUMN `long` decimal(11,8) NULL DEFAULT NULL,
  MODIFY COLUMN name varchar(255) NULL DEFAULT NULL,
  ADD COLUMN legacy_exported_at datetime NULL DEFAULT NULL;
