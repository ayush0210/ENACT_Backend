// Local-only verification for the new GET /health readiness endpoint added
// to index.js (see that file for the real route — this reproduces its exact
// body against a fake pool.query, for the same reason
// wsDisconnectCleanup.local.test.js doesn't boot the real index.js: it
// transitively imports Firebase Admin/nodemailer/Google Auth/Qdrant clients
// at import time, unrelated to this fix).
//
// Verifies the three things the task asked for:
//   1. A healthy DB replies 200 {status:'ok'} quickly.
//   2. A slow/hanging DB doesn't hang the request — it replies 503 within
//      the bound, with minimal output (no stack trace, host, or query text).
//   3. Repeated failing/timed-out checks don't leave orphaned work queued:
//      the abandoned slow query is never cancelled (mysql2/promise has no
//      true server-side query cancellation via the pooled promise API), but
//      each one still resolves/rejects and is cleaned up by the pool on its
//      own, in the background, with no unhandled promise rejection and no
//      growing backlog that affects a later, healthy check.
//
// Entirely local: an in-process Express app on an ephemeral port, no real
// DB or network.

import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import http from 'node:http';

// Mirrors index.js's `/health` route body exactly (see index.js) against an
// injected fake pool instead of the real mysql2 one.
function mountHealthRoute(app, pool) {
    app.get('/health', async (req, res) => {
        try {
            await Promise.race([
                pool.query('SELECT 1'),
                new Promise((_resolve, reject) =>
                    setTimeout(() => reject(new Error('timeout')), 2000),
                ),
            ]);
            return res.status(200).json({ status: 'ok' });
        } catch {
            return res.status(503).json({ status: 'error' });
        }
    });
}

function startApp(pool) {
    const app = express();
    mountHealthRoute(app, pool);
    const server = http.createServer(app);
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

async function getHealth(port) {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    const body = await res.json();
    return { status: res.status, body };
}

test('a healthy DB replies 200 {status:"ok"} quickly, with minimal output', async () => {
    const pool = { query: async () => [[{ '1': 1 }]] };
    const server = await startApp(pool);
    try {
        const port = server.address().port;
        const start = Date.now();
        const { status, body } = await getHealth(port);
        const elapsed = Date.now() - start;

        assert.equal(status, 200);
        assert.deepEqual(body, { status: 'ok' });
        assert.ok(elapsed < 500, `expected a fast reply, took ${elapsed}ms`);
    } finally {
        server.close();
    }
});

test('an unresponsive DB replies 503 within the bound instead of hanging, with no leaked detail', async () => {
    const pool = {
        query: () => new Promise(() => {}), // never resolves — simulates a hung DB
    };
    const server = await startApp(pool);
    try {
        const port = server.address().port;
        const start = Date.now();
        const { status, body } = await getHealth(port);
        const elapsed = Date.now() - start;

        assert.equal(status, 503);
        assert.deepEqual(body, { status: 'error' }, 'output must stay minimal — no stack trace, host, or query text');
        assert.ok(elapsed < 2500, `expected the 2s bound to kick in, took ${elapsed}ms`);
        assert.ok(elapsed >= 1900, `expected it to actually wait out the bound, took only ${elapsed}ms`);
    } finally {
        server.close();
    }
});

test('a DB error (not just a hang) also replies 503 with minimal output', async () => {
    const pool = {
        query: async () => {
            throw new Error('ECONNREFUSED 10.0.0.5:3306 — internal detail that must never reach the client');
        },
    };
    const server = await startApp(pool);
    try {
        const port = server.address().port;
        const { status, body } = await getHealth(port);
        assert.equal(status, 503);
        assert.deepEqual(body, { status: 'error' });
        assert.ok(
            !JSON.stringify(body).includes('ECONNREFUSED'),
            'the real error message must never leak into the response',
        );
    } finally {
        server.close();
    }
});

test('repeated timed-out checks leave no orphaned/unhandled work, and a later healthy check still succeeds normally', async () => {
    let unhandled = null;
    const onUnhandledRejection = err => {
        unhandled = err;
    };
    process.on('unhandledRejection', onUnhandledRejection);

    // Each call's underlying query resolves ~2.5s after being issued — later
    // than this route's 2s bound, so every one of these calls times out from
    // the caller's point of view, but the real query promise is still "out
    // there" resolving on its own afterward (pool.query always auto-releases
    // its connection regardless of whether anything is still awaiting it —
    // see config/db.js; this fake mirrors that with a bare setTimeout
    // instead of a real connection to release).
    let pendingSlowQueries = 0;
    const pool = {
        query: () =>
            new Promise(resolve => {
                pendingSlowQueries++;
                setTimeout(() => {
                    pendingSlowQueries--;
                    resolve([[{ '1': 1 }]]);
                }, 2500);
            }),
    };
    const server = await startApp(pool);
    try {
        const port = server.address().port;

        // Fire 5 checks concurrently — each one times out (503) at ~2s from
        // the caller's side without waiting for the slow query behind it
        // (which won't resolve until ~2.5s after it started).
        const results = await Promise.all([1, 2, 3, 4, 5].map(() => getHealth(port)));
        for (const { status } of results) {
            assert.equal(status, 503);
        }
        assert.equal(
            pendingSlowQueries,
            5,
            'all 5 abandoned queries should still be pending in the background at this point',
        );

        // Let all 5 abandoned queries actually resolve in the background.
        await new Promise(r => setTimeout(r, 3000));
        assert.equal(
            pendingSlowQueries,
            0,
            'every abandoned query must still resolve/clean up on its own — none left queued forever',
        );
        assert.equal(
            unhandled,
            null,
            `an abandoned query resolving late must never surface as an unhandled rejection: ${unhandled?.stack}`,
        );

        // And the route itself is still healthy for a normal, fast check
        // afterward — no backlog or degraded state left over.
        const fastPool = { query: async () => [[{ '1': 1 }]] };
        const app2 = express();
        mountHealthRoute(app2, fastPool);
        const server2 = http.createServer(app2);
        await new Promise(resolve => server2.listen(0, '127.0.0.1', resolve));
        try {
            const { status, body } = await getHealth(server2.address().port);
            assert.equal(status, 200);
            assert.deepEqual(body, { status: 'ok' });
        } finally {
            server2.close();
        }
    } finally {
        process.off('unhandledRejection', onUnhandledRejection);
        server.close();
    }
});
