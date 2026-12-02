import express from 'express';
import admin from 'firebase-admin';
import pool from '../config/db.js';
import { authenticateJWT } from './middleware.js';
import { createRequire } from 'module';
import {
    isValidLocationCategory,
    findForbiddenLocationFields,
} from '../utils/locationPrivacy.js';

const require = createRequire(import.meta.url);
const serviceAccount = require('../key.json');
const router = express.Router();

// Initializes the shared Firebase Admin app used for FCM push (consumed here
// and by routes/adminRoutes.js's activity-approval notification).
admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
});

// POST /endpoint/addLocation
//
// Privacy boundary (IRB): coordinates, exact address, and display name never
// reach this endpoint. The device is the sole holder of that data (see
// src/services/LocationRepository.ts); this endpoint only mints the opaque
// server-side id + category a saved location needs for geofence-enter
// cooldown/idempotency bookkeeping (notifications.loc_id). The 100m duplicate
// check that used to run here now runs on-device, against the device's own
// local coordinate store, before this endpoint is ever called.
//
// Request body: { type: <category string> } — nothing else. Any of the
// forbidden fields (coordinates, address, name, description, place id) is
// rejected outright; we report which field names were rejected, never their
// values, so a caller's mistake is never itself logged or echoed back.
router.post('/addLocation', authenticateJWT, async (req, res) => {
    try {
        const user_id = req.user.id;
        const forbidden = findForbiddenLocationFields(req.body);
        if (forbidden.length) {
            return res.status(400).json({
                error: 'Coordinates and identifying location details are not accepted by this endpoint',
                forbiddenFields: forbidden,
            });
        }

        const { type } = req.body;
        if (!isValidLocationCategory(type)) {
            return res.status(400).json({ error: 'A valid location category is required' });
        }

        const [result] = await pool.query(
            'INSERT INTO locations (user_id, type) VALUES (?, ?)',
            [user_id, type],
        );
        if (result.affectedRows === 1) {
            return res.status(201).json({ id: result.insertId, type });
        }
        return res.status(500).json({ error: 'Failed to add location' });
    } catch (error) {
        console.error('Error adding location:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});
router.delete('/deleteLocation', authenticateJWT, async (req, res) => {
    try {
        // Get user_id from req.user
        const user_id = req.user.id;

        // Extract location ID from the request body and ensure it's a number
        let { id } = req.body;
        id = parseInt(id, 10); // Convert to number

        console.log('Delete request received:', { user_id, id });

        // Validate the input data
        if (!id || isNaN(id)) {
            return res.status(400).json({ error: 'Valid location ID is required' });
        }

        try {
            // Delete the location from the database using ID
            const [result] = await pool.query(
                'DELETE FROM locations WHERE user_id = ? AND id = ?',
                [user_id, id]
            );

            // Check if the deletion was successful
            if (result.affectedRows > 0) {
                return res.status(200).json({ message: 'Location deleted successfully' });
            } else {
                return res.status(404).json({ error: 'Location not found or you do not have permission to delete it' });
            }
        } catch (dbError) {
            console.error('Database error during location deletion:', dbError);
            return res.status(500).json({ 
                error: 'Database Error', 
                details: dbError.message,
                code: dbError.code
            });
        }
    } catch (error) {
        console.error('Error in deleteLocation endpoint:', error);
        res.status(500).json({ error: 'Internal Server Error', details: error.message });
    }
});

// PUT /endpoint/updateLocation
//
// Privacy boundary: only `type` (category) is editable here now. Display name,
// description, and coordinates are edited on-device only (see
// src/services/LocationRepository.ts) and never sent to this endpoint — the
// forbidden-field check below rejects them outright, without echoing values.
router.put('/updateLocation', authenticateJWT, async (req, res) => {
    try {
        const user_id = req.user.id;
        const forbidden = findForbiddenLocationFields(req.body);
        if (forbidden.length) {
            return res.status(400).json({
                error: 'Coordinates and identifying location details are not accepted by this endpoint',
                forbiddenFields: forbidden,
            });
        }

        let { id, type } = req.body;
        id = parseInt(id, 10);

        if (!id || isNaN(id)) {
            return res.status(400).json({ error: 'Valid location ID is required' });
        }
        if (!isValidLocationCategory(type)) {
            return res.status(400).json({ error: 'A valid location category is required' });
        }

        // Ownership is enforced in the WHERE clause itself: a mismatched user_id
        // simply matches zero rows, so one user can never update another's location.
        const [result] = await pool.query(
            'UPDATE locations SET type = ? WHERE id = ? AND user_id = ?',
            [type, id, user_id],
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'Location not found or you do not have permission to update it' });
        }

        return res.status(200).json({
            message: 'Location updated successfully',
            location: { id, type },
        });
    } catch (error) {
        console.error('Error updating location:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// GET /endpoint/locations/legacy-export
//
// One-time, owner-scoped migration exception: downloads coordinates/name/desc for
// this user's rows created BEFORE the privacy migration (lat/long still non-NULL)
// and not yet acknowledged by the device. This is the only path by which the
// backend ever sends a coordinate to a client — it exists solely to let an
// upgrading device recover data it (or its previous owner's old app build)
// uploaded before this migration; it is not a new collection path and accepts no
// coordinate uploads. Restartable/idempotent: repeated calls before the device
// acks return the same rows, because rows are only excluded once
// `legacy_exported_at` is set (see POST .../legacy-export/ack below).
//
// Response bodies and errors here must never be logged with their location
// fields — only counts/ids are safe to log.
router.get('/locations/legacy-export', authenticateJWT, async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT id, type, name, \`desc\`, lat, \`long\`
             FROM locations
             WHERE user_id = ? AND lat IS NOT NULL AND \`long\` IS NOT NULL
               AND legacy_exported_at IS NULL`,
            [req.user.id],
        );
        console.log(`[legacy-export] user=${req.user.id} rows=${rows.length}`);
        const locations = rows.map(row => ({
            id: row.id,
            type: row.type,
            name: row.name,
            description: row.desc ?? null,
            latitude: parseFloat(row.lat),
            longitude: parseFloat(row.long),
        }));
        return res.status(200).json({ locations });
    } catch (error) {
        console.error('Error in legacy-export:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /endpoint/locations/legacy-export/ack
// Body: { ids: number[] } — marks these owner-scoped rows as migrated so the next
// legacy-export call stops returning them. Never accepts or logs coordinate values.
router.post('/locations/legacy-export/ack', authenticateJWT, async (req, res) => {
    try {
        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.some(id => !Number.isInteger(id))) {
            return res.status(400).json({ error: 'ids must be an array of integers' });
        }
        if (ids.length === 0) {
            return res.status(200).json({ acknowledged: 0 });
        }

        const [result] = await pool.query(
            `UPDATE locations SET legacy_exported_at = NOW()
             WHERE user_id = ? AND id IN (?) AND legacy_exported_at IS NULL`,
            [req.user.id, ids],
        );
        console.log(`[legacy-export/ack] user=${req.user.id} acknowledged=${result.affectedRows}`);
        return res.status(200).json({ acknowledged: result.affectedRows });
    } catch (error) {
        console.error('Error in legacy-export/ack:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

router.post('/tips', authenticateJWT, async (req, res) => {
    // get tips from db
    // first get userid from req.user
    // get type from req.body
    // then get tips from db
    // return tips
    // const user_id = req.user.id;
    try {
        const { type } = req.body;
        // const db = await pool.getConnection();
        // source = 'db' only — `type` is client-supplied with no validation;
        // without this, a caller could pass type:"generated" and pull back
        // source='ai' tips, which are often personalized with another
        // family's real child name baked into the text.
        const [rows] = await pool.query(
            "SELECT * FROM tips WHERE type = ? AND source = 'db'",
            [type],
        );
        // db.release();
        // select 3 random tips
        const tips = [];
        const randomIndices = [];
        while (randomIndices.length < 3) {
            const randomIndex = Math.floor(Math.random() * rows.length);
            if (!randomIndices.includes(randomIndex)) {
                randomIndices.push(randomIndex);
                tips.push(rows[randomIndex]);
            }
        }
        return res.status(200).json(tips);
    } catch (e) {
        console.log('error in fetcing tips', e);
        return res.status(500).json({ message: 'No tips found' });
    }
});

// POST /endpoint/locations — legacy full-list read, kept only for app builds
// predating the privacy migration. It still returns whatever coordinates/name a
// row happens to have (NULL for anything created after the migration, real
// values for not-yet-migrated legacy rows). The current app no longer uses this
// to render the saved-locations list — it reads its own local repository and
// uses GET /locations/legacy-export for one-time migration. Scheduled for
// removal once legacy app builds are retired — see the rollout runbook.
router.post('/locations', authenticateJWT, async (req, res) => {
    // get location from db
    // first get userid from req.user
    // then get location from db
    // return location
    const user_id = req.user.id;
    // const db = await pool.getConnection();
    const [rows] = await pool.query(
        'SELECT * FROM locations WHERE user_id = ?',
        [user_id],
    );
    // db.release();
    const locations = rows.map(row => ({
        latitude: parseFloat(row.lat),
        longitude: parseFloat(row.long),
        latitudeDelta: 0.015, // Assuming a default value
        longitudeDelta: 0.0121, // Assuming a default value
    }));

    const colors = ['red', 'green', 'blue'];

    const getRandomColor = () => {
        const randomIndex = Math.floor(Math.random() * colors.length);
        return colors[randomIndex];
    };

const details = rows.map(row => ({
        id: row.id,
        title: row.name,
        type: row.type,
        description: row.desc ?? null,
        pinColor: getRandomColor(),
    }));
    // Send the transformed data as a JSON response
    return res.status(200).json({ locations, details });
    // return res.json(rows);
});

export default router;
