import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getDataDir } from "@/lib/db/data-dir";

export function getPackagesDir(): string {
  const raw = process.env.JARELA_PACKAGES_DIR;
  if (raw && raw.trim().length > 0) return raw.startsWith("~") ? raw.replace(/^~/, homedir()) : raw;
  const packagesDir = join(getDataDir(), "packages");
  mkdirSync(packagesDir, { recursive: true });
  return packagesDir;
}

export function getManifestsDir(): string {
  return join(getPackagesDir(), "manifests");
}
