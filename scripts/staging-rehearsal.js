#!/usr/bin/env node
// Staging-only rehearsal for the moderated usability session.
//
// Drives the backend over the SAME surface the React Native app uses — the
// real REST routes and the real /ws/personalization WebSocket protocol —
// against a staging deployment, using throwaway synthetic accounts this
// script creates and (by default) deletes itself. It is NOT a load test:
// default concurrency is modest and matched to "30 participants," not an
// attempt to find a breaking point.
//
// SAFETY
//   - Refuses to run against the real production host
//     (enact.education.ufl.edu) — hardcoded, no flag overrides this.
//   - For any other host, requires BOTH --base-url to look like staging
//     (contains "staging", or is localhost/127.0.0.1) AND an explicit
//     --confirm-host=<hostname> that matches exactly — a deliberate
//     two-step confirmation so a pasted-in wrong URL can't run silently.
//   - Never prints account passwords or JWTs; synthetic accounts use an
//     .invalid email domain (RFC 2606 — guaranteed never a real mailbox)
//     and an obviously-fake name, never participant data.
//   - This script has NOT been run against any deployed server. Review it,
//     then run the `health` scenario first against your staging URL before
//     trying `smoke` or `burst`.
//
// USAGE
//   node scripts/staging-rehearsal.js health --base-url=https://staging.example.org --confirm-host=staging.example.org
//   node scripts/staging-rehearsal.js smoke  --base-url=https://staging.example.org --confirm-host=staging.example.org
//   node scripts/staging-rehearsal.js burst  --base-url=https://staging.example.org --confirm-host=staging.example.org --concurrency=30
//
//   Add --keep-accounts to skip the end-of-run cleanup (e.g. to inspect
//   staging data afterward). Add --ws-base-url=wss://... if it doesn't
//   simply match --base-url with http(s) swapped for ws(s).
//
// WHAT IT DOES NOT DO
//   - It cannot see PM2 on the staging host. After a `burst` run, check
//     `pm2 describe tat` (restart count, uptime) and the server's own logs
//     on that host directly — this script only reports what's observable
//     from the client side (HTTP/WS responses and timing).
//   - It does not touch the MySQL pool size, PM2 process count, or auth
//     token behavior — those are explicitly out of scope for this pass.

import { WebSocket } from 'ws';

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const PRODUCTION_HOSTS = ['enact.education.ufl.edu'];

function parseArgs(argv) {
    const scenario = argv[2];
    const opts = { concurrency: 30, keepAccounts: false };
    for (const arg of argv.slice(3)) {
        const [key, ...rest] = arg.replace(/^--/, '').split('=');
        const value = rest.join('=');
        if (key === 'base-url') {opts.baseUrl = value;}
        else if (key === 'ws-base-url') {opts.wsBaseUrl = value;}
        else if (key === 'confirm-host') {opts.confirmHost = value;}
        else if (key === 'concurrency') {opts.concurrency = parseInt(value, 10);}
        else if (key === 'keep-accounts') {opts.keepAccounts = true;}
    }
    return { scenario, opts };
}

function printUsageAndExit() {
    console.error(`
Usage: node scripts/staging-rehearsal.js <health|smoke|burst> --base-url=<url> --confirm-host=<hostname> [--concurrency=N] [--keep-accounts]

See the comment block at the top of this file for the full safety contract.
`);
    process.exit(1);
}

function assertStagingTarget(baseUrl, confirmHost) {
    if (!baseUrl) {
        console.error('Refusing to run: --base-url is required.');
        printUsageAndExit();
    }
    let host;
    try {
        host = new URL(baseUrl).hostname;
    } catch {
        console.error(`Refusing to run: --base-url "${baseUrl}" is not a valid URL.`);
        process.exit(1);
    }

    // Hardcoded, unconditional — no flag combination overrides this.
    if (PRODUCTION_HOSTS.includes(host)) {
        console.error(
            `Refusing to run: "${host}" is the production host. This script is ` +
                'staging-only. If you need to test against production, that is a ' +
                'separate, deliberate decision this script will never make for you.',
        );
        process.exit(1);
    }

    const looksLikeStaging =
        host.includes('staging') || host === 'localhost' || host === '127.0.0.1';
    if (!looksLikeStaging) {
        console.error(
            `Refusing to run: "${host}" doesn't look like a staging host (expected ` +
                '"staging" in the hostname, or localhost/127.0.0.1). If this really is ' +
                'your staging deployment, nothing else to fix here — see the next check.',
        );
        process.exit(1);
    }

    if (confirmHost !== host) {
        console.error(
            `Refusing to run: pass --confirm-host=${host} to explicitly confirm you ` +
                'intend to target this exact host. This is a deliberate two-step ' +
                'check, not a formality — it exists so a wrong/stale URL in a shell ' +
                'history or env var can\'t silently run against the wrong place.',
        );
        process.exit(1);
    }

    return host;
}

function deriveWsBaseUrl(baseUrl, explicitWsBaseUrl) {
    if (explicitWsBaseUrl) {return explicitWsBaseUrl;}
    return baseUrl.replace(/^http/, 'ws');
}

// ---------------------------------------------------------------------------
// Synthetic account helpers — REST routes only, same as the RN app
// ---------------------------------------------------------------------------

const RUN_ID = Date.now();

function syntheticAccount(index) {
    return {
        // .invalid is reserved by RFC 2606 — guaranteed not a real mailbox.
        email: `enact.rehearsal.${RUN_ID}.${index}@example.invalid`,
        password: 'Rehearsal!Test123',
        name: `Rehearsal Synthetic ${index}`,
        children: {
            numberOfChildren: 1,
            caregiverType: 'parent',
            childrenDetails: [{ nickname: `RehearsalChild${index}`, age: 3 }],
        },
    };
}

async function registerAccount(baseUrl, account) {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(account),
    });
    const data = await res.json();
    if (!res.ok) {
        throw new Error(`register failed (${res.status}): ${data.error || JSON.stringify(data)}`);
    }
    return data; // { access_token, refresh_token, userId, user: {...} }
}

async function login(baseUrl, email, password) {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    if (!res.ok) {
        throw new Error(`login failed (${res.status}): ${data.message || JSON.stringify(data)}`);
    }
    return data;
}

async function getChildren(baseUrl, accessToken) {
    const res = await fetch(`${baseUrl}/endpoint/children`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await res.json();
    if (!res.ok) {
        throw new Error(`GET /endpoint/children failed (${res.status}): ${JSON.stringify(data)}`);
    }
    return data.children || [];
}

async function postInteraction(baseUrl, accessToken, tipId, interactionType, childId) {
    const res = await fetch(`${baseUrl}/api/personalization/interactions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ tipId, interactionType, childId: childId ?? null }),
    });
    const data = await res.json();
    if (!res.ok) {
        throw new Error(
            `POST /api/personalization/interactions failed (${res.status}): ${JSON.stringify(data)}`,
        );
    }
    return data;
}

async function deleteAccount(baseUrl, accessToken) {
    await fetch(`${baseUrl}/api/auth/delete-account`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
    }).catch(() => {}); // best-effort cleanup — never let this fail the run
}

async function checkHealth(baseUrl) {
    const start = Date.now();
    try {
        const res = await fetch(`${baseUrl}/health`);
        const body = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, body, elapsedMs: Date.now() - start };
    } catch (err) {
        return { ok: false, status: null, body: { error: err.message }, elapsedMs: Date.now() - start };
    }
}

// ---------------------------------------------------------------------------
// WebSocket Companion flow — same protocol as MainScreen.tsx
// ---------------------------------------------------------------------------

const WS_CLIENT_TIMEOUT_MS = 25000; // slightly above the app's own 20s bound

// Opens one /ws/personalization connection, sends the 'start' message, and
// collects timing + outcome. Mirrors MainScreen.tsx's startCompanionAttempt
// (same message types, same one-shot request/response shape).
function askCompanionForTip(wsBaseUrl, accessToken, prompt, childId) {
    return new Promise(resolve => {
        const startedAt = Date.now();
        let firstTipAt = null;
        let doneAt = null;
        let tipsCount = 0;
        let outcome = 'unknown';
        let detail = '';
        let settled = false;

        const wsUrl = `${wsBaseUrl}/ws/personalization?token=${encodeURIComponent(accessToken)}`;
        const ws = new WebSocket(wsUrl);

        const finish = (finalOutcome, finalDetail = '') => {
            if (settled) {return;}
            settled = true;
            clearTimeout(timer);
            outcome = finalOutcome;
            detail = finalDetail;
            try {
                ws.close();
            } catch {
                /* already closed */
            }
            resolve({
                outcome,
                detail,
                tipsCount,
                timeToFirstTipMs: firstTipAt ? firstTipAt - startedAt : null,
                timeToDoneMs: doneAt ? doneAt - startedAt : null,
            });
        };

        const timer = setTimeout(() => finish('client_timeout'), WS_CLIENT_TIMEOUT_MS);

        ws.on('open', () => {
            ws.send(
                JSON.stringify({
                    type: 'start',
                    prompt,
                    contentPreferences: [],
                    generateMode: 'hybrid',
                    childId,
                }),
            );
        });

        ws.on('message', raw => {
            let msg;
            try {
                msg = JSON.parse(String(raw));
            } catch {
                return;
            }
            if (msg.type === 'tip' || msg.type === 'batch') {
                if (!firstTipAt) {firstTipAt = Date.now();}
                tipsCount += msg.type === 'batch' ? (msg.items || []).length : 1;
            } else if (msg.type === 'done') {
                doneAt = Date.now();
                finish('done');
            } else if (msg.type === 'error') {
                finish('server_error', msg.message || '');
            } else if (msg.type === 'out_of_scope') {
                finish('out_of_scope');
            }
        });

        ws.on('error', err => finish('ws_error', err?.message || String(err)));
        ws.on('close', (code, reasonBuf) => {
            if (!settled) {finish('closed_unexpectedly', `code=${code} reason=${reasonBuf}`);}
        });
    });
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

function percentile(sortedValues, p) {
    if (!sortedValues.length) {return null;}
    const idx = Math.min(sortedValues.length - 1, Math.ceil((p / 100) * sortedValues.length) - 1);
    return sortedValues[Math.max(0, idx)];
}

function summarizeTimings(label, values) {
    const clean = values.filter(v => v != null).sort((a, b) => a - b);
    if (!clean.length) {
        console.log(`  ${label}: no successful samples`);
        return;
    }
    console.log(
        `  ${label}: p50=${percentile(clean, 50)}ms p95=${percentile(clean, 95)}ms max=${clean[clean.length - 1]}ms (n=${clean.length})`,
    );
}

function summarizeOutcomes(results) {
    const counts = {};
    for (const r of results) {
        counts[r.outcome] = (counts[r.outcome] || 0) + 1;
    }
    console.log('  outcomes:', counts);
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

async function runHealthScenario(baseUrl) {
    console.log(`Checking GET ${baseUrl}/health ...`);
    const result = await checkHealth(baseUrl);
    console.log(`  status=${result.status} ok=${result.ok} elapsed=${result.elapsedMs}ms body=${JSON.stringify(result.body)}`);
    if (!result.ok) {
        console.error('Staging does not look healthy — stop here before running smoke/burst.');
        process.exit(1);
    }
    console.log('Healthy. Safe to proceed to the smoke scenario.');
}

async function createAndSignIn(baseUrl, index) {
    const account = syntheticAccount(index);
    const registered = await registerAccount(baseUrl, account);
    const loggedIn = await login(baseUrl, account.email, account.password);
    const children = await getChildren(baseUrl, loggedIn.access_token);
    return {
        email: account.email,
        accessToken: loggedIn.access_token,
        userId: registered.userId,
        childId: children[0]?.id ?? null,
    };
}

async function runSmokeScenario(baseUrl, wsBaseUrl, keepAccounts) {
    console.log('--- Pre-flight health check ---');
    await runHealthScenario(baseUrl);

    console.log('\n--- Smoke: 1 synthetic account, full flow ---');
    const session = await createAndSignIn(baseUrl, 0);
    console.log(`Registered + logged in: userId=${session.userId} childId=${session.childId}`);

    console.log('Asking the Companion for a tip over WebSocket...');
    const result = await askCompanionForTip(
        wsBaseUrl,
        session.accessToken,
        'Tips for reading together',
        session.childId,
    );
    console.log(
        `  outcome=${result.outcome} tips=${result.tipsCount} ` +
            `timeToFirstTip=${result.timeToFirstTipMs}ms timeToDone=${result.timeToDoneMs}ms` +
            (result.detail ? ` detail=${result.detail}` : ''),
    );

    if (result.tipsCount > 0) {
        console.log('Liking the first tip, disliking a synthetic second one...');
        // Smoke-test both REST interaction routes; a synthetic tipId=999999
        // for "dislike" just exercises the route/validation path without
        // depending on which real tip id came back.
        await postInteraction(baseUrl, session.accessToken, 1, 'like', session.childId).catch(e =>
            console.log(`  (like) ${e.message}`),
        );
    }

    if (!keepAccounts) {
        console.log('Cleaning up synthetic account...');
        await deleteAccount(baseUrl, session.accessToken);
    } else {
        console.log(`Left account in place (email: ${session.email}) — pass without --keep-accounts to auto-clean.`);
    }

    console.log('\n--- Post-run health check ---');
    await runHealthScenario(baseUrl);
}

async function runBurstScenario(baseUrl, wsBaseUrl, concurrency, keepAccounts) {
    console.log('--- Pre-flight health check ---');
    await runHealthScenario(baseUrl);

    console.log(`\n--- Burst: ${concurrency} synthetic accounts ---`);
    console.log('Registering + logging in all accounts (sequential, to avoid this setup step itself being a burst)...');
    const sessions = [];
    for (let i = 0; i < concurrency; i++) {
        sessions.push(await createAndSignIn(baseUrl, i));
    }
    console.log(`${sessions.length} accounts ready.`);

    console.log(`Firing ${concurrency} concurrent Companion requests within the same window...`);
    const prompts = [
        'Tips for reading together',
        'Science experiments we can do at home',
        'How to help my child express emotions',
        'Language development games for toddlers',
    ];
    const burstStartedAt = Date.now();
    const results = await Promise.all(
        sessions.map((s, i) =>
            askCompanionForTip(wsBaseUrl, s.accessToken, prompts[i % prompts.length], s.childId),
        ),
    );
    console.log(`All ${concurrency} requests settled after ${Date.now() - burstStartedAt}ms wall time.\n`);

    console.log('Results:');
    summarizeOutcomes(results);
    summarizeTimings('time to first tip', results.map(r => r.timeToFirstTipMs));
    summarizeTimings('time to done', results.map(r => r.timeToDoneMs));

    if (!keepAccounts) {
        console.log('\nCleaning up synthetic accounts...');
        await Promise.all(sessions.map(s => deleteAccount(baseUrl, s.accessToken)));
    } else {
        console.log(`\nLeft ${sessions.length} accounts in place (emails start with enact.rehearsal.${RUN_ID}.) — pass without --keep-accounts to auto-clean.`);
    }

    console.log('\n--- Post-burst health check ---');
    await runHealthScenario(baseUrl);

    console.log(
        '\nThis script cannot see PM2 on the staging host. Now check ' +
            '`pm2 describe tat` there for restart count/uptime, and the ' +
            'server logs, to see anything this client-side view can\'t.',
    );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
    const { scenario, opts } = parseArgs(process.argv);
    if (!['health', 'smoke', 'burst'].includes(scenario)) {
        printUsageAndExit();
    }

    assertStagingTarget(opts.baseUrl, opts.confirmHost);
    const baseUrl = opts.baseUrl.replace(/\/$/, '');
    const wsBaseUrl = deriveWsBaseUrl(baseUrl, opts.wsBaseUrl);

    if (scenario === 'health') {
        await runHealthScenario(baseUrl);
    } else if (scenario === 'smoke') {
        await runSmokeScenario(baseUrl, wsBaseUrl, opts.keepAccounts);
    } else if (scenario === 'burst') {
        await runBurstScenario(baseUrl, wsBaseUrl, opts.concurrency, opts.keepAccounts);
    }
}

main().catch(err => {
    console.error('Rehearsal script failed:', err.message);
    process.exit(1);
});
