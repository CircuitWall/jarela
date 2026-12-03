// Folder picker: subdirectory names only (not sandboxed; strictly less than the file_list tool).

import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { errorMessage } from "@/lib/utils/error";
import { errorResponse } from "@/lib/api/responses";

export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get("path");
  const target = raw && raw.trim().length > 0 ? path.resolve(raw) : os.homedir();

  try {
    if (!(await fs.stat(target)).isDirectory()) return errorResponse("not a directory", 400);
  } catch {
    return errorResponse("path does not exist or is unreadable", 400);
  }

  let entries: { name: string; path: string }[];
  try {
    entries = (await fs.readdir(target, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => ({ name: d.name, path: path.join(target, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    return errorResponse(errorMessage(e), 400);
  }

  const parent = path.dirname(target);
  return NextResponse.json({
    path: target,
    parent: parent === target ? null : parent, // null at filesystem root
    home: os.homedir(),
    entries,
  });
}
