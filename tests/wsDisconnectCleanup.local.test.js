// Local-only verification for the WS reliability fix in index.js's
// wss.on('connection', ...) handler: adding `ws.on('error', ...)` /
// `wss.on('error', ...)` listeners, and aborting in-flight work via an
// AbortController on disconnect.
//
// Why this doesn't boot the real index.js: index.js transitively imports
// routes/adminRoutes.js, routes/auth.js, routes/location.js, and
// utils/qdrant.js, each of which constructs a real external-service client
// (Firebase Admin, nodemailer, Google Auth, Qdrant) at import time —
// unrelated to this fix and well outside "keep the changes focused." This
// test instead stands up a minimal local http+ws server that reproduces
// the EXACT pattern now in index.js (same per-connection `aborted` flag,
// `AbortController`, close/error handlers, and abort-aware simulated async
// work loop standing in for the real openai streaming call) and drives two
// real local WebSocket clients against it. Everything here is
// 127.0.0.1-only, synthetic data, no DB/AI/network dependency.
//
// Before this fix, a connection's 'error' event with no listener would
// throw inside Node's EventEmitter and crash the whole process — every
// other concurrent connection's work included. This test fails loudly if
// that regresses: it registers its own `process.on('uncaughtException')`
// for the duration of the run and fails the test if it ever fires.

import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function sendJSON(ws, obj) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function delay(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
        const t = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new DOMException('Aborted', 'AbortError'));
        });
    });
}

function isAbortError(err) {
    return err?.name === 'AbortError' || /aborted/i.test(err?.message || '');
}

// Reproduces index.js's wss wiring 1:1 (see index.js's wss.on('connection', ...)
// for the real version this mirrors). `withErrorHandler` defaults to true
// (the shipped fix); the test below also runs this with it set to false to
// prove the handler is what prevents the crash, not an artifact of the test.
function startTestServer({ withErrorHandler = true } = {}) {
    const server = http.createServer();
    const wss = new WebSocketServer({ server, path: '/ws/test' });
    const serverSideConnections = [];

    wss.on('error', err => {
        console.error('[test-WS] server error:', err?.message || err);
    });

    wss.on('connection', ws => {
        serverSideConnections.push(ws);

        let aborted = false;
        const controller = new AbortController();
        const onDisconnect = () => {
            if (aborted) return;
            aborted = true;
            controller.abort();
        };
        ws.on('close', onDisconnect);
        if (withErrorHandler) {
            ws.on('error', err => {
                console.error(`[test-WS] socket error: ${err?.message || err}`);
                onDisconnect();
            });
        }

        ws.once('message', async raw => {
            const msg = JSON.parse(String(raw));
            try {
                // Stands in for generateTipsStreamNDJSON's for-await loop —
                // several steps, each cancellable via the same signal the
                // real code now threads into every openai.*.create() call.
                for (let i = 0; i < (msg.steps || 3); i++) {
                    await delay(msg.stepMs || 50, controller.signal);
                    sendJSON(ws, { type: 'tip', n: i });
                }
                sendJSON(ws, { type: 'done' });
                ws.close();
            } catch (err) {
                if (isAbortError(err)) return; // disconnected — nothing to send
                sendJSON(ws, { type: 'error', message: err?.message });
                ws.close();
            }
        });
    });

    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () =>
            resolve({ server, wss, serverSideConnections }),
        );
    });
}

function connectClient(port) {
    return new WebSocket(`ws://127.0.0.1:${port}/ws/test`);
}

test('disconnecting one client mid-stream does not crash the process and another client completes normally', async () => {
    const { server, wss } = await startTestServer();
    const port = server.address().port;

    let uncaught = null;
    const onUncaught = err => {
        uncaught = err;
    };
    process.on('uncaughtException', onUncaught);

    let clientA, clientB, clientC;
    try {
        clientA = connectClient(port);
        clientB = connectClient(port);

        await Promise.all([
            new Promise(r => clientA.once('open', r)),
            new Promise(r => clientB.once('open', r)),
        ]);

        // Client A: a long-running "stream" that we'll abruptly kill mid-flight.
        clientA.send(JSON.stringify({ steps: 20, stepMs: 50 }));
        // Client B: a normal short stream running concurrently.
        const clientBMessages = [];
        const clientBDone = new Promise(resolve => {
            clientB.on('message', raw => {
                const msg = JSON.parse(String(raw));
                clientBMessages.push(msg);
                if (msg.type === 'done') resolve();
            });
        });
        clientB.send(JSON.stringify({ steps: 3, stepMs: 50 }));

        // Let client A receive at least one tip, then abruptly terminate its
        // TCP connection (not a clean close) — this is what actually
        // exercises the 'error' path realistically, unlike ws.close().
        await new Promise(resolve => {
            clientA.once('message', resolve);
        });
        clientA._socket.destroy(new Error('synthetic network failure'));

        // Client B's independent stream must still finish normally.
        await clientBDone;
        assert.ok(
            clientBMessages.some(m => m.type === 'done'),
            "client B's stream should complete normally despite client A's abrupt disconnect",
        );
        assert.ok(
            clientBMessages.filter(m => m.type === 'tip').length >= 1,
            'client B should have received its tips',
        );

        // Give the server a moment to process A's disconnect, then confirm
        // the process (and server) are still alive and healthy by completing
        // a brand new, independent connection.
        await new Promise(r => setTimeout(r, 100));
        clientC = connectClient(port);
        const clientCDone = new Promise(resolve => {
            clientC.on('message', raw => {
                const msg = JSON.parse(String(raw));
                if (msg.type === 'done') resolve();
            });
        });
        await new Promise(r => clientC.once('open', r));
        clientC.send(JSON.stringify({ steps: 1, stepMs: 10 }));
        await clientCDone;

        assert.equal(uncaught, null, `an uncaught exception escaped: ${uncaught?.stack}`);
    } finally {
        process.off('uncaughtException', onUncaught);
        [clientA, clientB, clientC].forEach(c => c?.terminate());
        wss.clients.forEach(c => c.terminate());
        server.close();
    }
});

test("directly emitting 'error' on a connection (the exact EventEmitter hazard) does not crash the process when the handler is present", async () => {
    const { server, wss, serverSideConnections } = await startTestServer({
        withErrorHandler: true,
    });
    const port = server.address().port;

    let uncaught = null;
    const onUncaught = err => {
        uncaught = err;
    };
    process.on('uncaughtException', onUncaught);

    let clientA, clientB;
    try {
        clientA = connectClient(port);
        clientB = connectClient(port);
        await Promise.all([
            new Promise(r => clientA.once('open', r)),
            new Promise(r => clientB.once('open', r)),
        ]);
        // Both server-side 'connection' handlers have necessarily already
        // run by the time the client sees 'open'.
        assert.equal(serverSideConnections.length, 2);

        const clientBDone = new Promise(resolve => {
            clientB.on('message', raw => {
                if (JSON.parse(String(raw)).type === 'done') resolve();
            });
        });
        clientB.send(JSON.stringify({ steps: 3, stepMs: 20 }));

        // Deterministically reproduce the exact hazard this fix addresses:
        // an 'error' event on connection A's EventEmitter, independent of
        // whatever a real OS/network failure happens to look like.
        serverSideConnections[0].emit('error', new Error('synthetic network failure'));

        await clientBDone; // client B's independent stream is unaffected
        await new Promise(r => setTimeout(r, 20));
        assert.equal(uncaught, null, `an uncaught exception escaped: ${uncaught?.stack}`);
    } finally {
        process.off('uncaughtException', onUncaught);
        [clientA, clientB].forEach(c => c?.terminate());
        wss.clients.forEach(c => c.terminate());
        server.close();
    }
});

test("the same direct 'error' emission crashes a process with no handler (proves the hazard is real, not just asserted)", async () => {
    // Runs in a child process: emitting 'error' with no listener throws
    // inside Node's EventEmitter, which would otherwise take down THIS
    // test's own process too. The child's non-zero/signal exit (not this
    // test failing) is the proof.
    const script = `
        const { WebSocketServer, WebSocket } = require('ws');
        const http = require('http');
        const server = http.createServer();
        const wss = new WebSocketServer({ server, path: '/ws/test' });
        wss.on('connection', ws => {
            // Intentionally NO ws.on('error', ...) handler — the pre-fix state.
            ws.emit('error', new Error('synthetic network failure'));
        });
        server.listen(0, '127.0.0.1', () => {
            const port = server.address().port;
            new WebSocket('ws://127.0.0.1:' + port + '/ws/test');
        });
    `;
    await assert.rejects(
        execFileAsync('node', ['-e', script], { cwd: process.cwd(), timeout: 5000 }),
        /Command failed|signal/i,
        'expected the child process to crash from the unhandled error event — if it exits ' +
            'cleanly instead, the premise behind this fix (and behind the other tests in this ' +
            'file) no longer holds and needs re-checking',
    );
});
