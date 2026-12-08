/**
 * Move sample audio from ./uploads to the blob service in BLOB_URI_FOR_URL_UPLOAD
 * (care-console blob service: POST <origin>/blob/upload, GET <origin>/blob/<id>).
 *
 * For every sample whose audioKey is still a ./uploads path, the file is uploaded and the sample's audioKey is
 * set to "blob:<id>". Samples already moved are skipped, so it is safe to re-run after a failure.
 * Local files are not deleted.
 *
 *   node --env-file=.env scripts/upload-to-blob.mjs              # upload all
 *   node --env-file=.env scripts/upload-to-blob.mjs --limit 1    # try one first
 *   node --env-file=.env scripts/upload-to-blob.mjs --dry-run    # only count what would be uploaded
 */
import mongoose from "mongoose";
import { promises as fs } from "fs";
import path from "path";

const uri = process.env.BLOB_URI_FOR_URL_UPLOAD?.trim();
if (!uri) {
  console.error("Set BLOB_URI_FOR_URL_UPLOAD in .env first (e.g. https://blob.play.healthaxis.dev/url/).");
  process.exit(1);
}
const u = new URL(uri);
const base = u.origin + u.pathname.replace(/\/+$/, "").replace(/\/url$/, "");

const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const limitIdx = args.indexOf("--limit");
const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) : Infinity;
const root = path.join(process.cwd(), "uploads");

await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.MONGODB_DB || "asr_evals" });
const samples = mongoose.connection.db.collection("samples");
const todo = await samples
  .find({ audioKey: { $not: /^blob:/ } }, { projection: { audioKey: 1, mimeType: 1, filename: 1 } })
  .toArray();
console.log(`${todo.length} sample(s) still on local storage; uploading to ${base}/blob/upload`);

let done = 0, missing = 0, failed = 0, bytes = 0;
const queue = todo.slice(0, limit);
async function worker() {
  for (let s; (s = queue.shift()); ) {
    const file = path.join(root, s.audioKey);
    let data;
    try {
      data = await fs.readFile(file);
    } catch {
      missing++;
      console.error(`  MISSING ${s.audioKey} (sample ${s._id})`);
      continue;
    }
    if (dry) {
      done++;
      bytes += data.length;
      continue;
    }
    try {
      const fd = new FormData();
      fd.append("file", new Blob([data], { type: s.mimeType || "application/octet-stream" }), path.basename(file));
      const res = await fetch(`${base}/blob/upload`, { method: "POST", body: fd });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      const id = JSON.parse(text).uploadedFiles?.[0]?.file;
      if (!id) throw new Error(`no id in response: ${text.slice(0, 200)}`);
      await samples.updateOne({ _id: s._id, audioKey: s.audioKey }, { $set: { audioKey: `blob:${id}` } });
      done++;
      bytes += data.length;
      if (done % 25 === 0 || queue.length === 0) console.log(`  ${done}/${Math.min(todo.length, limit)}… (${s.audioKey} → blob:${id})`);
    } catch (e) {
      failed++;
      console.error(`  FAILED ${s.audioKey}: ${e.message}`);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
console.log(`${dry ? "Would upload" : "Uploaded"} ${done} (${(bytes / 1e9).toFixed(2)} GB), missing locally ${missing}, failed ${failed}.`);
await mongoose.disconnect();
process.exit(failed ? 1 : 0);
