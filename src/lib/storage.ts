import { BlobSASPermissions, BlobServiceClient, ContainerClient } from "@azure/storage-blob";
import { promises as fs } from "fs";
import path from "path";

const LOCAL_DIR = path.join(process.cwd(), "uploads");

/**
 * Where audio goes, in order of preference:
 *   BLOB_URI_FOR_URL_UPLOAD          the care-console blob service (e.g. https://blob.play.healthaxis.dev/url/).
 *                                    Uploads: POST <origin>/blob/upload (multipart). Reads: GET <origin>/blob/<id>.
 *                                    An Azure container URL with a SAS token here is used as a container instead.
 *   AZURE_STORAGE_CONNECTION_STRING  + AZURE_STORAGE_CONTAINER
 *   AZURE_BLOB_CONTAINER_SAS_URL     container URL with a SAS token
 * None set → files go to ./uploads.
 *
 * Keys: the blob service's files are stored as "blob:<id>" (e.g. blob:3f2c….wav); anything else is a path
 * in the Azure container or ./uploads. Samples saved before the blob service was set up keep their path key and
 * are read from ./uploads until scripts/upload-to-blob.mjs moves them.
 */
const BLOB_PREFIX = "blob:";

function isAzureUrl(u: string) {
  return /\.blob\.core\.windows\.net/i.test(u) || /[?&]sig=/.test(u);
}

/** Base URL of the blob service (origin + any path prefix before /url), or null if it isn't configured. */
function serviceBase(): string | null {
  const uri = process.env.BLOB_URI_FOR_URL_UPLOAD?.trim();
  if (!uri || isAzureUrl(uri)) return null;
  const u = new URL(uri);
  const prefix = u.pathname.replace(/\/+$/, "").replace(/\/url$/, "");
  return u.origin + prefix;
}

let container: ContainerClient | null | undefined;
let ensured = false;

function getContainer(): ContainerClient | null {
  if (container !== undefined) return container;
  const blobUri = process.env.BLOB_URI_FOR_URL_UPLOAD?.trim();
  const conn = process.env.AZURE_STORAGE_CONNECTION_STRING;
  const sasUrl = process.env.AZURE_BLOB_CONTAINER_SAS_URL;
  if (blobUri && isAzureUrl(blobUri)) container = new ContainerClient(blobUri);
  else if (conn) {
    container = BlobServiceClient.fromConnectionString(conn).getContainerClient(
      process.env.AZURE_STORAGE_CONTAINER || "asr-evals"
    );
  } else if (sasUrl) container = new ContainerClient(sasUrl);
  else container = null;
  return container;
}

export function storageBackend() {
  return serviceBase() ? "blob-service" : getContainer() ? "azure" : "local";
}

function safeKey(key: string) {
  const k = key.replace(/\\/g, "/").replace(/^\/+/, "");
  if (k.split("/").some((p) => p === ".." || p === "")) throw new Error("Invalid storage key");
  return k;
}

function serviceId(key: string) {
  const id = key.slice(BLOB_PREFIX.length);
  if (!/^[\w.-]+$/.test(id)) throw new Error("Invalid blob id");
  return id;
}

function serviceFileUrl(key: string) {
  const base = serviceBase();
  if (!base) throw new Error("This sample's audio is in the blob service, but BLOB_URI_FOR_URL_UPLOAD is not set.");
  return `${base}/blob/${encodeURIComponent(serviceId(key))}`;
}

/** Upload to the blob service; returns "blob:<id>". */
export async function uploadToService(base: string, data: Buffer, contentType: string, filename: string) {
  const fd = new FormData();
  fd.append("file", new Blob([new Uint8Array(data)], { type: contentType }), filename);
  const res = await fetch(`${base}/blob/upload`, { method: "POST", body: fd });
  const text = await res.text();
  if (!res.ok) throw new Error(`Blob upload failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  const id = (JSON.parse(text) as { uploadedFiles?: { file?: string }[] }).uploadedFiles?.[0]?.file;
  if (!id) throw new Error(`Blob upload returned no id: ${text.slice(0, 300)}`);
  return BLOB_PREFIX + id;
}

/** Saves the file and returns the key to store on the sample (may differ from `key`). */
export async function putObject(key: string, data: Buffer, contentType: string) {
  key = safeKey(key);
  const base = serviceBase();
  if (base) return uploadToService(base, data, contentType, path.basename(key));
  const c = getContainer();
  if (c) {
    if (!ensured && process.env.AZURE_STORAGE_CONNECTION_STRING) {
      await c.createIfNotExists();
      ensured = true;
    }
    await c.getBlockBlobClient(key).uploadData(data, {
      blobHTTPHeaders: { blobContentType: contentType },
    });
    return key;
  }
  const file = path.join(LOCAL_DIR, key);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
  return key;
}

export async function getObject(key: string): Promise<Buffer> {
  if (key.startsWith(BLOB_PREFIX)) {
    const res = await fetch(serviceFileUrl(key));
    if (!res.ok) throw new Error(`Could not download the audio from the blob service (HTTP ${res.status}).`);
    return Buffer.from(await res.arrayBuffer());
  }
  key = safeKey(key);
  const c = getContainer();
  if (c) return c.getBlockBlobClient(key).downloadToBuffer();
  try {
    return await fs.readFile(path.join(LOCAL_DIR, key));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        "This sample's audio file is missing from local storage (./uploads). Run scripts/upload-to-blob.mjs on the machine that has it, or delete the sample and upload it again."
      );
    }
    throw e;
  }
}

/**
 * A URL the browser can load the file from directly, or null to serve it through the app (./uploads).
 * Blob service: its public download URL (supports byte ranges). Connection string: a read-only SAS link valid
 * for `ttlSec`. SAS container URL: the blob URL with that SAS.
 */
export async function objectUrl(key: string, ttlSec = 3600): Promise<string | null> {
  if (key.startsWith(BLOB_PREFIX)) return serviceFileUrl(key);
  key = safeKey(key);
  const c = getContainer();
  if (!c) return null;
  const blob = c.getBlockBlobClient(key);
  if (process.env.AZURE_STORAGE_CONNECTION_STRING && !process.env.BLOB_URI_FOR_URL_UPLOAD?.trim()) {
    return blob.generateSasUrl({ permissions: BlobSASPermissions.parse("r"), expiresOn: new Date(Date.now() + ttlSec * 1000) });
  }
  return blob.url; // includes the container's SAS query
}

export async function deleteObject(key: string) {
  // The blob service has no delete endpoint: the file stays there, only the sample is removed.
  if (key.startsWith(BLOB_PREFIX)) return;
  key = safeKey(key);
  const c = getContainer();
  if (c) {
    await c.getBlockBlobClient(key).deleteIfExists();
    return;
  }
  await fs.rm(path.join(LOCAL_DIR, key), { force: true });
}
