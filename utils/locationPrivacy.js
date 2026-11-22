// IRB privacy boundary: our backend must never receive, persist, or log a saved
// location's GPS coordinates or any field that could re-identify the physical
// place (exact address, Google Place ID, free-text display name). The backend
// may only receive a generic category and the opaque numeric id it assigns.
//
// Coordinates, display names, and radius live exclusively on-device from this
// point forward (see src/services/LocationRepository.ts in the app repo). The
// `locations` table keeps `lat`/`long`/`name`/`desc` columns only to serve
// previously-collected rows through the one-time legacy-export flow below —
// see routes/location.js's /locations/legacy-export endpoints and
// migrations/006_location_privacy_device_only.sql.

// Mirrors src/data/locationTypes.ts (current dropdown) plus the historical
// `type` values already present in production data (see enact_dump.sql) so
// editing a pre-migration row's category never fails validation.
export const LOCATION_CATEGORIES = [
    // Current app dropdown (src/data/locationTypes.ts)
    'Park / outside',
    'School / daycare',
    "Friend / relative's home",
    'Museum',
    'Athletic event / stadium',
    'Restaurant',
    'Library',
    'Grocery / big box store',
    'Office building',
    'In a vehicle',
    'Faith-based organization',
    // Historical values seen in production rows predating the current dropdown
    'Park',
    'Bus/Walk',
    'Grocery Store',
    'Waiting Room',
    "Other's Home",
    'Home',
    'default',
];

export function isValidLocationCategory(value) {
    return typeof value === 'string' && LOCATION_CATEGORIES.includes(value);
}

// Fields that must never appear in a request/response body on the new,
// device-only location endpoints — coordinates, exact address, Google Place
// ID, or the free-text display name. Checked by key presence only; we never
// echo the forbidden value back (not in the response, not in a log line).
const FORBIDDEN_LOCATION_FIELDS = [
    'latitude',
    'longitude',
    'lat',
    'lng',
    'long',
    'coords',
    'coordinates',
    'address',
    'placeId',
    'place_id',
    'name',
    'description',
    'desc',
];

export function findForbiddenLocationFields(body) {
    if (!body || typeof body !== 'object') return [];
    return Object.keys(body).filter(key => FORBIDDEN_LOCATION_FIELDS.includes(key));
}

// Recursively strips any forbidden-looking key from a free-form metadata object
// before it is logged or buffered (routes/diagnostics.js). Defense in depth: the
// app should never send coordinates in diagnostics metadata, but this guarantees
// the server-side ring buffer and console output can't carry them even if it does.
const FORBIDDEN_METADATA_KEYS = new Set([
    ...FORBIDDEN_LOCATION_FIELDS,
    'accuracy',
]);

export function stripForbiddenMetadata(value, depth = 0) {
    if (depth > 3 || value == null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        return value.map(item => stripForbiddenMetadata(item, depth + 1));
    }
    const result = {};
    for (const [key, val] of Object.entries(value)) {
        if (FORBIDDEN_METADATA_KEYS.has(key)) {
            result[key] = '[redacted]';
            continue;
        }
        result[key] = stripForbiddenMetadata(val, depth + 1);
    }
    return result;
}
