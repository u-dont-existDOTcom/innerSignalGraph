import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ValidationError } from "../core/errors.mjs";
import { decryptJournalObject, encryptJournalObject } from "./journal-object-crypto.mjs";

export const JOURNAL_BINARY_CHUNK_BYTES = 4 * 1024 * 1024;
export const JOURNAL_OBJECT_PAYLOAD_MAX_BYTES = 4 * 1024 * 1024;
const ORPHAN_TEMPORARY = /^[a-f0-9]{64}\.journal-object\.json\.\d+\.[0-9a-f-]{36}\.tmp$/u;

const ID = /^[A-Za-z0-9:_-]{1,160}$/;
const digest = (value) => createHash("sha256").update(value).digest("hex");

function validId(value, name) {
  if (typeof value !== "string" || !ID.test(value)) throw new ValidationError(`${name} is invalid.`);
  return value;
}

function bytes(value, name) {
  if (!(value instanceof Uint8Array)) throw new ValidationError(`${name} must be bytes.`);
  return Buffer.from(value);
}

async function assertDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new ValidationError("Journal corpus storage root must be a real directory.");
  await fs.chmod(directory, 0o700);
}

async function durableWrite(file, value, { signal, stage, commit, verify }) {
  const body = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  let staged = false;
  const openTemporary = async () => {
    signal?.throwIfAborted();
    handle = await fs.open(temporary, "wx", 0o600);
    staged = true;
  };
  try {
    await (stage ? stage(openTemporary) : openTemporary());
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    handle = null;
    const publish = async () => {
      signal?.throwIfAborted();
      await fs.rename(temporary, file);
      staged = false;
      const directory = await fs.open(path.dirname(file), "r");
      try { await directory.sync(); } finally { await directory.close(); }
      // The same authorization covers publication and the one encrypted
      // round-trip read. The next object takes its own publication guard.
      await verify();
    };
    await (commit ? commit(publish) : publish());
  } finally {
    body.fill(0);
    await handle?.close().catch(() => {});
    if (staged) await fs.unlink(temporary).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  }
}

async function readRegularJson(file, { openWithin } = {}) {
  let handle;
  try {
    const openFile = async () => { handle = await fs.open(file, "r"); };
    // Keep the handle even if releasing the open's lock fails. Read and
    // verify that same inode after the ticket lock has been released.
    await (openWithin ? openWithin(openFile) : openFile());
    const info = await handle.stat();
    if (!info.isFile()) throw new ValidationError("Journal object storage entry is not a regular file.");
    return JSON.parse(await handle.readFile("utf8"));
  } finally { await handle?.close(); }
}

// Where one case's journal corpus keeps its objects: a folder named from the case id and the corpus id together, so no other case
// or corpus can share it. Deleting a case removes the folders of the corpora its record names.
export function privateJournalCorpusDirectory({ rootDir, caseId, corpusId }) {
  if (typeof rootDir !== "string" || !path.isAbsolute(rootDir)) throw new ValidationError("rootDir must be an absolute private path.");
  const storageId = digest(Buffer.from(`${validId(caseId, "caseId")}\0${validId(corpusId, "corpusId")}`, "utf8")).slice(0, 48);
  return path.join(path.resolve(rootDir), ".journal-corpora", storageId);
}

async function listDirectory(directory) {
  try { return await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function sweepTemporaryObjects(directory) {
  let removed = 0;
  let ignored = 0;
  for (const entry of await listDirectory(directory)) {
    if (!entry.name.endsWith(".tmp")) continue;
    if (!ORPHAN_TEMPORARY.test(entry.name) || !entry.isFile()) {
      ignored += 1;
      continue;
    }
    try {
      await fs.unlink(path.join(directory, entry.name));
      removed += 1;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  if (removed) {
    const handle = await fs.open(directory, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  }
  return Object.freeze({ removed, ignored });
}

// Call at runner startup with the private root's exclusive writer lock held.
// Corpus directory names are opaque, so sweep staging names without opening a
// case or envelope, even when the case record or client-list entry is gone.
export async function sweepPrivateJournalTemporaryObjects(rootDir) {
  const directory = path.join(rootDir, ".journal-corpora");
  try { if (!(await fs.lstat(directory)).isDirectory()) return; }
  catch (error) { if (error?.code === "ENOENT") return; throw error; }
  for (const entry of await listDirectory(directory)) {
    if (entry.isDirectory() && /^[a-f0-9]{48}$/u.test(entry.name)) {
      await sweepTemporaryObjects(path.join(directory, entry.name));
    }
  }
}

export function createPrivateJournalCorpusStore({ rootDir, caseId, corpusId, corpusKey, resumeMatchingObjects = false }) {
  if (typeof rootDir !== "string" || !path.isAbsolute(rootDir)) throw new ValidationError("rootDir must be an absolute private path.");
  const checkedCaseId = validId(caseId, "caseId");
  const checkedCorpusId = validId(corpusId, "corpusId");
  if (!(corpusKey instanceof Uint8Array) || corpusKey.byteLength !== 32) throw new ValidationError("corpusKey must be 32-byte key material.");
  const key = Buffer.from(corpusKey);
  const corpusDirectory = privateJournalCorpusDirectory({ rootDir, caseId: checkedCaseId, corpusId: checkedCorpusId });
  let closed = false;
  const ensureOpen = () => { if (closed) throw new ValidationError("Journal corpus store is closed."); };
  const objectFile = ({ objectId, objectVersion, chunkIndex }) => path.join(
    corpusDirectory,
    `${digest(Buffer.from(`${validId(objectId, "objectId")}\0${objectVersion}\0${chunkIndex}`, "utf8"))}.journal-object.json`
  );
  const expected = ({ objectId, objectVersion = 1, chunkIndex = 0 }) => ({
    caseId: checkedCaseId,
    corpusId: checkedCorpusId,
    objectId: validId(objectId, "objectId"),
    objectVersion,
    chunkIndex
  });

  const writeObject = async ({ objectId, objectVersion = 1, chunkIndex = 0, plaintextBytes, signal, stage, commit }) => {
    ensureOpen();
    const plaintext = bytes(plaintextBytes, "plaintextBytes");
    if (plaintext.byteLength > JOURNAL_OBJECT_PAYLOAD_MAX_BYTES) {
      plaintext.fill(0);
      throw new ValidationError("Journal object payload exceeds the hard bound.", { code: "JOURNAL_OBJECT_LIMIT" });
    }
    const identity = expected({ objectId, objectVersion, chunkIndex });
    const file = objectFile(identity);
    await assertDirectory(corpusDirectory);
    try {
      await fs.access(file);
      if (resumeMatchingObjects) {
        const opened = decryptJournalObject({ envelope: await readRegularJson(file), corpusKey: key, expected: identity });
        try {
          if (opened.length === plaintext.length && timingSafeEqual(createHash("sha256").update(opened).digest(), createHash("sha256").update(plaintext).digest())) {
            return Object.freeze({ object_id: objectId, object_version: objectVersion, chunk_index: chunkIndex, byte_length: plaintext.length, sha256: digest(plaintext), storage_id: path.basename(file) });
          }
        } finally { opened.fill(0); plaintext.fill(0); }
      }
      throw new ValidationError("Journal objects are immutable.", { code: "JOURNAL_OBJECT_EXISTS" });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const expectedDigest = digest(plaintext);
    const envelope = encryptJournalObject({ plaintextBytes: plaintext, corpusKey: key, ...identity });
    try {
      await durableWrite(file, envelope, { signal, stage, commit, async verify() {
        const reopened = decryptJournalObject({ envelope: await readRegularJson(file), corpusKey: key, expected: identity });
        try {
          if (reopened.byteLength !== plaintext.byteLength || !timingSafeEqual(createHash("sha256").update(reopened).digest(), createHash("sha256").update(plaintext).digest())) {
            throw new ValidationError("Journal object encrypted round trip failed.");
          }
        } finally { reopened.fill(0); }
      } });
      return Object.freeze({
        object_id: identity.objectId,
        object_version: identity.objectVersion,
        chunk_index: identity.chunkIndex,
        byte_length: plaintext.byteLength,
        sha256: expectedDigest,
        storage_id: path.basename(file)
      });
    } finally { plaintext.fill(0); }
  };

  const readObject = async ({ objectId, objectVersion = 1, chunkIndex = 0 }, options) => {
    ensureOpen();
    const identity = expected({ objectId, objectVersion, chunkIndex });
    return decryptJournalObject({ envelope: await readRegularJson(objectFile(identity), options), corpusKey: key, expected: identity });
  };

  const writeChunkedOriginalStream = async ({ objectId, objectVersion = 1, chunks, check = () => {}, signal, stage, commit }) => {
    ensureOpen();
    if (!chunks || (typeof chunks[Symbol.asyncIterator] !== "function" && typeof chunks[Symbol.iterator] !== "function")) {
      throw new ValidationError("chunks must be an iterable of bytes.");
    }
    const refs = [];
    const sourceDigest = createHash("sha256");
    let pending = Buffer.alloc(0);
    let byteLength = 0;
    let chunkIndex = 0;
    const flush = async (length) => {
      const plaintext = Buffer.from(pending.subarray(0, length));
      const remainder = Buffer.from(pending.subarray(length));
      pending.fill(0);
      pending = remainder;
      try {
        await check();
        refs.push(await writeObject({ objectId, objectVersion, chunkIndex, plaintextBytes: plaintext, signal, stage, commit }));
        chunkIndex += 1;
      } finally { plaintext.fill(0); }
    };
    try {
      for await (const value of chunks) {
        const piece = bytes(value, "chunk");
        try {
          sourceDigest.update(piece);
          byteLength += piece.byteLength;
          const joined = Buffer.concat([pending, piece]);
          pending.fill(0);
          pending = joined;
          while (pending.byteLength >= JOURNAL_BINARY_CHUNK_BYTES) await flush(JOURNAL_BINARY_CHUNK_BYTES);
        } finally { piece.fill(0); }
      }
      if (pending.byteLength || byteLength === 0) await flush(pending.byteLength);
      return Object.freeze({
        object_id: validId(objectId, "objectId"),
        object_version: objectVersion,
        byte_length: byteLength,
        sha256: sourceDigest.digest("hex"),
        chunk_bytes: JOURNAL_BINARY_CHUNK_BYTES,
        chunks: refs
      });
    } finally { pending.fill(0); }
  };

  async function* iterateOriginal(manifest, options) {
    ensureOpen();
    const sourceDigest = createHash("sha256");
    let byteLength = 0;
    for (const ref of manifest.chunks) {
      const chunk = await readObject({ objectId: manifest.object_id, objectVersion: manifest.object_version, chunkIndex: ref.chunk_index }, options);
      try {
        if (chunk.byteLength !== ref.byte_length || digest(chunk) !== ref.sha256) throw new ValidationError("Journal original chunk integrity failed.");
        sourceDigest.update(chunk);
        byteLength += chunk.byteLength;
        yield chunk;
      } finally { chunk.fill(0); }
    }
    if (byteLength !== manifest.byte_length || sourceDigest.digest("hex") !== manifest.sha256) {
      throw new ValidationError("Journal original stream integrity failed.");
    }
  }

  return Object.freeze({
    rootDir: corpusDirectory,
    caseId: checkedCaseId,
    corpusId: checkedCorpusId,
    writeObject,
    readObject,
    async writeJsonObject({ objectId, objectVersion = 1, value, signal, stage, commit }) {
      let plaintext;
      try {
        plaintext = Buffer.from(JSON.stringify(value), "utf8");
        return await writeObject({ objectId, objectVersion, plaintextBytes: plaintext, signal, stage, commit });
      } finally { plaintext?.fill(0); }
    },
    async readJsonObject({ objectId, objectVersion = 1 }, options) {
      const plaintext = await readObject({ objectId, objectVersion }, options);
      try { return JSON.parse(plaintext.toString("utf8")); }
      catch { throw new ValidationError("Journal JSON object is unreadable.", { code: "JOURNAL_JSON_INVALID" }); }
      finally { plaintext.fill(0); }
    },
    async writeChunkedOriginal({ objectId, objectVersion = 1, bytes: originalBytes, check, signal, stage, commit }) {
      ensureOpen();
      const original = bytes(originalBytes, "bytes");
      try {
        return await writeChunkedOriginalStream({ objectId, objectVersion, chunks: [original], check, signal, stage, commit });
      } finally { original.fill(0); }
    },
    writeChunkedOriginalStream,
    iterateOriginal,
    async reassembleOriginal(manifest, options) {
      ensureOpen();
      const chunks = [];
      try {
        for await (const chunk of iterateOriginal(manifest, options)) chunks.push(Buffer.from(chunk));
        const joined = Buffer.concat(chunks);
        if (joined.byteLength !== manifest.byte_length || digest(joined) !== manifest.sha256) {
          joined.fill(0);
          throw new ValidationError("Journal original reassembly failed.");
        }
        return joined;
      } finally { chunks.forEach((chunk) => chunk.fill(0)); }
    },
    async recoverOrphanedTemporaryObjects() {
      ensureOpen();
      return sweepTemporaryObjects(corpusDirectory);
    },
    close() { if (!closed) { key.fill(0); closed = true; } }
  });
}
