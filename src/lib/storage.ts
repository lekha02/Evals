import { BlobSASPermissions, BlobServiceClient, ContainerClient } from "@azure/storage-blob";
import { promises as fs } from "fs";
import path from "path";

const LOCAL_DIR = path.join(process.cwd(), "uploads");

let container: ContainerClient | null | undefined;
let ensured = false;

/**
 * Blob container, in order of preference:
 *   BLOB_URI_FOR_URL_UPLOAD          container URL with a SAS token (https://<account>.blob.core.windows.net/<container>?sv=…&sig=…)
 *   AZURE_STORAGE_CONNECTION_STRING  + AZURE_STORAGE_CONTAINER
 *   AZURE_BLOB_CONTAINER_SAS_URL     same as the first (older name)
 * None set → files go to ./uploads.
 */
function getContainer(): ContainerClient | null {
  if (container !== undefined) return container;
  const blobUri = process.env.BLOB_URI_FOR_URL_UPLOAD?.trim();
  const conn = process.env.AZURE_STORAGE_CONNECTION_STRING;
  const sasUrl = process.env.AZURE_BLOB_CONTAINER_SAS_URL;
  if (blobUri) {
    container = new ContainerClient(blobUri);
    return container;
  }
  if (conn) {
    container = BlobServiceClient.fromConnectionString(conn).getContainerClient(
      process.env.AZURE_STORAGE_CONTAINER || "asr-evals"
    );
  } else if (sasUrl) {
    container = new ContainerClient(sasUrl);
  } else {
    container = null;
  }
  return container;
}

export function storageBackend() {
  return getContainer() ? "azure" : "local";
}

function safeKey(key: string) {
  const k = key.replace(/\\/g, "/").replace(/^\/+/, "");
  if (k.split("/").some((p) => p === ".." || p === "")) throw new Error("Invalid storage key");
  return k;
}

export async function putObject(key: string, data: Buffer, contentType: string) {
  key = safeKey(key);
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
  key = safeKey(key);
  const c = getContainer();
  if (c) return c.getBlockBlobClient(key).downloadToBuffer();
  try {
    return await fs.readFile(path.join(LOCAL_DIR, key));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        "This sample's audio file is missing from local storage (./uploads). Delete the sample and upload it again on the dataset page."
      );
    }
    throw e;
  }
}

/**
 * A URL the browser can load the file from directly, or null for local storage (serve it through the app).
 * Connection string: a read-only link valid for `ttlSec`. SAS container URL: the blob URL with that SAS.
 */
export async function objectUrl(key: string, ttlSec = 3600): Promise<string | null> {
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
  key = safeKey(key);
  const c = getContainer();
  if (c) {
    await c.getBlockBlobClient(key).deleteIfExists();
    return;
  }
  await fs.rm(path.join(LOCAL_DIR, key), { force: true });
}
