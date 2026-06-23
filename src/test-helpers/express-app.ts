import express, { type Express, type NextFunction, type Request, type Response } from "express";

// Test-only helper. Builds a minimal Express app that mirrors the production
// wiring in src/index.ts that matters for route/middleware tests: JSON body
// parsing and the same global error handler (500 JSON on an unhandled error).
//
// It deliberately omits the server, clerkMiddleware, cron, and the route-timeout
// middleware — tests mock `@clerk/express` getAuth and the service layer, and
// `res.locals.abortSignal` being undefined is fine (services receive
// `signal: undefined`, exactly as on a request that finishes before the timer).
//
// Excluded from the production build via tsconfig ("src/test-helpers/**").
export function makeTestApp(configure: (app: Express) => void): Express {
  const app = express();
  app.use(express.json());
  configure(app);
  // Matches the global error handler in src/index.ts.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    res.status(500).json({ error: "Internal server error" });
  });
  return app;
}
