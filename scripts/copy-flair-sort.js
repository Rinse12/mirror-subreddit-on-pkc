// Copies the dist/ of @pkcprotocol/flair-page-sort to sorts/flair-page-sort, where the page sort files import it from:
// the community node import()s them from a copy of sorts/, with no node_modules to resolve a package in. Runs after
// every npm install, so the copy is the installed version.
import { cp } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dist = path.join(path.dirname(createRequire(import.meta.url).resolve("@pkcprotocol/flair-page-sort/package.json")), "dist");
await cp(dist, path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../sorts/flair-page-sort"), { recursive: true });
