import { isValidObjectId } from "mongoose";
import { connection } from "next/server";
import { connectDB } from "./db";

/** Wrap a route handler: opt out of prerendering, connect to Mongo, turn throws into JSON errors. */
export function handler<A extends unknown[]>(fn: (...args: A) => Promise<Response>) {
  return async (...args: A) => {
    // Outside the try: during build this throws to signal "dynamic", and must not be swallowed.
    await connection();
    try {
      await connectDB();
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
