# Saved-location coordinate privacy migration — rollout runbook

Moves saved-location coordinates, exact names, and free-text descriptions off
the backend entirely (IRB privacy requirement). Going forward the backend only
ever receives/stores a generic **category** (the existing `type` column) and an
opaque numeric id. Coordinates/name/description live exclusively on-device, in
an encrypted, account-scoped local store (Android Keystore-backed
`EncryptedSharedPreferences`, iOS Keychain). See:

- Backend: `utils/locationPrivacy.js`, `routes/location.js`, `routes/geofence.js`,
  `utils/locationNotificationPayload.js`.
- App: `src/services/LocationRepository.ts`, `src/services/GeofenceService.ts`.
- Native: `android/.../geofence/{LocationStore,SecureStorage}.kt`,
  `ios/Talk_around_town_trail/{LocationStore,GLMKeychain}.m`.

## 1. Database migration

This project has no automated migration runner. Back up the production
database, then run:

```bash
mysql -u YOUR_DB_USER -p YOUR_DB_NAME < migrations/006_location_privacy_device_only.sql
```

This makes `lat`, `long`, and `name` nullable (no default) and adds a nullable
`legacy_exported_at` column. **It does not delete or modify any existing row** —
every pre-migration location keeps its coordinates/name exactly as-is until the
owning device completes the one-time export below.

Verify:

```sql
SHOW CREATE TABLE locations;
```

**Deploy order matters:** apply this migration before deploying the updated
backend code — the new `addLocation`/`updateLocation` contract (category only)
relies on `lat`/`long`/`name` being nullable.

## 2. Deploy backend

```bash
npm ci
node --test tests/*.test.js          # 134 tests as of this change, all passing
pm2 restart ecosystem.config.cjs --env production
```

What changed in the request/response contract (see `routes/location.js`,
`routes/geofence.js`):

| Endpoint | Before | After |
|---|---|---|
| `POST /endpoint/addLocation` | `{latitude, longitude, name, description, type}` → stored coords/name server-side | `{type}` only; coordinate/name/address fields **rejected with 400**, never logged or echoed |
| `PUT /endpoint/updateLocation` | `{id, type, name, description}` | `{id, type}` only — name/description are device-only edits now |
| `GET /endpoint/geofence-sync` | `{locations: [{id, name, type, lat, lng}]}` | `{locations: [{id, type}]}` — no coordinates, no name |
| `POST /endpoint/geofence-enter` | unchanged contract (already id-only) | response no longer includes `locationName` for a post-migration location; native app substitutes its own local display name |
| `GET /endpoint/locations/legacy-export` *(new)* | — | one-time, owner-scoped, authenticated export of any row this user still has server-side coordinates for and hasn't acknowledged yet |
| `POST /endpoint/locations/legacy-export/ack` *(new)* | — | marks exported ids as migrated (`legacy_exported_at`); never accepts coordinate values |

Also fixed while in this code (directly relevant, low-risk):

- `routes/auth.js` registration no longer logs or inserts a client-supplied
  `location` — dead code path the current app build never actually sends.
- `routes/dashboard.js`'s eight aggregate endpoints (location names/types,
  user names/emails) now require `authorizeAdmin`, not just a valid JWT — they
  were reachable by any authenticated user before this change.
- `routes/diagnostics.js`'s `/log` endpoint now redacts any coordinate-shaped
  key in client-supplied `metadata` before buffering/logging it (defense in
  depth; the client no longer sends this, but the endpoint is generic).

## 3. Deploy the app (staged rollout)

Because `addLocation`/`updateLocation` reject coordinate/name fields outright,
**an old app build that still sends them will get a 400 on every new-location
save and every name/description edit as soon as the new backend is live.**
Existing saved locations, geofencing, and notifications for those old builds
keep working — only *new* saves/edits of that specific kind break. This is the
unavoidable conflict the task called out: a backend that still accepts
coordinates is not privacy-compliant, so there is no way to keep arbitrarily
old clients fully functional once the server-side change ships. Mitigate with
a forced-update gate (app-version check) timed to the new app build's store
rollout, not left indefinite.

Rollout sequence:

1. **Fresh installs** (new backend + new app): never touch the legacy path at
   all — `addLocation` mints an id from a category, `LocationRepository`
   stores everything else locally. No action needed.
2. **Existing installs, updated app, same device**: on next login,
   `AuthContext.login()` calls `LocationRepository.migrateLegacyIfNeeded()`
   before registering geofences. It fetches `GET
   .../locations/legacy-export`, saves each row into the native encrypted
   store (full fidelity: coordinates, name, description, category), then acks
   the ids. Already-local locations are untouched (upsert by id). No data
   loss on a normal upgrade.
3. **Migration failure/interruption**: if the export fetch fails, nothing
   changes (next login retries). If the local save succeeds but the ack
   fails, the next `migrateLegacyIfNeeded()` call re-fetches and re-saves the
   *same* rows (idempotent upsert) and retries the ack — no duplication, no
   data loss, fully restartable by construction (no special resume state
   needed).
4. **Existing installs, old app, not yet updated**: saved-location *viewing*
   (`POST /endpoint/locations`), the legacy FCM nearby-check
   (`POST /endpoint/`), and existing geofence notifications keep working for
   rows that still have server-side coordinates. **Adding or editing a
   location fails** (400, by design — see above). Push the app-store update
   promptly; consider a minimum-supported-version gate if the window needs to
   be short.
5. **Account deletion**: already deletes the `locations` rows server-side
   (`routes/auth.js`, unchanged) and now also deletes the device's encrypted
   local store for that account (`GeofenceService.clearAccountData`,
   `AuthContext.deleteAccount`).
6. **Final removal of legacy access** (do not do this yet — separate,
   explicitly authorized change): once telemetry shows migration completion
   near 100% and old app builds are no longer in the field,
   - Drop `GET/POST /endpoint/locations/legacy-export[/ack]` and the legacy
     `lat IS NOT NULL` branch of `POST /endpoint/` and the full-row
     `POST /endpoint/locations` list endpoint.
   - Run a one-time, explicitly-authorized cleanup that nulls (or drops)
     `lat`, `long`, `name`, `desc` on any row where `legacy_exported_at IS NOT
     NULL` (confirmed migrated) — **do not run this automatically**; it
     requires a human decision and a fresh backup immediately before.
   - After that, drop the now-always-NULL columns in a follow-up migration.

## 4. Known pre-existing coordinate data outside the app/DB code path

Not touched by this change — flagged for separate, explicitly-authorized
handling, not deleted or modified here:

- `dev-enact-backup.sql` and `enact_dump.sql` (repo root) — full plaintext
  MySQL dumps containing real users' lat/long and free-text descriptions.
  These predate this change and are not generated by any script in this repo.
- Any server log retention / log aggregation outside this codebase that may
  have captured the pre-migration `console.log('Registration request:', ...)`
  line (removed in this change, but historical logs may still exist elsewhere).
- `database_export/` is present but empty — no action needed.

## 5. What still requires a human decision before being run

- The column-drop migration in step 3.6 above.
- Any retention/deletion policy for `dev-enact-backup.sql` / `enact_dump.sql`.
- Choosing and enforcing a minimum app version once rollout telemetry shows
  migration is complete.
