#!/usr/bin/env node
/**
 * Sync manifest.json + versions.json to package.json's version.
 * Runs automatically via `npm version <patch|minor|major>`.
 */
import { readFileSync, writeFileSync } from "fs";

const target = process.env.npm_package_version;
if (!target) {
  console.error("npm_package_version not set — run this via `npm version`.");
  process.exit(1);
}

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
const minAppVersion = manifest.minAppVersion;
manifest.version = target;
writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n");

const versions = JSON.parse(readFileSync("versions.json", "utf8"));
versions[target] = minAppVersion;
writeFileSync("versions.json", JSON.stringify(versions, null, 2) + "\n");

console.log(`manifest.json -> ${target} (minAppVersion ${minAppVersion})`);
