// Checks the built package: the main entry point, which React Native and
// browsers load, must not reach a Node built-in or expo-file-system, and each
// entry point must load in Node.

import { readFileSync } from "node:fs";

const dist = new URL("../dist/", import.meta.url);
const importsOf = (file) => [...readFileSync(new URL(file, dist), "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);

const seen = new Set();
const outside = [];
const walk = (file) => {
  if (seen.has(file)) return;
  seen.add(file);
  for (const spec of importsOf(file)) {
    if (spec.startsWith("./")) walk(spec.slice(2));
    else outside.push(`${file} imports ${spec}`);
  }
};
walk("index.js");
if (outside.length > 0) {
  console.error(`dist/index.js must load without Node built-ins or other packages:\n${outside.join("\n")}`);
  process.exit(1);
}

await import(new URL("index.js", dist).href);
await import(new URL("node.js", dist).href);
console.log(`dist/index.js reaches ${seen.size} files, none outside the package`);
