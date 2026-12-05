// Vercel serverless entry point.
//
// Vercel's Node builder compiles this file (and everything it imports)
// directly from TypeScript source — no separate `dist/` build is involved
// for the function itself, so there's exactly one copy of this code, not
// two. Exporting the Express app as the default export is Vercel's documented
// pattern for wrapping an existing Express app: it's invoked as the request
// handler for every path (see the root-level `vercel.json` rewrite), and
// Express's own router still matches against the real incoming request path.
import dns from "node:dns";
import { createApp } from "../src/app.js";

// Same IPv4-first resolution the local server (src/index.ts) already uses for
// graph.facebook.com. That file is never loaded on Vercel, so production ran
// without it. IPv4 is only ordered first, never removed.
dns.setDefaultResultOrder("ipv4first");

const app = createApp();

export default app;
