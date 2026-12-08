/**
 * Copy every file in ./uploads to the blob container in BLOB_URI_FOR_URL_UPLOAD, keeping the same paths
 * (samples store that path as their audioKey, so they keep working). Files already in the container
 * with the same size are skipped, so it is safe to re-run.
 *
 *   node --env-file=.env scripts/upload-to-blob.mjs            # upload
 *   node --env-file=.env scripts/upload-to-blob.mjs --dry-run  # only list what would be uploaded
 */
import { ContainerClient } from "@azure/storage-blob";
import { promises as fs } from "fs";
import path from "path";

const uri = process.env.BLOB_URI_FOR_URL_UPLOAD?.trim();
if (!uri) {
  console.error("Set BLOB_URI_FOR_URL_UPLOAD in .env first.");
  process.exit(1);
}
const dry = process.argv.includes("--dry-run");
const root = path.join(process.cwd(), "uploads");
const MIME = { ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".mp4": "audio/mp4", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/opus", ".webm": "audio/webm", ".flac": "audio/flac", ".aac": "audio/aac" };

async function* walk(dir) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && !e.name.startsWith(".")) yield p;
  }
}

const container = new ContainerClient(uri);
const files = [];
for await (const f of walk(root)) files.push(f);
console.log(`${files.length} file(s) in ./uploads`);

let done = 0, skipped = 0, failed = 0, bytes = 0;
const queue = [...files];
async function worker() {
  for (let f; (f = queue.shift()); ) {
    const key = path.relative(root, f).split(path.sep).join("/");
    const size = (await fs.stat(f)).size;
    const blob = container.getBlockBlobClient(key);
    try {
      const props = await blob.getProperties().catch(() => null);
      if (props?.contentLength === size) {
        skipped++;
        continue;
      }
      if (!dry) await blob.uploadFile(f, { blobHTTPHeaders: { blobContentType: MIME[path.extname(f).toLowerCase()] ?? "application/octet-stream" } });
      done++;
      bytes += size;
      if (done % 25 === 0) console.log(`  ${done + skipped}/${files.length}…`);
    } catch (e) {
      failed++;
      console.error(`  FAILED ${key}: ${e.message}`);
    }
  }
}
await Promise.all(Array.from({ length: 8 }, worker));
console.log(`${dry ? "Would upload" : "Uploaded"} ${done} (${(bytes / 1e9).toFixed(2)} GB), skipped ${skipped} already there, failed ${failed}.`);
process.exit(failed ? 1 : 0);
