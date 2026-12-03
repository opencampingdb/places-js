// Downloads the latest Open Camping DB release's database for the app to ship:
// assets/ocdb/manifest.json and assets/ocdb/ocdb.db (ocdb.sqlite.gz, checked
// against the manifest's size and SHA-256, then unpacked). Run it before
// building, so the first launch opens a copy with no network.
//
//   node scripts/bundle-release.mjs [manifest url]

import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

const manifestUrl = process.argv[2] ?? "https://github.com/opencampingdb/data/releases/latest/download/manifest.json";
const folder = new URL("../assets/ocdb/", import.meta.url);

async function get(url) {
  const res = await fetch(url, { headers: { accept: "*/*" } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

const manifestBytes = await get(manifestUrl);
const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
const entry = manifest.database;
if (!entry || typeof entry.url !== "string" || !entry.url.startsWith("https://")) throw new Error("the manifest has no database");
const packed = await get(entry.url);
const sha256 = createHash("sha256").update(packed).digest("hex");
if (packed.length !== entry.bytes || sha256 !== entry.sha256) throw new Error(`${entry.file} does not match the manifest`);
const database = gunzipSync(packed);

await mkdir(folder, { recursive: true });
// The database first and the manifest last, each through a temporary name.
for (const [name, bytes] of [
  ["ocdb.db", database],
  ["manifest.json", manifestBytes],
]) {
  const target = new URL(name, folder);
  const temporary = new URL(`${name}.tmp`, folder);
  await writeFile(temporary, bytes);
  await rename(temporary, target);
}
console.log(`Bundled ${manifest.data_version} (layout ${manifest.layout_version}): ${database.length} bytes`);
