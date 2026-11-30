import fs from "node:fs";
import { open } from "node:fs/promises";

function noFollowFlags() {
  if (!Number.isInteger(fs.constants.O_NOFOLLOW)) {
    const error = new Error("no-follow file opens are unavailable");
    error.code = "ERR_NOFOLLOW_UNAVAILABLE";
    throw error;
  }
  // Non-blocking, so a named pipe is opened at once and refused as no regular file, never waited on (nothing changes for a file).
  return fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0);
}

function requireRegularFile(openedStat) {
  if (!openedStat.isFile()) {
    const error = new Error("opened path is not a regular file");
    error.code = "ERR_NOT_REGULAR_FILE";
    throw error;
  }
}

export async function withOpenedRegularFile(filePath, reader, { openWithin } = {}) {
  if (typeof reader !== "function") throw new TypeError("reader must be a function");
  let handle;
  try {
    const openFile = async () => { handle = await open(filePath, noFollowFlags(), 0o600); };
    await (openWithin ? openWithin(openFile) : openFile());
    const openedStat = await handle.stat();
    requireRegularFile(openedStat);
    return await reader(handle, openedStat);
  } finally {
    await handle?.close();
  }
}

export function withOpenedRegularFileSync(filePath, reader) {
  if (typeof reader !== "function") throw new TypeError("reader must be a function");
  const descriptor = fs.openSync(filePath, noFollowFlags(), 0o600);
  try {
    const openedStat = fs.fstatSync(descriptor);
    requireRegularFile(openedStat);
    return reader(descriptor, openedStat);
  } finally {
    fs.closeSync(descriptor);
  }
}
