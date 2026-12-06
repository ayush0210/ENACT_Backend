import express from 'express';
import pool from '../config/db.js';
import { authenticateJWT } from './middleware.js';
import { createNavigatorOpenAIClient } from '../config/navigatorClient.js';

const router = express.Router();
const openai = createNavigatorOpenAIClient();

// Ensure tip_likes table exists
pool.query(`
  CREATE TABLE IF NOT EXISTS tip_likes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    tip_id INT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY unique_user_tip (user_id, tip_id)
  )
`).catch(err => console.error('tip_likes table init error:', err));

router.post('/get-tips', async (req, res) => {
    try {
        const { type, AI } = req.body;
        // source = 'db' only — this route is unauthenticated and `type` is
        // client-supplied with no validation, so without this a caller could
        // pass type:"generated" directly and pull back source='ai' tips,
        // which are often personalized with another family's real child
        // name baked into the text. See routes/tips.js's /most-liked fix
        // above for the same root cause.
        const [rows] = await pool.query(
            "SELECT * FROM tips WHERE type = ? AND source = 'db'",
            [type],
        );

        if (!AI) {
            const tips = [];
            const randomIndices = [];
            while (randomIndices.length < 3 && randomIndices.length < rows.length) {
                const randomIndex = Math.floor(Math.random() * rows.length);
                if (!randomIndices.includes(randomIndex)) {
                    randomIndices.push(randomIndex);
                    tips.push(rows[randomIndex]);
                }
            }
            return res.status(200).json(tips);
        } else {
            const prompt = rows
                .map(row => `Tip: ${row.title}\nDescription: ${row.description}`)
                .join('\n\n');

            const completion = await openai.chat.completions.create({
                model: 'gpt-3.5-turbo',
                messages: [
                    {
                        role: 'system',
                        content: 'You are an assistant that generates helpful tips for parents based on existing data. Respond with 3 new tips in JSON format.',
                    },
                    {
                        role: 'user',
                        content: `Generate 3 new tips based on the following data:\n\n${prompt}\n\nRespond with 3 tips in this JSON format:\n[{"id": 1, "type": "Generated", "title": "Tip Title 1", "description": "Tip description 1"},{"id": 2, "type": "Generated", "title": "Tip Title 2", "description": "Tip description 2"},{"id": 3, "type": "Generated", "title": "Tip Title 3", "description": "Tip description 3"}]`,
                    },
                ],
                max_tokens: 500,
                n: 1,
            });

            const assistantMessage = completion.choices[0].message.content;
            let generatedTips;

            try {
                // Use a regular expression to extract JSON from the response
                const jsonMatch = assistantMessage.match(/\[[\s\S]*\]/);
                if (jsonMatch) {
                    generatedTips = JSON.parse(jsonMatch[0]);
                } else {
                    throw new Error('No JSON array found in the response');
                }

                // Ensure we have exactly 3 tips
                if (!Array.isArray(generatedTips) || generatedTips.length !== 3) {
                    throw new Error('Response does not contain exactly 3 tips');
                }

                // Update the IDs to continue from the existing tips
                generatedTips = generatedTips.map((tip, index) => ({
                    ...tip,
                    id: rows.length + index + 1
                }));

            } catch (error) {
                console.error('Error parsing JSON:', error);
                console.error('Raw response:', assistantMessage);
                return res.status(500).json({ message: 'Error generating tips', error: error.message });
            }

            return res.status(200).json(generatedTips);
        }
    } catch (error) {
        console.error('Error in fetching tips', error);
        return res.status(500).json({ message: 'No tips found', error: error.message });
    }
});

// GET /tips/most-liked — top tips ranked by community likes
//
// source = 'db' ONLY — same reasoning as personalizationService.js's
// getWeeklyReflection: source='ai' tips are often personalized with a
// specific family's real child name baked into the title/body text, and
// this is an unauthenticated, public endpoint. Ranking by community likes
// could surface one family's named tip to anyone. source='db' seed tips are
// generic, never-personalized content, so they're the only safe pool here.
router.get('/most-liked', async (req, res) => {
    try {
        const limit = Math.min(parseInt(req.query.limit) || 10, 50);
        const [rows] = await pool.query(
            `SELECT t.*, COUNT(tl.id) AS likes_count
             FROM tips t
             LEFT JOIN tip_likes tl ON t.id = tl.tip_id
             WHERE t.source = 'db'
             GROUP BY t.id
             ORDER BY likes_count DESC, t.id ASC
             LIMIT ?`,
            [limit]
        );
        res.json(rows);
    } catch (error) {
        console.error('Error fetching most liked tips:', error);
        res.status(500).json({ message: 'Failed to fetch most liked tips' });
    }
});

// POST /tips/:id/like — record a user like (authenticated)
router.post('/:id/like', authenticateJWT, async (req, res) => {
    try {
        const tipId = parseInt(req.params.id);
        const userId = req.user.id;
        if (!tipId) return res.status(400).json({ message: 'Invalid tip id' });
        await pool.query(
            'INSERT IGNORE INTO tip_likes (user_id, tip_id) VALUES (?, ?)',
            [userId, tipId]
        );
        res.json({ success: true });
    } catch (error) {
        console.error('Error liking tip:', error);
        res.status(500).json({ message: 'Failed to like tip' });
    }
});

// DELETE /tips/:id/unlike — remove a user like (authenticated)
router.delete('/:id/unlike', authenticateJWT, async (req, res) => {
    try {
        const tipId = parseInt(req.params.id);
        const userId = req.user.id;
        if (!tipId) return res.status(400).json({ message: 'Invalid tip id' });
        await pool.query(
            'DELETE FROM tip_likes WHERE user_id = ? AND tip_id = ?',
            [userId, tipId]
        );
        res.json({ success: true });
    } catch (error) {
        console.error('Error unliking tip:', error);
        res.status(500).json({ message: 'Failed to unlike tip' });
    }
});

export default router;
