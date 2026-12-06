// Regression tests for the cross-user tip leak found in the pre-usability-
// session reliability review: three "candidate tip" queries in
// services/personalizationService.js joined tip_embeddings -> tips with no
// `source` filter. AI-generated tips are routinely personalized with a
// specific family's real child name baked into the title/body (see
// upsertGeneratedTip, and the same root cause already fixed in
// routes/tips.js's /most-liked and in this file's own getPopularTips), so
// any unfiltered join made that content eligible to be recommended to a
// DIFFERENT user. Fixed by adding `AND t.source = 'db'` to all three:
//   - getContextualPersonalizedTips  (the WS Companion's DB fallback/top-up)
//   - generatePersonalizedTipsForQuery's RAG context query (REST enhanced-tips)
//   - getPersonalizedTips            (GET /api/personalization/recommendations)
//
// This file combines the two verification techniques already used
// elsewhere in this test suite for exactly this situation:
//   1. A source-level regression guard (same pattern as
//      wsScopeCheckRegression.test.js) pinning that each query's SQL text
//      still contains the source filter — fails immediately if someone
//      removes it, with no DB/network dependency.
//   2. A behavioral test, with entirely synthetic data, that actually runs
//      the real getContextualPersonalizedTips/getPersonalizedTips against a
//      fake mysql2 pool and a fake OpenAI client (via node:test's
//      `mock.module`, run with --experimental-test-module-mocks — see
//      package.json's "test:tip-isolation" script). This exercises the real
//      production code path end to end, proving a synthetic "User A" tip
//      (source='ai', containing a fake distinctive child name) can never be
//      returned to "User B" through either function, while a synthetic
//      source='db' seed tip still can (so the test isn't just observing an
//      empty-result fallback).
//
// config/db.js creates a REAL mysql2 pool and issues a real `pool.query(...)`
// as an import-time side effect, and services/personalizationService.js
// constructs a real (NaviGator-backed) OpenAI client at import time — per
// this repo's existing convention (see wsScopeCheckRegression.test.js's and
// childPersonalizationService.test.js's comments), that makes importing
// either module unsafe/impractical in a plain unit test without a real DB
// or network. `mock.module` intercepts both at the module-resolution level
// so nothing here ever reaches a real database or OpenAI — everything is
// local and synthetic, per the task's "work locally / synthetic data only"
// constraint.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// config/navigatorClient.js (used by personalizationService.js) throws if
// NAVIGATOR_TOOLKIT_API_KEY is unset, before the mocked OpenAI constructor
// below ever runs. A placeholder is enough since the mock intercepts the
// 'openai' package itself — no real request is ever made.
process.env.NAVIGATOR_TOOLKIT_API_KEY ||= 'test-key-not-used';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceSource = fs.readFileSync(
    path.join(__dirname, '../services/personalizationService.js'),
    'utf8',
);

// --- 1. Source-level regression guard -------------------------------------

test('regression guard: getContextualPersonalizedTips filters to source=db', () => {
    const match = serviceSource.match(
        /async getContextualPersonalizedTips\([\s\S]*?\n {4}\}\n/,
    );
    assert.ok(match, 'could not locate getContextualPersonalizedTips in source');
    assert.match(
        match[0],
        /AND t\.source = 'db'/,
        'getContextualPersonalizedTips must filter the tip_embeddings/tips join to source=db ' +
            '(AI-generated tips can carry another family\'s child name)',
    );
});

test("regression guard: generatePersonalizedTipsForQuery's RAG context query filters to source=db", () => {
    const match = serviceSource.match(
        /async generatePersonalizedTipsForQuery\([\s\S]*?\n {4}\}\n/,
    );
    assert.ok(match, 'could not locate generatePersonalizedTipsForQuery in source');
    assert.match(
        match[0],
        /FROM tip_embeddings te[\s\S]*?AND t\.source = 'db'/,
        'the RAG context query must filter to source=db before its content is spliced into ' +
            "another user's generation prompt",
    );
});

test('regression guard: getPersonalizedTips filters to source=db', () => {
    const match = serviceSource.match(/async getPersonalizedTips\([\s\S]*?\n {4}\}\n/);
    assert.ok(match, 'could not locate getPersonalizedTips in source');
    assert.match(
        match[0],
        /AND t\.source = 'db'/,
        'getPersonalizedTips (the /recommendations feed) must filter to source=db',
    );
});

// --- 2. Behavioral proof with synthetic cross-user data --------------------

const QUERY_EMBEDDING = [1, 0, 0];
const SYNTHETIC_CHILD_NAME = 'ZylaTestChild99'; // obviously-fake marker, never a real name

// Minimal in-memory fake standing in for the mysql2 pool — same technique as
// tests/childPersonalizationService.test.js's createFakePool. Only
// implements the exact query shapes these two functions issue.
//
// `config/db.js` calls `mysql.createPool(...)` exactly once per process (an
// import-time side effect — see this repo's existing regression-test
// comments on the same issue), so the fake pool below is a single
// module-scoped object with mutable `state`, not one re-created per test:
// however personalizationService.js is (re-)imported, the ONE already-
// mocked `mysql2/promise` createPool() call it transitively makes is always
// this same fake pool.
const aiTip = {
    tip_id: 101,
    title: `Reading time with ${SYNTHETIC_CHILD_NAME}`,
    description: `A personalized tip generated for ${SYNTHETIC_CHILD_NAME}`,
    type: 'Language Development',
    source: 'ai',
    embedding: JSON.stringify(QUERY_EMBEDDING),
};
const dbTip = {
    tip_id: 202,
    title: 'Reading time together',
    description: 'A generic, never-personalized seed tip',
    type: 'Language Development',
    source: 'db',
    embedding: JSON.stringify(QUERY_EMBEDDING),
};
const syntheticTipRows = [aiTip, dbTip];

const fakePoolState = { hasUserPreferenceProfile: false };

const fakePool = {
    query: async (sql, _params = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();

        // config/db.js's own import-time connectivity probe — must be
        // handled or that probe's unhandled `.then()` (no `.catch()`)
        // becomes an unhandled promise rejection on import.
        if (s.startsWith('SELECT 1 + 1 AS solution')) {
            return [[{ solution: 2 }]];
        }
        if (s.startsWith('SELECT preference_embedding FROM user_preference_profiles')) {
            return [
                fakePoolState.hasUserPreferenceProfile
                    ? [{ preference_embedding: JSON.stringify(QUERY_EMBEDDING) }]
                    : [],
            ];
        }
        if (s.startsWith('SELECT te.embedding FROM user_tip_interactions uti')) {
            return [[]]; // no dislikes
        }
        if (s.startsWith('SELECT DISTINCT tip_id FROM user_tip_interactions')) {
            return [[]]; // no prior interactions to exclude
        }
        if (s.startsWith('SELECT id FROM children WHERE id')) {
            return [[]];
        }
        if (
            s.startsWith(
                'SELECT te.tip_id, te.embedding, t.title, t.description, t.type FROM tip_embeddings te JOIN tips t ON te.tip_id = t.id WHERE',
            )
        ) {
            // Simulate a real MySQL WHERE clause: only apply the source
            // filter if the CURRENT source text actually contains it — this
            // is what makes the test fail if the filter is ever removed,
            // instead of hardcoding the expected behavior.
            const enforceDbOnly = /t\.source\s*=\s*'db'/.test(s);
            const filtered = enforceDbOnly
                ? syntheticTipRows.filter(r => r.source === 'db')
                : syntheticTipRows;
            return [filtered];
        }

        throw new Error(`Unhandled query in fake tips pool: ${s}`);
    },
};

// Mocked once at module scope (the global tracker, not per-test `t.mock`) so
// it's in place before personalizationService.js's single real import below
// — and stays in place for both tests, since config/db.js's pool creation
// only ever happens on that first import.
test.mock.module('mysql2/promise', {
    namedExports: { createPool: () => fakePool },
    defaultExport: { createPool: () => fakePool },
});
test.mock.module('openai', {
    namedExports: {
        OpenAI: class FakeOpenAI {
            embeddings = {
                create: async () => ({ data: [{ embedding: QUERY_EMBEDDING }] }),
            };
            chat = {
                completions: {
                    create: async () => {
                        throw new Error('not used by this test');
                    },
                },
            };
        },
    },
});

const personalizationService = (await import('../services/personalizationService.js'))
    .default;

test('getContextualPersonalizedTips never returns another user\'s AI-personalized tip', async () => {
    fakePoolState.hasUserPreferenceProfile = false;

    const result = await personalizationService.getContextualPersonalizedTips(
        /* userId */ 999,
        'reading activities',
        10,
        [],
        null,
    );

    const titles = result.tips.map(t => t.title);
    assert.ok(
        !titles.some(t => t.includes(SYNTHETIC_CHILD_NAME)),
        `leaked another user's personalized tip into the recommendation set: ${JSON.stringify(titles)}`,
    );
    assert.ok(
        titles.some(t => t === 'Reading time together'),
        'the safe, generic db-sourced tip should still be returned (sanity check that ' +
            'filtering is not just returning nothing)',
    );
});

test('getPersonalizedTips never returns another user\'s AI-personalized tip', async () => {
    fakePoolState.hasUserPreferenceProfile = true;

    const result = await personalizationService.getPersonalizedTips(/* userId */ 999, 10);

    const titles = result.map(t => t.title);
    assert.ok(
        !titles.some(t => t.includes(SYNTHETIC_CHILD_NAME)),
        `leaked another user's personalized tip into /recommendations: ${JSON.stringify(titles)}`,
    );
    assert.ok(
        titles.some(t => t === 'Reading time together'),
        'the safe, generic db-sourced tip should still be returned (sanity check that ' +
            'filtering is not just returning nothing)',
    );
});
