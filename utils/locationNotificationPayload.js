const MAX_TIPS = 3;

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

// Matches the tip shape produced by the in-app "Ask your Companion" chat flow
// (personalizationService.generateTipsStreamNDJSON's emitLine) so a tip looks
// identical whether it arrived via a location notification or via chat.
const normalizeTip = tip => {
    const title = clean(tip.title || 'Parenting tip');
    const body = clean(tip.body || tip.description || '');
    const details = clean(tip.details || '');
    return {
        id: tip.id,
        title,
        body,
        details,
        audioUrl: null,
        categories: Array.isArray(tip.categories) ? tip.categories : [],
        isGenerated: Boolean(tip.isGenerated),
    };
};

// `location.name` is only ever present for a pre-migration legacy row (see
// migrations/006_location_privacy_device_only.sql and the /locations/legacy-export
// endpoints in routes/location.js) — the backend never stores a display name for a
// location created after this migration. When it's absent we fall back to a generic
// title/body built from the category alone; the native geofence layer (Android
// GeofenceWorker.kt / iOS GeofenceLocationManager.m) then substitutes its own
// on-device display name into the title before showing the notification, so the
// user still sees "You've arrived at {real name}" without the backend ever knowing
// that name. The legacy FCM path (routes/location.js's root POST /) has no such
// native substitution step, so it keeps relying on this function's name-aware
// branch for as long as unmigrated legacy rows exist.
export function buildLocationNotificationPayload({ location, tips = [], notificationId }) {
    const normalizedTips = tips.slice(0, MAX_TIPS).map(normalizeTip);
    const rawName = typeof location?.name === 'string' ? clean(location.name) : '';
    const locationName = rawName || null;
    const locationType = clean(location?.type || 'Location');

    const title = locationName
        ? `You've arrived at ${locationName}`
        : "You've arrived at your saved location";
    const tipLines = normalizedTips
        .map((tip, index) => {
            const text = tip.body || tip.details;
            return text ? `${index + 1}. ${tip.title}: ${text}` : `${index + 1}. ${tip.title}`;
        })
        .filter(Boolean);

    const tipsHeader = locationName ? `Tips for ${locationName}:` : `Tips for this ${locationType}:`;
    const body = tipLines.length
        ? `${tipsHeader}\n${tipLines.join('\n')}`
        : `Tips for ${locationType} at ${locationName || 'this location'}`;

    return {
        title,
        body,
        notificationType: 'location_parenting_tips',
        locationId: location?.id != null ? String(location.id) : '',
        // Omitted (not sent as null/empty string) rather than included-but-empty, so a
        // client can distinguish "no name was ever known" from "name was empty" and the
        // field never round-trips through logs that happen to dump the payload shape.
        ...(locationName ? { locationName } : {}),
        locationType,
        tips: normalizedTips,
        generatedTipMetadata: {
            count: normalizedTips.length,
            hasGeneratedTips: normalizedTips.some(tip => tip.isGenerated),
        },
        notificationId,
    };
}

// Shared by the legacy JS-polling path (routes/location.js) and the native geofence
// path (routes/geofence.js) so both produce identical tip-generation prompts for the
// same location. `locationName` is omitted by the geofence path (see module comment
// above) — the prompt then reads generically from the category alone.
export function buildLocationTipPrompt({ domainDesc, locationName, locationType, childContext = '' }) {
    const place = locationName || (locationType ? `a nearby ${locationType.toLowerCase()}` : 'this location');
    const base = `${domainDesc} activities at ${place}`;
    return childContext ? `${base} for children (${childContext})` : base;
}

export function notificationDataForPush(payload) {
    return {
        notificationType: payload.notificationType,
        notificationId: String(payload.notificationId || ''),
        locationType: payload.locationType,
        locationId: String(payload.locationId || ''),
        // FCM `data` payloads require string values — coerce rather than pass
        // `undefined` through on a (non-legacy) payload with no locationName.
        locationName: payload.locationName || '',
        tips: JSON.stringify(payload.tips || []),
        generatedTipMetadata: JSON.stringify(payload.generatedTipMetadata || {}),
    };
}
