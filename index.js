import express from 'express';
import audioRoutes from './routes/audio.js';
import path from 'path';
import { fileURLToPath } from 'url';
import body from 'body-parser';
import cors from 'cors';
import { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import url from 'url';
import http from 'http';
import location from './routes/location.js';
import geofenceRouter from './routes/geofence.js';
import 'dotenv/config';
import morgan from 'morgan';
import user from './routes/user.js';
import tips from './routes/tips.js';
import childrenRouter from './routes/children.js';
import childPersonalizationRouter from './routes/childPersonalization.js';
import sessionRoutes from './routes/sessions.js';
import dashboardRoutes from './routes/dashboard.js';
import adminRoutes from './routes/adminRoutes.js';
import activitiesRouter from './routes/activities.js';
import issueReportsRouter from './routes/issueReports.js';
import diagnosticsRouter from './routes/diagnostics.js';
import recordingsRouter from './routes/recordings.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import personalizationRoutes, {
    buildSurveyContext,
    categoryReply,
    looksLikeParentingPrompt,
    reframeAsParenting,
    safeJSONParse,
} from './routes/personalization.js';
import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';
dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
app.use(cors());
app.use(morgan('dev'));
app.use(cookieParser('session'));
app.use(body.json());
app.use(body.urlencoded({ extended: true }));
app.use('/endpoint', childrenRouter);
app.use('/api/children', childPersonalizationRouter);
app.use('/endpoint/session', sessionRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/activities', activitiesRouter);
app.use('/api/issue-reports', issueReportsRouter);
app.use('/api/diagnostics', diagnosticsRouter);
app.use('/api/recordings', recordingsRouter);
import authroutes from './routes/auth.js';
import { isStrictlyInScope } from './utils/strictDomains.js';
import pool from './config/db.js';
import personalizationService from './services/personalizationService.js';
app.use('/api/auth', authroutes);
app.use('/api/home', user);
app.use('/api/tips', tips);
app.use('/api/personalization', personalizationRoutes);
// Serve static audio files
app.use('/audio', express.static(path.join(__dirname, 'public', 'audio')));

// Audio generation routes
app.use('/api/tips/audio', audioRoutes);

import { getApprovedActivities } from './utils/activityCache.js';

// --- WS server wiring ---
const server = http.createServer(app); // 👈 wrap express
const wss = new WebSocketServer({
    server,
    path: '/ws/personalization', // 👈 WS path
});

// Without this, an 'error' event on the server itself with no listener
// throws inside Node's EventEmitter and crashes the whole process — taking
// down every other user's in-flight connection, not just the one at fault.
wss.on('error', err => {
    console.error('[WS] server error:', err?.message || err);
});

function sendJSON(ws, obj) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function isAbortError(err) {
    return err?.name === 'AbortError' || /aborted/i.test(err?.message || '');
}

wss.on('connection', async (ws, req) => {
    const openedAt = Date.now();
    console.log(`[WS] Client connected`);
    // ---- simple JWT check on handshake (?token=...) ----
    const { query } = url.parse(req.url, true);
    try {
        if (!query?.token) throw new Error('Missing token');
        req.user = jwt.verify(query.token, process.env.JWT_SECRET);
    } catch (e) {
        console.log(`[WS] Auth failed: ${e.message} — closing 1008`);
        sendJSON(ws, { type: 'error', message: 'Unauthorized' });
        return ws.close(1008, 'Unauthorized');
    }

    // Same EventEmitter hazard as wss.on('error') above, but per-connection:
    // a single flaky mobile client (a network blip, not malicious) emitting
    // 'error' with no listener crashes the entire process and drops every
    // other concurrent user. Cancel any in-flight AI work for this
    // connection via `controller` — see generateTipsStreamNDJSON,
    // buildGeneratedTipScoringContext, scoreSingleGeneratedTip, and
    // getContextualPersonalizedTips, all called below with `signal:
    // controller.signal` — so a disconnect doesn't leave an OpenAI request
    // running to completion for a client that's no longer listening.
    let aborted = false;
    const controller = new AbortController();
    const onDisconnect = (label, detail) => {
        if (aborted) return; // 'error' then 'close' both fire on a real socket failure
        aborted = true;
        controller.abort();
        console.log(`[WS] ${label} after ${Date.now() - openedAt} ms${detail ? ` | ${detail}` : ''}`);
    };
    ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf?.toString?.() || '';
        onDisconnect('Client disconnected', `code=${code} reason="${reason}"`);
    });
    ws.on('error', err => {
        console.error(`[WS] socket error: ${err?.message || err}`);
        onDisconnect('Client errored');
    });

    ws.once('message', async raw => {
        let msg;
        try {
            msg = JSON.parse(String(raw));
        } catch {
            sendJSON(ws, { type: 'error', message: 'Bad JSON' });
            return ws.close();
        }

        if (msg.type !== 'start') {
            sendJSON(ws, {
                type: 'error',
                message: 'First message must be type=start',
            });
            return ws.close();
        }

        try {
            const userId = req.user.id;

            const {
                prompt,
                contentPreferences = [],
                generateMode = 'hybrid',
                childId: rawChildId = null,
            } = msg;
            if (!prompt) {
                sendJSON(ws, { type: 'error', message: 'Prompt is required' });
                return ws.close();
            }

            // Never trust a client-supplied childId without verifying
            // ownership — same rule as every REST route in this codebase
            // (see routes/children.js). An unowned/unknown id is treated as
            // "no child context" rather than an error, since childId here is
            // purely an optional personalization hint, not a required field.
            let childId = null;
            const candidateChildId = Number(rawChildId);
            if (Number.isInteger(candidateChildId) && candidateChildId > 0) {
                const [ownedChild] = await pool.query(
                    'SELECT id FROM children WHERE id = ? AND user_id = ?',
                    [candidateChildId, userId],
                );
                if (ownedChild.length) childId = candidateChildId;
            }

            // --- your scope checks (same as REST) ---
            // NOTE: isStrictlyInScope is `async` (it calls an LLM classifier)
            // and must be awaited — see tests/wsScopeCheckRegression.test.js
            // for the regression this guards against.
            const effectivePrompt = prompt;
            const approvedActivities = await getApprovedActivities();
            const v = await isStrictlyInScope(prompt, approvedActivities);
            if (!v.isValid) {
                const { status, payload } = categoryReply(v.reason ?? v.type, prompt);
                sendJSON(ws, { type: 'out_of_scope', status, payload });
                return ws.close();
            }

            // --- survey context (same SQL as REST) ---
            const [surveyRows] = await pool.query(
                'SELECT content_preferences, challenge_areas, parenting_goals, current_challenge FROM user_survey_responses WHERE user_id = ?',
                [userId],
            );

            let enhancedContentPrefs = Array.isArray(contentPreferences)
                ? [...contentPreferences]
                : [];
            let surveyContext = '';
            let hasSurveyData = false;
            if (surveyRows.length) {
                const survey = surveyRows[0];
                const userPrefs =
                    safeJSONParse(survey.content_preferences) ?? [];
                // The in-app selected content preferences are the active filter.
                // Survey preferences only fill in when the app sends no active filter.
                if (!enhancedContentPrefs.length) {
                    enhancedContentPrefs = userPrefs;
                }
                hasSurveyData = true;
                surveyContext = buildSurveyContext(survey);
            }

            sendJSON(ws, {
                type: 'start',
                mode: generateMode,
                hasSurveyData,
                effectivePrompt,
            });

            // Load the child's personalization context ONCE per request and
            // pass it into both the prompt builder and the scoring context —
            // previously each fetched it independently, so a single request
            // with a resolved childId issued two redundant DB round-trips for
            // the identical profile. This is request-scoped (a local const,
            // not module/shared state) — nothing here can leak between
            // requests or connections.
            const childProfile = await personalizationService.getChildPersonalizationContext(childId);

            // --- stream AI tips first ---
            let emitted = 0;
            if (generateMode === 'generate' || generateMode === 'hybrid') {
                const scoringContextPromise =
                    personalizationService.buildGeneratedTipScoringContext(
                        userId,
                        effectivePrompt,
                        childId,
                        childProfile,
                        controller.signal,
                    );
                await personalizationService.generateTipsStreamNDJSON({
                    ws,
                    abortedRef: () => aborted,
                    userId,
                    query: surveyContext
                        ? `${effectivePrompt}\n\nUser Context: ${surveyContext}`
                        : effectivePrompt,
                    contentPreferences: enhancedContentPrefs,
                    childId,
                    childProfile,
                    signal: controller.signal,
                    onPhase: phase =>
                        sendJSON(ws, { type: 'phase', data: phase }),
                    onTip: async tip => {
                        if (emitted >= 3) return;
                        const scored =
                            await personalizationService.scoreSingleGeneratedTip(
                                {
                                    userId,
                                    query: effectivePrompt,
                                    tip,
                                    context: scoringContextPromise,
                                    strict: false,
                                    childId,
                                    signal: controller.signal,
                                },
                            );
                        emitted += 1;
                        sendJSON(ws, {
                            type: 'tip',
                            source: 'ai',
                            data: scored || tip,
                        });
                    },
                });
            }

            // --- Retry with reduced personalization if the personalized
            // generation came up short (e.g. tips were dropped by the
            // output-validation gate). One bounded retry, same prompt, no
            // child profile — before falling all the way back to the DB. ---
            if (
                emitted < 3 &&
                childId &&
                (generateMode === 'generate' || generateMode === 'hybrid')
            ) {
                const retryScoringContextPromise =
                    personalizationService.buildGeneratedTipScoringContext(
                        userId,
                        effectivePrompt,
                        null, // reduced personalization: no child profile
                        null,
                        controller.signal,
                    );
                await personalizationService.generateTipsStreamNDJSON({
                    ws,
                    abortedRef: () => aborted,
                    userId,
                    query: surveyContext
                        ? `${effectivePrompt}\n\nUser Context: ${surveyContext}`
                        : effectivePrompt,
                    contentPreferences: enhancedContentPrefs,
                    childId: null,
                    childProfile: null,
                    signal: controller.signal,
                    onPhase: phase =>
                        sendJSON(ws, { type: 'phase', data: phase }),
                    onTip: async tip => {
                        if (emitted >= 3) return;
                        const scored =
                            await personalizationService.scoreSingleGeneratedTip(
                                {
                                    userId,
                                    query: effectivePrompt,
                                    tip,
                                    context: retryScoringContextPromise,
                                    strict: false,
                                    childId: null,
                                    signal: controller.signal,
                                },
                            );
                        emitted += 1;
                        sendJSON(ws, {
                            type: 'tip',
                            source: 'ai',
                            data: scored || tip,
                        });
                    },
                });
            }

            // --- DB fallback/top-up if AI produced fewer than 3 tips ---
            if (
                emitted < 3 &&
                (generateMode === 'database' || generateMode === 'hybrid')
            ) {
                const dbResult =
                    await personalizationService.getContextualPersonalizedTips(
                        userId,
                        effectivePrompt,
                        3 - emitted,
                        enhancedContentPrefs,
                        childId,
                        controller.signal,
                    );
                if (dbResult?.tips?.length) {
                    sendJSON(ws, {
                        type: 'batch',
                        source: 'database',
                        items: dbResult.tips,
                    });
                }
            }

            sendJSON(ws, { type: 'done' });
            ws.close();
        } catch (err) {
            if (isAbortError(err)) {
                // Expected when the client disconnected mid-stream (or hit the
                // per-call AI timeout) — `aborted` is already true, the socket
                // is already closing/closed, and sendJSON/ws.close() below are
                // harmless no-ops. Log quietly instead of as an error.
                console.log('[WS] in-flight AI work cancelled (disconnect or timeout)');
            } else {
                console.error('WS error:', err);
            }
            sendJSON(ws, {
                type: 'error',
                message: err?.message || 'Internal error',
            });
            ws.close();
        }
    });
});

app.get('/', async (req, res) => {
    return res.send('Active');
});

// Lightweight, unauthenticated readiness check for external monitoring
// (PM2 only tracks process liveness, not this). Bounded so a slow/unreachable
// DB can't hang the request, and the query itself is never cancelled server-
// side — if it resolves after we've already replied 503, mysql2 still
// releases the pooled connection normally, so nothing is left queued.
// Output is intentionally minimal: no stack traces, host info, or query
// details that could expose infrastructure details publicly.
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
app.use('/endpoint', location);
app.use('/endpoint', geofenceRouter);
const port = process.env.PORT || 1337;
server.listen(port, err => {
    if (err) console.log(err);
    else console.log(err || 'Listening on port ' + port);
});
