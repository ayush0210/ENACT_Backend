import assert from 'node:assert/strict';
import test from 'node:test';
import {
    isValidLocationCategory,
    findForbiddenLocationFields,
    stripForbiddenMetadata,
    LOCATION_CATEGORIES,
} from '../utils/locationPrivacy.js';

// --- Category allowlist ---

test('accepts every current app dropdown category', () => {
    for (const category of ['Library', 'Park / outside', 'Faith-based organization', 'In a vehicle']) {
        assert.equal(isValidLocationCategory(category), true, category);
    }
});

test('accepts historical pre-dropdown-change categories so legacy rows stay editable', () => {
    assert.equal(isValidLocationCategory('Grocery Store'), true);
    assert.equal(isValidLocationCategory('Bus/Walk'), true);
});

test('rejects an arbitrary/unknown category string', () => {
    assert.equal(isValidLocationCategory('123 Main St'), false);
    assert.equal(isValidLocationCategory(''), false);
    assert.equal(isValidLocationCategory(undefined), false);
    assert.equal(isValidLocationCategory(null), false);
});

test('LOCATION_CATEGORIES has no duplicate entries', () => {
    assert.equal(new Set(LOCATION_CATEGORIES).size, LOCATION_CATEGORIES.length);
});

// --- Forbidden-field detection (addLocation / updateLocation request bodies) ---

test('flags every coordinate/identifying field name, case-sensitively exact', () => {
    const body = {
        latitude: 29.6, longitude: -82.3, name: 'Walmart', description: 'by the gas station',
        type: 'Grocery / big box store',
    };
    const forbidden = findForbiddenLocationFields(body);
    assert.deepEqual(forbidden.sort(), ['description', 'latitude', 'longitude', 'name']);
});

test('a body with only an allowed field (type) reports no forbidden fields', () => {
    assert.deepEqual(findForbiddenLocationFields({type: 'Library'}), []);
});

test('an empty or missing body reports no forbidden fields', () => {
    assert.deepEqual(findForbiddenLocationFields({}), []);
    assert.deepEqual(findForbiddenLocationFields(undefined), []);
});

test('flags placeId/place_id/address/coords variants', () => {
    assert.deepEqual(findForbiddenLocationFields({placeId: 'x'}), ['placeId']);
    assert.deepEqual(findForbiddenLocationFields({place_id: 'x'}), ['place_id']);
    assert.deepEqual(findForbiddenLocationFields({address: 'x'}), ['address']);
    assert.deepEqual(findForbiddenLocationFields({coords: {}}), ['coords']);
});

// --- Diagnostics metadata redaction ---

test('redacts a coordinate-shaped key at the top level of metadata', () => {
    const redacted = stripForbiddenMetadata({latitude: 29.6, longitude: -82.3, accuracy: 5, eventName: 'ok'});
    assert.equal(redacted.latitude, '[redacted]');
    assert.equal(redacted.longitude, '[redacted]');
    assert.equal(redacted.accuracy, '[redacted]');
    assert.equal(redacted.eventName, 'ok');
});

test('redacts coordinate-shaped keys nested inside metadata', () => {
    const redacted = stripForbiddenMetadata({location: {lat: 1, lng: 2, name: 'Home'}});
    assert.equal(redacted.location.lat, '[redacted]');
    assert.equal(redacted.location.lng, '[redacted]');
    assert.equal(redacted.location.name, '[redacted]');
});

test('leaves non-identifying metadata (ids, counts, booleans) untouched', () => {
    const redacted = stripForbiddenMetadata({locationId: '7', count: 3, hasFine: true});
    assert.deepEqual(redacted, {locationId: '7', count: 3, hasFine: true});
});

test('passes through non-object metadata (null/undefined/string) unchanged', () => {
    assert.equal(stripForbiddenMetadata(null), null);
    assert.equal(stripForbiddenMetadata(undefined), undefined);
    assert.equal(stripForbiddenMetadata('plain string'), 'plain string');
});

test('does not throw on a deeply nested structure (depth cap)', () => {
    const deep = {a: {b: {c: {d: {e: {lat: 1}}}}}};
    assert.doesNotThrow(() => stripForbiddenMetadata(deep));
});
