// Manual-only test script for the new Brevo SMTP configuration
// (BREVO_SMTP_HOST / BREVO_SMTP_PORT / BREVO_SMTP_USER / BREVO_SMTP_KEY /
// EMAIL_FROM / EMAIL_REPLY_TO in .env). This exists to verify Brevo
// deliverability BEFORE the production password-reset route
// (routes/auth.js's requestPasswordReset) is switched over from Gmail.
//
// This script is NEVER invoked automatically — it is not wired into
// index.js, any route, or any npm script. It only runs when a human
// executes it directly and passes a recipient explicitly. It does not
// touch the database or the production Gmail transporter, and sends
// exactly one message.
//
// Usage (run manually, from the backend project root):
//   node scripts/sendBrevoTestEmail.js --to=<recipient-email>

import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import nodemailer from 'nodemailer';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env') });

const toArg = process.argv.find(arg => arg.startsWith('--to='));
const recipient = toArg?.split('=')[1];

if (!recipient) {
    console.error(
        'Usage: node scripts/sendBrevoTestEmail.js --to=<recipient-email>',
    );
    process.exit(1);
}

const REQUIRED_ENV_VARS = [
    'BREVO_SMTP_HOST',
    'BREVO_SMTP_PORT',
    'BREVO_SMTP_USER',
    'BREVO_SMTP_KEY',
    'EMAIL_FROM',
];
const missing = REQUIRED_ENV_VARS.filter(name => !process.env[name]);
if (missing.length > 0) {
    console.error(
        `Missing required environment variable(s) in .env: ${missing.join(', ')}`,
    );
    process.exit(1);
}

const transporter = nodemailer.createTransport({
    host: process.env.BREVO_SMTP_HOST,
    port: Number(process.env.BREVO_SMTP_PORT),
    secure: Number(process.env.BREVO_SMTP_PORT) === 465,
    auth: {
        user: process.env.BREVO_SMTP_USER,
        pass: process.env.BREVO_SMTP_KEY,
    },
});

const mail = {
    from: process.env.EMAIL_REPLY_TO
        ? { address: process.env.EMAIL_FROM, name: 'ENACT' }
        : `"ENACT" <${process.env.EMAIL_FROM}>`,
    replyTo: process.env.EMAIL_REPLY_TO || undefined,
    to: recipient,
    subject: 'ENACT Brevo SMTP Test',
    text: 'This is a test email sent through Brevo SMTP to verify the new configuration. No action is needed.',
    html: '<p>This is a test email sent through <strong>Brevo SMTP</strong> to verify the new configuration. No action is needed.</p>',
};

const run = async () => {
    console.log(`Sending Brevo test email to ${recipient}...`);
    const start = Date.now();
    try {
        const info = await transporter.sendMail(mail);
        const durationMs = Date.now() - start;
        console.log('Sent.', {
            messageId: info.messageId,
            accepted: Array.isArray(info.accepted) ? info.accepted.length : 0,
            rejected: Array.isArray(info.rejected) ? info.rejected.length : 0,
            durationMs,
        });
        console.log(
            '\nCheck the recipient inbox/spam/all-mail for subject "ENACT Brevo SMTP Test".',
        );
    } catch (error) {
        const durationMs = Date.now() - start;
        console.error('FAILED', {
            code: error.code,
            responseCode: error.responseCode,
            durationMs,
        });
        process.exit(1);
    }
};

run();
