# talk-around-town-backend

Talk Around Town (TAT) Backend

## Project Overview

A Node.js/Express backend API powering the Talk Around Town mobile application, designed to enhance parent-child communication across various contexts.

## Architecture

- Express.js server with RESTful API endpoints
- MySQL database for data persistence
- Firebase Cloud Messaging for push notifications
- JWT authentication for secure API access
- Google Cloud authentication for Firebase services

## Key Features

### Authentication System
- User registration and login
- JWT-based authentication with access and refresh tokens
- Password reset via email
- Device token management for iOS and Android

### Children Management
- Create and update child profiles
- Track children's information (nickname, date of birth)

### Location Services
- Geofencing functionality to detect user location
- Location-based notification triggers
- Custom location management

### Tips System
- Context-specific communication tips
- Random tip selection based on location type
- Notification delivery of relevant tips

### Notification System
- Firebase Cloud Messaging integration
- Platform-specific notification formatting (iOS/Android)
- Token validation and management

## API Endpoints

### Authentication
- `POST /api/auth/register` - Register new user
- `POST /api/auth/login` - User login
- `POST /api/auth/verify` - Verify JWT token
- `POST /api/auth/refresh` - Refresh access token
- `POST /api/auth/logout` - User logout
- `POST /api/auth/request-reset` - Request password reset
- `POST /api/auth/reset-password` - Reset password

### Child Management
- `GET /api/children` - Get user's children
- `POST /api/children` - Add new child
- `POST /api/updateChildren` - Update children's information

### Location Management
- `POST /api/addLocation` - Add new location
- `POST /api/locations` - Get user's saved locations
- `POST /api/tips` - Get tips for location type
- `POST /api` - Check current location against saved locations

## Technical Implementation

### Authentication Flow
- JWT tokens with access and refresh token strategy
- Token expiration and refresh mechanism
- Secure password handling with bcrypt

### Notification System
- FCM token validation
- Platform-specific payload formatting
- Error handling for invalid tokens

### Transaction Management
- MySQL transactions for data consistency
- Error handling and rollback mechanisms

### Recording analysis

- Authenticated child-specific audio uploads
- Rev.ai speech-to-text processing
- Science, social, literature, and language segment classification
- Idempotent client recording identifiers and asynchronous status polling
- See `docs/recording-deployment.md` for migration and deployment instructions

## Setup Instructions

1. Clone the repository
2. Install dependencies with `npm install`
3. Configure environment variables in `.env` file:
   - Database connection details
   - JWT secrets
   - Firebase credentials
   - Email service credentials
4. Set up Firebase credentials in `key.json`
5. Start the server with `npm start`

## Environment Variables

- `PORT` - Server port
- `DB_HOST` - Database host
- `DB_USER` - Database user
- `DB_NAME` - Database name
- `DB_PASS` - Database password
- `JWT_SECRET` - Secret for JWT tokens
- `BREVO_SMTP_HOST` - Brevo SMTP host for password-reset email
- `BREVO_SMTP_PORT` - Brevo SMTP port
- `BREVO_SMTP_USER` - Brevo SMTP username
- `BREVO_SMTP_KEY` - Brevo SMTP key
- `EMAIL_FROM` - From address for password-reset email
- `EMAIL_REPLY_TO` - Optional reply-to address for password-reset email
- `FRONTEND_URL` - URL for frontend application
- `NAVIGATOR_TOOLKIT_API_KEY` - UF NaviGator Toolkit API key (for AI-enhanced tips, scope guardrails, and embeddings). Required — there is no fallback to a personal OpenAI key, and requests fail clearly if this is unset.
- `NAVIGATOR_API_BASE_URL` - NaviGator Toolkit base URL. Defaults to `https://api.navigator.ai.ufl.edu/v1` if unset.
- `OPENAI_API_KEY` - Personal OpenAI API key, used only for TTS (`routes/audio.js`'s `tts-1` read-aloud generation). Temporary carve-out until NaviGator supports the audio endpoint; this client is hardcoded to `https://api.openai.com/v1` and cannot be pointed at NaviGator.

## Project Structure

- `routes` - API route handlers
- `config` - Configuration files
- `/` - Root directory with main application file
