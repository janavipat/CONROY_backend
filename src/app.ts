import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import { env } from "./config/env.js";
import { router } from "./routes/index.js";
import { errorHandler, notFound } from "./middleware/errors.js";

declare module "express-serve-static-core" {
  interface Request {
    /** The exact request bytes — needed to verify signed webhooks (Razorpay). */
    rawBody?: Buffer;
  }
}

export function createApp() {
  const app = express();

  // Trust the first proxy hop. Required whenever this runs behind a reverse
  // proxy (Vercel's edge network, Railway, nginx, …) — those always add an
  // X-Forwarded-For header, and without this express-rate-limit throws
  // ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every request (asynchronously,
  // which crashes the whole process on a platform like Vercel instead of
  // producing a normal HTTP error).
  app.set("trust proxy", 1);

  app.use(helmet());
  app.use(
    express.json({
      limit: "1mb",
      // Keep the raw bytes: webhook signatures are computed over them, and
      // re-serialising the parsed JSON would not reproduce them exactly.
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );

  // CORS — only the configured frontend origins may call the API.
  app.use(
    cors({
      origin: (origin, cb) => {
        // Allow same-origin / server-to-server calls (no Origin header).
        if (!origin || env.corsOrigins.includes(origin)) return cb(null, true);
        return cb(new Error(`Origin not allowed by CORS: ${origin}`));
      },
      credentials: true,
    }),
  );

  app.use(morgan(env.isProd ? "combined" : "dev"));

  // Basic rate limiting to protect write endpoints.
  app.use(
    "/api",
    rateLimit({
      windowMs: 60_000,
      max: 120,
      standardHeaders: true,
      legacyHeaders: false,
    }),
  );

  // Health check
  app.get("/health", (_req, res) => res.json({ ok: true, service: "conroy-backend" }));

  app.use("/api", router);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
