import type { Request, Response } from "express";
import proxyRouter from "../routes/openai-proxy.route";

// Shared handler-level harness for the chat-completions route. Pulls the bare
// async handler out of the router's layer stack so tests can drive it with
// hand-built req/res — owning the AbortController (no supertest request-stream
// auto-close). See documentation/19-testing.md ("handler-level harness").
//
// Excluded from the tsc build and coverage (src/test-helpers/**).

export function getChatHandler(): (req: Request, res: Response, next: () => void) => Promise<void> {
  const layer = (proxyRouter as unknown as { stack: any[] }).stack.find((l) => l.route);
  if (!layer) throw new Error("chat/completions route not found in router stack");
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

// Generic handler extractor for any router: locate the route layer by HTTP
// method + path and return its bare async handler. Used by the
// openai-responses / openai-models route tests, which (unlike the chat route)
// have multiple routes per router. Returns the LAST handler in the route's
// stack so route-level middleware ahead of it (if any) is skipped.
export function getRouteHandler(
  router: unknown,
  method: string,
  path: string,
): (req: Request, res: Response, next: () => void) => Promise<void> {
  const stack = (router as { stack: any[] }).stack;
  const m = method.toLowerCase();
  const layer = stack.find((l) => l.route && l.route.path === path && l.route.methods[m]);
  if (!layer) throw new Error(`route ${method} ${path} not found in router stack`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

export interface TestReq extends Request {
  emit: (event: string) => void;
}

// `extras` merges extra Request fields (e.g. params, originalUrl, query) needed
// by routes beyond chat — the sub-resource responses proxies read req.params.id
// and req.originalUrl. headers can also be supplied via extras.
export function makeReq(
  body: unknown,
  gateway?: Partial<NonNullable<Request["gateway"]>>,
  extras?: Partial<Request>,
): TestReq {
  const listeners: Record<string, Array<() => void>> = {};
  return {
    body,
    gateway: { userId: "user_1", orgId: "org_1", orgRole: null, authType: "api_key", ...gateway },
    headers: {} as Record<string, string>,
    ...extras,
    on(event: string, cb: () => void) {
      (listeners[event] ??= []).push(cb);
      return this;
    },
    off(event: string, cb: () => void) {
      listeners[event] = (listeners[event] ?? []).filter((f) => f !== cb);
      return this;
    },
    emit(event: string) {
      (listeners[event] ?? []).forEach((f) => f());
    },
  } as unknown as TestReq;
}

// opts.failWriteAfter: after this many successful writes, every subsequent
// res.write() returns false — the route reads that as the client going away
// mid-stream (backpressure on a dead socket) and trips clientGone. The chunk is
// still recorded (a false return means "buffered", not "dropped"), so the body
// reflects what was emitted up to the disconnect. Default: writes always succeed.
export function makeRes(opts: { failWriteAfter?: number } = {}) {
  let writeCount = 0;
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    jsonBody: undefined as unknown,
    chunks: [] as string[],
    headersSent: false,
    writableEnded: false,
    setHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
    },
    getHeader(k: string) {
      return this.headers[k.toLowerCase()];
    },
    status(c: number) {
      this.statusCode = c;
      return this;
    },
    json(obj: unknown) {
      this.headersSent = true;
      this.writableEnded = true;
      this.jsonBody = obj;
      return this;
    },
    // Terminal body write used by the passthrough routes (models / responses
    // sub-resources). Records the body as a chunk so `res.body` reflects it.
    send(payload: unknown) {
      this.headersSent = true;
      this.writableEnded = true;
      if (payload !== undefined) {
        this.chunks.push(
          typeof payload === "string" ? payload : Buffer.from(payload as Uint8Array).toString("utf8"),
        );
      }
      return this;
    },
    write(chunk: unknown) {
      this.headersSent = true;
      this.chunks.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"),
      );
      writeCount++;
      if (opts.failWriteAfter !== undefined && writeCount > opts.failWriteAfter) return false;
      return true;
    },
    end() {
      this.writableEnded = true;
      return this;
    },
    get body() {
      return this.chunks.join("");
    },
  };
  return res;
}

export type MockRes = ReturnType<typeof makeRes>;

// Drive the handler once with a fresh req/res. onBeforeSettle runs after the
// req/res are built but before awaiting (e.g. to register listeners). For tests
// that interleave fake timers between the call and the await, use getChatHandler
// + makeReq/makeRes directly instead.
export async function invokeChat(
  body: unknown,
  opts: { gateway?: Partial<NonNullable<Request["gateway"]>>; onBeforeSettle?: (req: TestReq) => void } = {},
): Promise<{ req: TestReq; res: MockRes }> {
  const handler = getChatHandler();
  const req = makeReq(body, opts.gateway);
  const res = makeRes();
  opts.onBeforeSettle?.(req);
  await handler(req as never, res as never, () => {});
  return { req, res: res as MockRes };
}
