import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ValidationError } from "../core/errors.mjs";
import { validateJournalGraph } from "./contracts.mjs";
import { buildGraphIndexes, persistGraphGeneration, readGenerationDirectory } from "./graph.mjs";
import { openPrivateJournalGraph } from "./retrieval.mjs";
import { SEALED_JOURNAL_COPY_KIND } from "./sealed-copy-format.mjs";

// The copy step for a client's journal (docs/superpowers/specs/2026-11-23-runner-client-cases-design.md, point 4; the owner's answer
// 1a to question i73): the client's published session-use generation is exported where it lives (the server's vault, a server step
// run only on the owner's go for each copy), sealed for that client's key in the runner trial alone, and imported on the laptop into
// the client's runner case, rebuilt under that case and a corpus of its own, published for session use and checked against the
// export. Nothing here contacts a server; the caller runs each half where its vault is. The export is the journal import's `export`
// command (src/cli/journal-import.mjs); the import is the runner trial's `--import` (scripts/runner-trial-journal.mjs).
//
// Sealing: each client's journal folder in the trial folder keeps an X25519 key pair (its private half mode 0600; the client's Delete
// removes it, and with it the means to open any copy sealed for them). The export seals the bundle to the public half with an
// ephemeral key (X25519, HKDF-SHA-256, AES-256-GCM with a 16-byte tag), so only that key opens it, and the bundle on disk or in
// transit shows nothing of the journal. The seal keeps the copy confidential; it doesn't prove who made it (anyone holding the public
// half can seal a bundle), so only a file the owner carried from the export is imported.
//
// Faithful: the copy holds the generation's records, its source representations and the indexes its builder added (the quote
// index's `quote_meta`, `quote_terms` and the like), and lists the sources in the server's order, which the store's source order
// follows (graph.mjs, sourceOrderKeys); the records are stored by id, so that order is read back from the record lookup index.
// The original upload and other archive objects stay where the journal lives: the copy is for session use, so it permits no archive.

export const JOURNAL_COPY_KIND = "runner_journal_copy";
const SEAL_INFO = Buffer.from("inner-signal runner journal copy v1", "utf8");
const TAG_BYTES = 16;
const IV_BYTES = 12;
const invalid = (code, message = "The journal copy is invalid.") => { throw new ValidationError(message, { code }); };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const ID = /^[A-Za-z0-9:_-]{1,160}$/u;
const COPY_USES = Object.freeze(["organize_search", "session_use"]);
const EVIDENCE_BATCH = 200;
// Small shards keep a turn's search quick. A journal with a record too large for one gets the builder's own size, which every
// published generation fits.
const COPY_SHARD_BYTES = 64 * 1024;
const TOO_LARGE_FOR_A_SHARD = new Set(["GRAPH_RECORD_EXCEEDS_SHARD_TARGET", "GRAPH_INDEX_VALUE_TOO_LARGE"]);

export function createJournalCopyKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64")
  };
}

const publicKeyOf = (base64) => createPublicKey({ key: Buffer.from(base64, "base64"), format: "der", type: "spki" });
const privateKeyOf = (base64) => createPrivateKey({ key: Buffer.from(base64, "base64"), format: "der", type: "pkcs8" });
export const journalCopyRecipientDigest = (publicKey) => sha256(Buffer.from(publicKey, "base64"));

// A client's public key as `--copy-key` prints it: an X25519 key, SPKI DER in base64.
export function validateJournalCopyRecipient(base64) {
  let key = null;
  try { key = typeof base64 === "string" && /^[A-Za-z0-9+/]+={0,2}$/u.test(base64) ? publicKeyOf(base64) : null; } catch { key = null; }
  if (key?.asymmetricKeyType !== "x25519") invalid("JOURNAL_COPY_RECIPIENT_INVALID", "The client's public key isn't valid.");
  return base64;
}

export function sealJournalCopy(bundle, recipientPublicKey) {
  const recipient = publicKeyOf(validateJournalCopyRecipient(recipientPublicKey));
  const ephemeral = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  const salt = randomBytes(32);
  const key = Buffer.from(hkdfSync("sha256", shared, salt, SEAL_INFO, 32));
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  const plaintext = Buffer.from(JSON.stringify(bundle), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const sealed = {
    schema_version: 1, kind: SEALED_JOURNAL_COPY_KIND, recipient_sha256: journalCopyRecipientDigest(recipientPublicKey),
    ephemeral_public_key: ephemeral.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    salt: salt.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64")
  };
  key.fill(0); shared.fill(0); plaintext.fill(0);
  return sealed;
}

export function decryptJournalCopy(sealed, keyPair) {
  if (sealed?.schema_version !== 1 || sealed.kind !== SEALED_JOURNAL_COPY_KIND) invalid("JOURNAL_COPY_INVALID");
  if (sealed.recipient_sha256 !== journalCopyRecipientDigest(keyPair.publicKey)) invalid("JOURNAL_COPY_OTHER_RECIPIENT", "The journal copy was sealed for another key.");
  const iv = Buffer.from(String(sealed.iv), "base64");
  const tag = Buffer.from(String(sealed.tag), "base64");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) invalid("JOURNAL_COPY_UNREADABLE", "The journal copy can't be opened with this key.");
  let shared;
  try { shared = diffieHellman({ privateKey: privateKeyOf(keyPair.privateKey), publicKey: publicKeyOf(String(sealed.ephemeral_public_key)) }); }
  catch { return invalid("JOURNAL_COPY_UNREADABLE", "The journal copy can't be opened with this key."); }
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(String(sealed.salt), "base64"), SEAL_INFO, 32));
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    const decrypted = decipher.update(Buffer.from(String(sealed.ciphertext), "base64"));
    try {
      const tail = decipher.final();
      if (tail.length === 0) return decrypted;
      try { return Buffer.concat([decrypted, tail]); }
      finally { decrypted.fill(0); tail.fill(0); }
    } catch (error) { decrypted.fill(0); throw error; }
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    return invalid("JOURNAL_COPY_UNREADABLE", "The journal copy can't be opened with this key.");
  } finally { key.fill(0); shared.fill(0); }
}

// Consumes the decrypted buffer. The caller can authenticate under its own
// lock, then do the potentially large JSON and graph checks after release.
export function parseJournalCopyPlaintext(plaintext) {
  try { return validateJournalCopyBundle(JSON.parse(plaintext.toString("utf8"))); }
  catch (error) {
    if (error instanceof ValidationError) throw error;
    return invalid("JOURNAL_COPY_UNREADABLE", "The journal copy can't be opened with this key.");
  } finally { plaintext.fill(0); }
}

export function openJournalCopy(sealed, keyPair) {
  return parseJournalCopyPlaintext(decryptJournalCopy(sealed, keyPair));
}

const contentDigest = (bundle) => sha256(JSON.stringify({ graph: bundle.graph, source_representations: bundle.source_representations,
  extra_indexes: bundle.extra_indexes, index_representations: bundle.index_representations }));

export function validateJournalCopyBundle(bundle) {
  if (bundle?.schema_version !== 1 || bundle.kind !== JOURNAL_COPY_KIND) invalid("JOURNAL_COPY_INVALID");
  const { source, graph, source_representations: representations, extra_indexes: extras } = bundle;
  if (!source || !ID.test(source.case_id ?? "") || !ID.test(source.corpus_id ?? "") || !ID.test(source.generation ?? "") || !ID.test(source.manifest_object_id ?? "")
    || !Number.isSafeInteger(source.visibility_epoch)) invalid("JOURNAL_COPY_INVALID");
  if (!Array.isArray(source.permitted_uses) || !source.permitted_uses.includes("session_use")) invalid("JOURNAL_COPY_NOT_SESSION_USE", "Only a generation published for session use is copied.");
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || graph.generation !== source.generation) invalid("JOURNAL_COPY_INVALID");
  if (!representations || typeof representations !== "object" || Array.isArray(representations) || Object.values(representations).some((text) => typeof text !== "string")) invalid("JOURNAL_COPY_INVALID");
  if (!extras || typeof extras !== "object" || Array.isArray(extras) || typeof bundle.index_representations !== "boolean"
    || Object.entries(extras).some(([name, entries]) => !/^[a-z][a-z0-9_]{0,39}$/u.test(name) || !Array.isArray(entries)
      || entries.some((entry) => !Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !Array.isArray(entry[1])))) invalid("JOURNAL_COPY_INVALID");
  if (bundle.content_sha256 !== contentDigest(bundle)) invalid("JOURNAL_COPY_DIGEST_MISMATCH");
  return bundle;
}

// A new file only its owner can read (mode 0600), written whole and synced; on a failure it is removed again.
async function writeNewFile(file, text, fileSystem) {
  const handle = await fileSystem.open(file, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fileSystem.rm(file, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
}

// What a filesystem without hard links answers to one.
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP"]);

// The sealed copy on disk, whole or not at all, never over another file: a private temporary file beside it, synced, then given the final
// name by a hard link, which fails when a file is already there; then the temporary name goes and the folder is synced. So a process
// killed or a power cut part-way leaves nothing at the final name (at most the temporary file, sealed like the copy), and the export can
// be run again. On a filesystem without hard links nothing is published: the owner can choose another output path, on one that has them.
// `fileSystem` is for tests.
export async function writeSealedJournalCopy(file, sealed, { fileSystem = fs } = {}) {
  const text = `${JSON.stringify(sealed)}\n`;
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeNewFile(temporary, text, fileSystem);
  try { await fileSystem.link(temporary, file); } catch (error) {
    await fileSystem.rm(temporary, { force: true }).catch(() => {});
    if (error?.code === "EEXIST") invalid("JOURNAL_COPY_FILE_EXISTS", "A file is already there; nothing was written over it.");
    if (NO_HARD_LINKS.has(error?.code)) invalid("JOURNAL_COPY_PUBLISH_UNSUPPORTED", "The copy can't be published whole or not at all there (no hard links), so it wasn't; choose another output path.");
    throw error;
  }
  await fileSystem.rm(temporary, { force: true });
  const folder = await fileSystem.open(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
  try { await folder.sync(); }
  catch (error) { if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes(error?.code)) throw error; }
  finally { await folder.close(); }
}

// `file`: a path, or a handle the caller opened and checked.
export async function readSealedJournalCopy(file) {
  return parseSealedJournalCopy(await fs.readFile(file, "utf8").catch(() => invalid("JOURNAL_COPY_UNREADABLE", "The sealed journal copy can't be read.")));
}

export function parseSealedJournalCopy(text) {
  let value;
  try { value = JSON.parse(text); } catch { return invalid("JOURNAL_COPY_UNREADABLE", "The sealed journal copy can't be read."); }
  if (value?.schema_version !== 1 || value.kind !== SEALED_JOURNAL_COPY_KIND) invalid("JOURNAL_COPY_INVALID");
  return value;
}

// A whole index, its pieces joined in stored order (graph.mjs, postingPieces and packIndex).
async function readWholeIndex(corpusStore, descriptors, check = () => {}) {
  const index = new Map();
  for (const descriptor of descriptors ?? []) {
    check();
    const shard = await corpusStore.readJsonObject({ objectId: descriptor.object_id });
    for (const [key, values] of shard.entries) index.set(key, [...(index.get(key) ?? []), ...values]);
  }
  return index;
}

// The generation's source texts, by representation id.
async function readRepresentations(corpusStore, manifest, check = () => {}) {
  check();
  const directory = await readGenerationDirectory(manifest, corpusStore);
  const texts = new Map();
  for (const [id, descriptor] of Object.entries(directory.objects)) {
    check();
    if (Array.isArray(descriptor.chunks)) {
      const bytes = await corpusStore.reassembleOriginal(descriptor);
      try {
        const digest = directory.digests[id];
        if (!digest || bytes.length !== digest.utf8_byte_length || sha256(bytes) !== digest.sha256) invalid("JOURNAL_COPY_SOURCE_MISMATCH");
        texts.set(id, bytes.toString("utf8"));
      } finally { bytes.fill(0); }
    } else {
      const representation = await corpusStore.readJsonObject({ objectId: descriptor.object_id });
      if (representation.representation_id !== id) invalid("JOURNAL_COPY_SOURCE_MISMATCH");
      texts.set(id, representation.text);
    }
  }
  return texts;
}

async function readRecords(corpusStore, manifest, check = () => {}) {
  const records = [];
  for (const shard of manifest.record_shards) {
    check();
    for (const record of (await corpusStore.readJsonObject({ objectId: shard.object_id })).records) records.push(record);
  }
  return records;
}

export async function readJournalUploadBase({ caseAccessService, caseId, corpusId, authContext, check }) {
  check();
  return caseAccessService.withJournalCorpus(caseId, corpusId, { requiredScope: "case:read", requiredPurpose: "session_use" },
    async ({ corpusStore, reference }) => {
      check();
      if (!reference.active_generation) invalid("RUNNER_JOURNAL_BASE_CHANGED", "This person's journal changed meanwhile. Add the journal again.");
      const manifest = await corpusStore.readJsonObject({ objectId: reference.manifest_object_id });
      if (manifest.generation !== reference.active_generation || manifest.visibility_epoch !== reference.visibility_epoch
        || !manifest.permitted_uses?.includes("session_use")) invalid("RUNNER_JOURNAL_BASE_CHANGED", "This person's journal changed meanwhile. Add the journal again.");
      const records = await readRecords(corpusStore, manifest, check);
      if (records.some((record) => record.kind === "passage" && (record.lifecycle !== "active" || record.data.disclosure === "restricted"))) {
        invalid("RUNNER_JOURNAL_BASE_RESTRICTED", "This copy has passages that can't be carried into Add more.");
      }
      const lookup = await readWholeIndex(corpusStore, manifest.indexes?.record_lookup, check);
      const order = new Map();
      for (const record of records) {
        if (record.kind === "passage") order.set(record.data.representation_id, lookup.get(record.id)?.[0]?.order?.[0]);
      }
      const texts = await readRepresentations(corpusStore, manifest, check);
      const sourceOrder = records.filter((record) => record.kind === "source")
        .sort((a, b) => (order.get(a.data.representation_id) ?? Infinity) - (order.get(b.data.representation_id) ?? Infinity));
      const numericOrder = reference.active_generation.endsWith("-day-first") ? "day_first" : "month_first";
      return { reference, numericOrder, sources: sourceOrder.map(({ data }) => ({ representation_id: data.representation_id,
        text: texts.get(data.representation_id), uncertain: data.parse_status !== "readable",
        ...(data.joins_previous === true ? { joins_previous: true } : {}) })) };
    }, authContext);
}

const isEdge = (record) => typeof record.relation === "string" && "from" in record && "to" in record;
// The reader's own rule (retrieval.mjs): a deleted or revoked record stays in its generation, and is never usable evidence.
const isActive = (record) => !["deleted", "revoked"].includes(record.lifecycle);

// The export half, where the client's journal lives: the active generation, published for session use, read whole and sealed. It
// asks the vault's `export` purpose (the journal leaves the vault), with the scope the reader's grant holds (the import's operator may
// hold write only), and first opens the session-use reader, whose own checks of the manifest (its case, corpus, generation and epoch)
// a copy must pass too; the manifest must permit session use, as the reader's callers require.
export async function exportJournalCopy({ caseAccessService, caseId, corpusId, authContext, recipientPublicKey, requiredScope = "case:read", exportedAt = new Date().toISOString() }) {
  validateJournalCopyRecipient(recipientPublicKey);
  const access = { requiredScope, requiredPurpose: "export" };
  const bundle = await caseAccessService.withJournalCorpus(caseId, corpusId, access, async ({ corpusStore, cursorSecret, reference }) => {
    if (!reference?.active_generation) invalid("JOURNAL_COPY_NOT_PUBLISHED", "The journal has no published generation to copy.");
    const reader = await openPrivateJournalGraph({ corpusStore, cursorSecret, caseId, corpusId, generation: reference.active_generation,
      manifestObjectId: reference.manifest_object_id, visibilityEpoch: reference.visibility_epoch, purpose: "session_use" });
    reader.close();
    const manifest = await corpusStore.readJsonObject({ objectId: reference.manifest_object_id });
    if (manifest.case_id !== caseId || manifest.corpus_id !== corpusId || manifest.generation !== reference.active_generation
      || manifest.visibility_epoch !== reference.visibility_epoch) invalid("JOURNAL_COPY_SNAPSHOT_MISMATCH");
    if (!Array.isArray(manifest.permitted_uses) || !manifest.permitted_uses.includes("session_use")) invalid("JOURNAL_COPY_NOT_SESSION_USE", "Only a generation published for session use is copied.");
    const records = await readRecords(corpusStore, manifest);
    const nodes = records.filter((record) => !isEdge(record));
    const edges = records.filter(isEdge);
    // Each representation's place in the server's source order, from its passages' lookup facts ([place, byte offset]).
    const lookup = await readWholeIndex(corpusStore, manifest.indexes?.record_lookup);
    const places = new Map();
    for (const node of nodes) {
      const place = node.kind === "passage" ? lookup.get(node.id)?.[0]?.order?.[0] : undefined;
      if (Number.isSafeInteger(place) && !places.has(node.data.representation_id)) places.set(node.data.representation_id, place);
    }
    const placeOf = (node) => places.get(node.data?.representation_id) ?? Number.MAX_SAFE_INTEGER;
    const sources = nodes.filter((node) => node.kind === "source").sort((left, right) => placeOf(left) - placeOf(right) || left.id.localeCompare(right.id));
    const graph = { schema_version: "1.0", case_id: caseId, corpus_id: corpusId, generation: reference.active_generation,
      nodes: [...sources, ...nodes.filter((node) => node.kind !== "source")], edges };
    const representations = Object.fromEntries(await readRepresentations(corpusStore, manifest));
    // The indexes the generation's builder added beyond the ones every generation gets from its records.
    const builtIn = new Set([...Object.keys(buildGraphIndexes({ nodes: [], edges: [] })), "record_lookup", "representation_objects"]);
    const extraIndexes = {};
    for (const [name, descriptors] of Object.entries(manifest.indexes ?? {})) {
      if (!builtIn.has(name)) extraIndexes[name] = [...(await readWholeIndex(corpusStore, descriptors))];
    }
    const value = {
      schema_version: 1, kind: JOURNAL_COPY_KIND, exported_at: exportedAt,
      source: { case_id: caseId, corpus_id: corpusId, generation: reference.active_generation, manifest_object_id: reference.manifest_object_id,
        visibility_epoch: reference.visibility_epoch, permitted_uses: [...manifest.permitted_uses] },
      graph, source_representations: representations, extra_indexes: extraIndexes, index_representations: Array.isArray(manifest.indexes?.representation_objects)
    };
    return { ...value, content_sha256: contentDigest(value) };
  }, authContext);
  return sealJournalCopy(bundle, recipientPublicKey);
}

// The corpus a copy goes into, named by the copy itself, so importing the same file again finds the same corpus rather than
// making another.
export const journalCopyCorpusId = (bundle) => `journal-copy-${sha256(JSON.stringify([bundle.source, bundle.exported_at, bundle.content_sha256])).slice(0, 32)}`;

// What the client list keeps of a copy's source: a digest of the server case it came from (a server case is one person's, whatever its
// corpora), never the id itself (a hosted case id can be a readable name).
export const journalCopySourceDigest = (bundle) => sha256(`inner-signal journal copy source v2\0${bundle.source.case_id}`);

// A store that keeps nothing: the copy's generation is built into it before the client's case is touched, so whatever the vault's
// store couldn't take (a record too large for its shards, an index it refuses) is found while nothing is written yet.
const keepsNothing = Object.freeze({
  async writeJsonObject({ objectId, objectVersion = 1, value }) {
    const bytes = Buffer.from(JSON.stringify(value), "utf8");
    return { object_id: objectId, object_version: objectVersion, byte_length: bytes.length, sha256: sha256(bytes) };
  },
  async writeChunkedOriginal({ objectId, objectVersion = 1, bytes }) {
    return { object_id: objectId, object_version: objectVersion, byte_length: bytes.length, sha256: sha256(bytes), chunks: [] };
  }
});

const preflightedCopies = new WeakMap();
const RUNNER_COPY_CORPUS_ID = /^journal-copy-[0-9a-f]{32}$/u;

function rebindGraph(bundle, caseId, corpusId) {
  const rebind = (record) => ({ ...record, case_id: caseId, corpus_id: corpusId });
  return { ...bundle.graph, case_id: caseId, corpus_id: corpusId, nodes: bundle.graph.nodes.map(rebind), edges: bundle.graph.edges.map(rebind) };
}

function buildCopyGraph({ corpusStore, graph, bundle, shardTargetBytes }) {
  return persistGraphGeneration({ corpusStore, graph, sourceRepresentations: bundle.source_representations,
    permittedUses: bundle.source.permitted_uses.filter((use) => COPY_USES.includes(use)), shardTargetBytes,
    extraIndexes: Object.fromEntries(Object.entries(bundle.extra_indexes).map(([name, entries]) => [name, new Map(entries)])),
    indexRepresentations: bundle.index_representations });
}

async function dryRunCopyGraph(bundle, graph) {
  try {
    await buildCopyGraph({ corpusStore: keepsNothing, graph, bundle, shardTargetBytes: COPY_SHARD_BYTES });
    return COPY_SHARD_BYTES;
  } catch (error) {
    if (!TOO_LARGE_FOR_A_SHARD.has(error?.code)) throw error;
    await buildCopyGraph({ corpusStore: keepsNothing, graph, bundle });
    return undefined;
  }
}

// The parser checks the actual recipient case. Its corpus ID later comes from a
// keyed fingerprint (or an existing legacy ID), both the same shape and width as
// the ID used here. Rebinding changes only case and corpus fields, never record IDs.
export function dryRunJournalCopy(bundle, caseId) {
  return dryRunCopyGraph(bundle, rebindGraph(bundle, caseId, journalCopyCorpusId(bundle)));
}

export async function preflightServerJournalCopy({ inputBytes, caseId, signal, commitHandoff }) {
  const { runSealedCopyPreflight } = await import("./parsers/sealed-copy-preflight.mjs");
  const { bundle, shardTargetBytes } = await runSealedCopyPreflight({ inputBytes, caseId, signal, commitHandoff });
  // Only the import/access boundary keeps the validated journal body. Callers
  // get the small identity needed to reserve the source and derive the corpus ID.
  const identity = Object.freeze({ source: Object.freeze(bundle.source), exported_at: bundle.exported_at, content_sha256: bundle.content_sha256 });
  preflightedCopies.set(identity, { bundle, caseId, shardTargetBytes });
  return identity;
}

// The import half, on the laptop, into the client's runner case: the bundle checked whole before anything is written (its graph, and
// its generation built once into a store that keeps nothing), the graph rebuilt under that case and the copy's own corpus with the
// generation's own indexes, published for session use, then every usable passage's quotation checked against the stored bytes by the
// session-use reader (which resolves no deleted or revoked one), and every stored record (those included), source text and index of its
// builder compared with the export's. The caller holds the vault (the runner stopped) and a one-time grant with write and the archive,
// organize_search and session_use purposes the store asks, for that case alone. A copy already imported (the same corpus, published with
// the same generation) is checked again rather than written twice; one an earlier import left unpublished is refused.
// The page gives its staging reference an import-specific identity so it can discard a stopped attempt.
export async function importJournalCopy({ caseAccessService, caseId, corpusId, authContext, bundle, check = () => {}, stagingManifest = "manifest:staging" }) {
  check();
  if (!ID.test(corpusId)) invalid("JOURNAL_COPY_INVALID");
  const prepared = preflightedCopies.get(bundle);
  if (prepared) {
    if (prepared.caseId !== caseId || !RUNNER_COPY_CORPUS_ID.test(corpusId)) invalid("JOURNAL_COPY_INVALID");
    bundle = prepared.bundle;
  } else validateJournalCopyBundle(bundle);
  const graph = rebindGraph(bundle, caseId, corpusId);
  if (!prepared) validateJournalGraph(graph, bundle.source_representations);
  const readAccess = { requiredScope: "case:read", requiredPurpose: "session_use" };
  let existing = null;
  try { existing = (await caseAccessService.inspectJournalCorpus(caseId, corpusId, readAccess, authContext)).reference; }
  catch (error) { if (error?.code !== "PRIVATE_CASE_NOT_FOUND") throw error; }
  if (existing && existing.active_generation !== graph.generation) invalid("JOURNAL_COPY_PARTLY_IMPORTED", "An earlier import of this copy stopped before publishing it; export a new copy.");
  if (!existing) {
    const shardTargetBytes = prepared ? prepared.shardTargetBytes : await dryRunCopyGraph(bundle, graph);
    await caseAccessService.createJournalCorpus(caseId, { corpusId, manifestObjectId: stagingManifest }, authContext);
    let persisted;
    await caseAccessService.withJournalCorpus(caseId, corpusId, { requiredScope: "case:write", requiredPurpose: "archive" }, async ({ corpusStore }) => {
      persisted = await buildCopyGraph({ corpusStore, graph, bundle, shardTargetBytes });
    }, authContext);
    await caseAccessService.publishJournalGeneration(caseId, { corpusId, generation: graph.generation, manifestObjectId: persisted.manifest_object_id }, authContext);
  }
  const passageIds = graph.nodes.filter((node) => node.kind === "passage" && isActive(node)).map((node) => node.id);
  const expected = new Map([...graph.nodes, ...graph.edges].map((record) => [record.id, JSON.stringify(record)]));
  return caseAccessService.withJournalCorpus(caseId, corpusId, readAccess, async ({ corpusStore, cursorSecret, reference }) => {
    const reader = await openPrivateJournalGraph({ corpusStore, cursorSecret, caseId, corpusId, generation: reference.active_generation,
      manifestObjectId: reference.manifest_object_id, visibilityEpoch: reference.visibility_epoch, purpose: "session_use" });
    try {
      for (let start = 0; start < passageIds.length; start += EVIDENCE_BATCH) {
        check();
        await reader.resolveEvidence(passageIds.slice(start, start + EVIDENCE_BATCH));
      }
    } finally { reader.close(); }
    const manifest = await corpusStore.readJsonObject({ objectId: reference.manifest_object_id });
    const stored = await readRecords(corpusStore, manifest, check);
    if (stored.length !== expected.size || stored.some((record) => expected.get(record.id) !== JSON.stringify(record))) invalid("JOURNAL_COPY_RECORDS_MISMATCH", "The stored copy differs from the export.");
    const texts = await readRepresentations(corpusStore, manifest, check);
    const exported = new Map(Object.entries(bundle.source_representations));
    if (texts.size !== exported.size || [...texts].some(([id, text]) => exported.get(id) !== text)) invalid("JOURNAL_COPY_SOURCE_MISMATCH", "The stored copy differs from the export.");
    const byKey = (left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
    for (const [name, entries] of Object.entries(bundle.extra_indexes)) {
      const kept = [...(await readWholeIndex(corpusStore, manifest.indexes?.[name], check))];
      if (JSON.stringify(kept.sort(byKey)) !== JSON.stringify([...entries].sort(byKey))) invalid("JOURNAL_COPY_INDEX_MISMATCH", "The stored copy differs from the export.");
    }
    return { generation: reference.active_generation, manifest_object_id: reference.manifest_object_id, visibility_epoch: reference.visibility_epoch,
      corpus_id: corpusId, passages_verified: passageIds.length, records_verified: stored.length };
  }, authContext);
}
