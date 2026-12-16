import { isValidObjectId } from "mongoose";
import { connection } from "next/server";
import { connectDB } from "./db";
import { reapStaleRuns } from "./liveness";

/** Wrap a route handler: opt out of prerendering, connect to Mongo, turn throws into JSON errors. */
export function handler<A extends unknown[]>(fn: (...args: A) => Promise<Response>) {
  return async (...args: A) => {
    // Outside the try: during build this throws to signal "dynamic", and must not be swallowed.
    await connection();
    try {
      await connectDB();
      // Runs whose server died show as failed, not running (throttled; never fails the request).
      await reapStaleRuns().catch((e) => console.error("[liveness] reap", e));
      return await fn(...args);
    } catch (e) {
      if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
      console.error(e);
      return Response.json({ error: (e as Error)?.message || "Server error" }, { status: 500 });
    }
  };
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function assertId(id: string) {
  if (!isValidObjectId(id)) throw new HttpError(400, "Invalid id");
  return id;
}

export function notFound(what = "Not found"): never {
  throw new HttpError(404, what);
}

/** ?page=&limit= from a request URL: 0-based page, limit clamped to 1–100 (default 10). `paged` = a page was asked for. */
export function pageParams(url: string) {
  const q = new URL(url).searchParams;
  const limit = Math.min(100, Math.max(1, Number(q.get("limit")) || 10));
  const page = Math.max(0, Math.floor(Number(q.get("page")) || 0));
  return { page, limit, skip: page * limit, paged: q.has("page") };
}

/** Escape user text for use inside a RegExp. */
export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
