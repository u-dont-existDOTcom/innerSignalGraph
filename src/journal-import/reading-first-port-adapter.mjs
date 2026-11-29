import { createHash } from "node:crypto";
import { ValidationError } from "../core/errors.mjs";
import { buildJournalRolePacket } from "./provider-port.mjs";

// Private-only adapter for authorized provider calls. Every source and result
// remains in the existing protected journal inference/store boundary. Never
// use it to repackage source that a provider previously refused.
const sha = (value) => createHash("sha256").update(value).digest("hex");
const invariant = (ok, code) => { if (!ok) throw new ValidationError(code, { code }); };
const MAX_SOURCE_TEXT = 60_000;
const MAX_SYNTHESIS_INPUT = 42_000;
const MAX_GROUP = 12;
export const RUNNER_PAGE_OBSERVATION_BYTES = 20_000;
const MAX_CHILD_SUMMARY_BYTES = 20_000;
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

export function runnerSynthesisCallUpperBound(pageCount) {
  let calls = 0;
  // A runner packet always fits two bounded items and its routing fields.
  // Greedy packing can leave one singleton at the end of each level.
  for (let items = pageCount; items > 0;) {
    items = Math.ceil(items / 2);
    calls += items;
    if (items === 1) break;
  }
  return calls;
}

function keepPrefix(record, field, limit) {
  const entries = record[field];
  record[field] = [];
  let size = jsonBytes(record);
  for (const entry of entries) {
    size += jsonBytes(entry) + (record[field].length ? 1 : 0);
    if (size > limit) break;
    record[field].push(entry);
  }
}

export function projectPageObservation(item, stored, limit) {
  const observation = {
    page: item.page, evidence_ref: item.private_reference, original_page_sha256: item.source_page_sha256,
    source_specific_understanding: stored.source_specific_understanding, source_findings: stored.source_findings
  };
  if (limit !== null) keepPrefix(observation, "source_findings", limit);
  return observation;
}

function boundChildSummary(child) {
  const { summary, meaningful_changes } = child;
  child.meaningful_changes = [];
  if (jsonBytes(child) > MAX_CHILD_SUMMARY_BYTES) {
    const characters = Array.from(summary);
    let low = 0, high = characters.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      child.summary = characters.slice(0, middle).join("");
      if (jsonBytes(child) <= MAX_CHILD_SUMMARY_BYTES) low = middle;
      else high = middle - 1;
    }
    child.summary = characters.slice(0, low).join("");
  }
  child.meaningful_changes = meaningful_changes;
  keepPrefix(child, "meaningful_changes", MAX_CHILD_SUMMARY_BYTES);
  return child;
}

export function createReadingFirstPortAdapter({
  port, grant, generation, sourceSha256, readEvidence, knownState = null, maxPageObservationBytes = null
}) {
  invariant(port && typeof port.invoke === "function" && typeof port.getCompletion === "function" &&
    typeof readEvidence === "function" && typeof generation === "string" &&
    typeof sourceSha256 === "string" && typeof grant?.purpose === "string",
    "JOURNAL_READING_FIRST_PROVIDER_INVALID");

  const completed = new Map();
  const buildPacket = (role, fields, coreIds, sourceLocators, operationKey) =>
    buildJournalRolePacket(role, {
      protocol_version: "1.0",
      output_schema_id: role === "source_reader" ? "source-reading-result" : "source-synthesis-result",
      assigned_core_ids: coreIds, source_locators: sourceLocators,
      expected_generation: generation, controller_provenance_tag: operationKey,
      grant_purpose: grant.purpose, ...fields
    });

  async function invoke(role, fields, coreIds, locators, operationKey) {
    const packet = buildPacket(role, fields, coreIds, locators, operationKey);
    const result = await port.invoke({
      role, packet, outputSchema: packet.output_schema_id,
      operationKey, grant
    });
    invariant(result?.receipt?.completion_status === "completed" &&
      result.receipt.target_generation === generation &&
      typeof result.receipt.receipt_id === "string",
      "JOURNAL_READING_FIRST_RECEIPT_NOT_TRUSTED");
    completed.set(operationKey, {
      output: result.output, receipt: result.receipt,
      outputDigest: sha(JSON.stringify(result.output))
    });
    return { ...result, operationKey };
  }
  async function confirm(operationKey, receipt, reportedOutputSha) {
    const remembered = completed.get(operationKey);
    if (!remembered || receipt?.receipt_id !== remembered.receipt.receipt_id) return false;
    const confirmed = await port.getCompletion(operationKey);
    if (confirmed?.status !== "completed" ||
      confirmed.receipt?.receipt_id !== remembered.receipt.receipt_id ||
      confirmed.receipt?.target_generation !== generation ||
      sha(JSON.stringify(confirmed.output)) !== remembered.outputDigest) return false;
    // reportedOutputSha is computed from the private controller-normalized
    // observation; it is not a provider signature by itself.
    return typeof reportedOutputSha === "string" && /^[a-f0-9]{64}$/.test(reportedOutputSha);
  }

  async function reader(request) {
    invariant(request.text.length <= MAX_SOURCE_TEXT,
      "JOURNAL_READING_FIRST_PAGE_TOO_LARGE");
    invariant(request.required_modalities === "text",
      "JOURNAL_READING_FIRST_VISUAL_REVIEW_REQUIRED");
    const workId = "reading-first:page:" + sha(generation+"\0"+sourceSha256+"\0"+request.page);
    const item = await invoke("source_reader", {
      page: request.page, source_page_sha256: request.source_page_sha256,
      text: request.text, required_modalities: "text"
    }, [workId],
    [{ representation_id:"reading-first:page:"+request.page, page:request.page,
      start_byte:0, end_byte:Buffer.byteLength(request.text,"utf8") }],
    workId);
    return {
      observation: item.output,
      provider_receipt: { ...item.receipt, operation_key:item.operationKey }
    };
  }
  async function verifyCompletion({page,input_sha256,provider_receipt,output_sha256}) {
    if (!Number.isSafeInteger(page) || !/^[a-f0-9]{64}$/.test(input_sha256))
      return false;
    const workId="reading-first:page:"+sha(generation+"\0"+sourceSha256+"\0"+page);
    return confirm(workId,provider_receipt,output_sha256);
  }

  let synthesisSequence=0;
  const synthesisReceipts = new Map();
  const finalSynthesisDigests = new Map();
  // Only the trusted adapter can expand reviewed leaf provenance. Provider
  // summaries at higher levels cite bounded child IDs, not an ever-growing
  // array of page references.
  const sealSynthesis = output => {
    finalSynthesisDigests.set(output.provider_receipt.operation_key, sha(JSON.stringify(output)));
    return output;
  };
  const sizeBounded = maxPageObservationBytes !== null;
  const synthContent = (observations, prior_summaries, scope) => ({
    observations, prior_summaries, known_state: knownState ?? {}, review_scope: scope
  });
  const synthPacketBytes = (content) => jsonBytes(buildPacket("source_synthesizer", content,
    ["synthesis:" + content.review_scope], [], "reading-first:synth:" + "0".repeat(64)));

  function boundedBatches(records, scopePrefix) {
    const groups = [];
    let group = [];
    const room = () => MAX_SYNTHESIS_INPUT - synthPacketBytes(synthContent([], [], scopePrefix + groups.length));
    let remaining = room();
    for (const item of records) {
      const size = jsonBytes(item);
      if (group.length && (group.length === MAX_GROUP || size + 1 > remaining)) {
        groups.push(group);
        group = [];
        remaining = room();
      }
      invariant(size <= remaining, "JOURNAL_READING_FIRST_SYNTHESIS_PACKET_TOO_LARGE");
      remaining -= size + (group.length ? 1 : 0);
      group.push(item);
    }
    if (group.length) groups.push(group);
    return groups;
  }

  async function synthCall({observations,prior_summaries,scope,allowedRefs,validChangeRefs=allowedRefs}) {
    const content = synthContent(observations, prior_summaries, scope);
    invariant((sizeBounded ? synthPacketBytes(content) : jsonBytes(content)) <= MAX_SYNTHESIS_INPUT,
      "JOURNAL_READING_FIRST_SYNTHESIS_PACKET_TOO_LARGE");
    const workId="reading-first:synth:"+sha(generation+"\0"+scope+"\0"+
      synthesisSequence+++"\0"+sha(JSON.stringify(content)));
    const item=await invoke("source_synthesizer",content,
      ["synthesis:"+scope],[],workId);
    const output=item.output;
    invariant(output?.schema_version === "1.0" &&
      output.known_vs_new_reconciled === true &&
      output.longitudinal_counterexamples_checked === true &&
      Array.isArray(output.source_evidence_refs) &&
      output.source_evidence_refs.length === allowedRefs.size &&
      new Set(output.source_evidence_refs).size === allowedRefs.size &&
      output.source_evidence_refs.every(ref => allowedRefs.has(ref)) &&
      Array.isArray(output.meaningful_changes) &&
      output.meaningful_changes.every(c =>
        Array.isArray(c.evidence_refs) && c.evidence_refs.every(ref => validChangeRefs.has(ref))),
      "JOURNAL_READING_FIRST_SYNTHESIS_SOURCE_INVALID");
    synthesisReceipts.set(workId,{receipt:item.receipt, output_sha256:sha(JSON.stringify(output))});
    return { ...output, provider_receipt:{...item.receipt,operation_key:workId} };
  }
  // The private import retains its existing packet keys so it can replay stored answers.
  // The room an aggregate request really has for its child summaries: the
  // whole limit minus the known state, the scope label and the JSON wrapper.
  // synthCall still checks every complete request against MAX_SYNTHESIS_INPUT.
  function aggregateRoom(level) {
    return MAX_SYNTHESIS_INPUT - Buffer.byteLength(JSON.stringify({
      observations:[],prior_summaries:[],known_state:knownState??{},
      review_scope:"chronological_aggregate:"+level+":"+Number.MAX_SAFE_INTEGER}),"utf8");
  }
  function batches(records,limit=MAX_SYNTHESIS_INPUT/2) {
    const grouped=[];let group=[],bytes=0;
    for(const v of records){
      const size=Buffer.byteLength(JSON.stringify(v),"utf8")+128;
      invariant(size<=MAX_SYNTHESIS_INPUT,
        "JOURNAL_READING_FIRST_SYNTHESIS_PACKET_TOO_LARGE");
      if(group.length && (group.length>=MAX_GROUP || bytes+size>limit)){
        grouped.push(group);group=[];bytes=0;
      }
      group.push(v);bytes+=size;
    }
    if(group.length)grouped.push(group);
    return grouped;
  }
  async function synthesize({persisted_source_evidence,unresolved}) {
    if(persisted_source_evidence.length === 0){
      return { schema_version:"1.0",
        provisional_longitudinal_summary:"No original-source text was available for analysis.",
        source_evidence_refs:[], known_vs_new_reconciled:true,
        longitudinal_counterexamples_checked:true,meaningful_changes:[],
        provider_receipt:{special_status:"all_pending_verified",unresolved_count:unresolved.length} };
    }
    const items=[];
    for(const item of persisted_source_evidence){
      const stored=await readEvidence(item.private_reference);
      invariant(stored?.source_page_sha256===item.source_page_sha256 &&
        stored?.page===item.page && stored?.observation &&
        sha(JSON.stringify(stored.observation))===item.observation_sha256,
        "JOURNAL_READING_FIRST_SOURCE_PERSISTENCE_FAILED");
      items.push(projectPageObservation(item, stored.observation, maxPageObservationBytes));
    }
    const allowedRefs=new Set(items.map(x=>x.evidence_ref));
    const chunks=sizeBounded ? boundedBatches(items, "chronological_batch:") : batches(items);
    const outputs=[];
    for(const [i,group] of chunks.entries()){
      outputs.push(await synthCall({observations:group,prior_summaries:[],
        scope:"chronological_batch:"+i,allowedRefs:new Set(group.map(v=>v.evidence_ref))}));
    }
    if(outputs.length===1) return sealSynthesis(outputs[0]);

    // Keep complete original-page coverage in controller memory; provider
    // aggregation packets carry one compact, generation-bound reference for
    // each *verified child summary*. Neither batching nor the model is
    // allowed to delete an input child. Expand the lineage only after the
    // final provider completion has been independently verified.
    const groundedChanges=outputs.flatMap(o=>o.meaningful_changes);
    let level=0,current=outputs.map((o,i)=>({
      batch:i,summary:o.provisional_longitudinal_summary,
      original_refs:o.source_evidence_refs,
      meaningful_changes:o.meaningful_changes,
      provider_receipt:o.provider_receipt
    }));
    while(current.length>1){
      const packetItems=current.map((entry,i)=>({
        batch:i,summary:entry.summary,
        source_evidence_refs:["reading-first:synthesis:"+
          sha(generation+"\\0"+sourceSha256+"\\0"+level+"\\0"+i+"\\0"+
            entry.provider_receipt.receipt_id)],
        meaningful_changes:entry.meaningful_changes
      }));
      // The half-size grouping stays first, so every level that already made
      // progress keeps exactly the same requests (and their stored answers).
      // Only when it cannot combine any two summaries does the level use the
      // room an aggregate request really has.
      let groups;
      if (sizeBounded) {
        groups = boundedBatches(packetItems.map(boundChildSummary), "chronological_aggregate:" + level + ":");
      } else {
        groups = batches(packetItems);
        if (groups.length >= current.length) groups = batches(packetItems, aggregateRoom(level));
      }
      invariant(groups.length<current.length,
        "JOURNAL_READING_FIRST_SYNTHESIS_NONPROGRESS");
      const next=[];
      for(const [i,group] of groups.entries()){
        const children=group.map(packet=>current[packet.batch]);
        const childRefs=new Set(group.map(v=>v.source_evidence_refs[0]));
        const originals=new Set(children.flatMap(v=>v.original_refs));
        const sourceChangeRefs=new Set(group.flatMap(v=>
          v.meaningful_changes.flatMap(c=>c.evidence_refs)).filter(ref=>originals.has(ref)));
        const result=await synthCall({observations:[],prior_summaries:group,
          scope:"chronological_aggregate:"+level+":"+i,allowedRefs:childRefs,
          validChangeRefs:new Set([...childRefs,...sourceChangeRefs])});
        // Child-summary IDs prove aggregate coverage but are not original
        // source anchors. Only changes citing supplied original pages can
        // become source-grounded downstream observations.
        const grounded=result.meaningful_changes.filter(c=>
          c.evidence_refs.every(ref=>sourceChangeRefs.has(ref)));
        groundedChanges.push(...grounded);
        next.push({batch:i,summary:result.provisional_longitudinal_summary,
          original_refs:[...originals],
          meaningful_changes:grounded,
          provider_receipt:result.provider_receipt
        });
      }
      current=next;
      level++;
      invariant(level<=20,"JOURNAL_READING_FIRST_SYNTHESIS_DEPTH_EXCEEDED");
    }
    const originalRefs=items.map(item=>item.evidence_ref);
    invariant(current[0].original_refs.length===allowedRefs.size &&
      current[0].original_refs.every(ref=>allowedRefs.has(ref)),
      "JOURNAL_READING_FIRST_SYNTHESIS_SOURCE_INVALID");
    // Retain leaf source-linked findings, including ones that a higher-level
    // model omits. These are provisional observations, not original quotes.
    return sealSynthesis({schema_version:"1.0",
      provisional_longitudinal_summary:current[0].summary,
      source_evidence_refs:originalRefs,
      known_vs_new_reconciled:true,longitudinal_counterexamples_checked:true,
      meaningful_changes:groundedChanges,
      provider_receipt:current[0].provider_receipt});
  }
  async function verifySynthesis({provider_receipt,output_sha256}){
    if(provider_receipt?.special_status==="all_pending_verified") return true;
    const workId=provider_receipt?.operation_key;
    const record=synthesisReceipts.get(workId);
    return record?.receipt.receipt_id===provider_receipt?.receipt_id &&
      finalSynthesisDigests.get(workId)===output_sha256 &&
      (await confirm(workId,provider_receipt,record.output_sha256));
  }
  return Object.freeze({reader,verifyCompletion,synthesize,verifySynthesis});
}
