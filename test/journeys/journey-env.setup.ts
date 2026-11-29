/**
 * Side-effect module for the plan-fit journey harness: import it before anything
 * that loads AppModule. Payment links and CORS must point at the frontend the
 * journey drives, whatever `.env` says.
 */
const FRONTEND = process.env.ZT_JOURNEY_FRONTEND ?? 'http://localhost:3123';

process.env.APP_URL = FRONTEND;
process.env.FRONTEND_ORIGIN = FRONTEND;
