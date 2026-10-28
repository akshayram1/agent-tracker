// Vercel entry point. vercel.json rewrites every path here, so the same handler as the local server runs.
import { createApp } from '../server/app.mjs';

export default createApp();
