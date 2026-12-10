import { randomUUID } from "node:crypto"
import Customer from "../model/secondaryUser/tallyCustomerSchema.js"
import RegisteredCustomer from "../model/secondaryUser/customerSchema.js"
import { TallyBatch, TallyImport } from "../model/tallyImportSchema.js"
import { ensureTallyIndexes } from "./tallyImportService.js"
import { customerBackfill, customerNameIdentity, customerPhoneFields, tallyUpsert, tallyFields, normalizeTallyRecord } from "./tallyRecords.js"

const LEASE_MS = 5 * 60000
const duplicateReason = "Duplicate data: a customer with this name has no blank fields that this row can fill."
const registeredDuplicateReason = "Already exists in Customers"
const missingContactReason = "No phone number or GSTIN provided"
const ambiguousReason = "Multiple customers have this name in the selected branch."
const rowWriteReasons = new Map([
  [11000, "Conflicts with an existing customer under a database uniqueness rule. Check the matching customer details before retrying."],
  [121, "The database rejected this customer's details under a validation rule."],
])

async function findCustomersByName(records, job) {
  if (!records.length) return new Map()
  const names = [...new Set(records.map(record => record.Customer))]
  const customers = await Customer.collection.find({
    sourceCompanyId: job.sourceCompanyId,
    $and: [
      { $or: job.branchId ? [{ branchId: job.branchId }, { branchId: null, branch: job.branch }] : [{ branchId: null, branch: job.branch ?? null }] },
      { $or: [{ name: { $in: names } }, { Customer: { $in: names } }] },
    ],
  }).toArray()
  const matches = new Map()
  for (const customer of customers) {
    const key = customer.name || customer.Customer
    const group = matches.get(key) ?? []
    group.push(customer)
    matches.set(key, group)
  }
  return matches
}

const hasImportContact = record => Boolean(record.Gstno || customerPhoneFields.some(field => record[field]))

async function findRegisteredDuplicates(records) {
  const names = [...new Set(records.map(record => record.Customer))]
  if (!names.length) return new Set()
  const matchingNames = await RegisteredCustomer.distinct("customerName", { customerName: { $in: names } })
  return new Set(matchingNames)
}

export async function saveImportBatch(batch, records, job) {
  const groups = new Map()
  const branch = job.branchId ?? job.branch
  const registeredDuplicates = await findRegisteredDuplicates(records)
  const customers = await findCustomersByName(records.filter(record => !registeredDuplicates.has(record.Customer)), job)
  const skipped = []
  for (const [index, record] of records.entries()) {
    const row = { ...batch.excelRows?.[index], customer: record.Customer }
    const matches = customers.get(record.Customer) ?? []
    const existing = matches[0]
    const key = customerNameIdentity(record.Customer, branch)
    const pending = groups.get(key)
    const replay = !batch.excelRows && existing?.syncGeneration === job.generation && existing.syncBatch === job.nextBatch
      ? existing.importBatchRows : undefined
    // A prior attempt may have written this customer before its batch was checkpointed.
    if (replay?.accepted.includes(index)) continue

    const previous = existing ? { ...existing, ...pending?.record } : pending?.record
    const backfill = previous && !replay ? customerBackfill(record, previous) : null
    let reason
    if (registeredDuplicates.has(record.Customer)) reason = registeredDuplicateReason
    else if (matches.length > 1) reason = ambiguousReason
    else if ((!previous || (replay?.inserted && index < replay.accepted[0])) && !hasImportContact(record)) reason = missingContactReason
    else if (previous && !Object.keys(backfill ?? {}).length) reason = duplicateReason
    if (reason) {
      skipped.push({ ...row, reason })
      continue
    }

    const group = pending ?? { record: { ...record }, rows: [], accepted: [], existing, key }
    if (previous) group.record = { ...pending?.record, ...backfill }
    group.rows.push(row)
    group.accepted.push(index)
    groups.set(key, group)
  }
  const entries = [...groups.values()]
  try {
    if (entries.length) {
      await Customer.bulkWrite(entries.map(({ record, existing, key, accepted }) =>
        tallyUpsert(record, job, existing, key, batch.excelRows ? undefined : accepted)), { ordered: false, strict: false })
    }
  } catch (error) {
    const errors = error.writeErrors
    if (!batch.excelRows || error.result?.getWriteConcernError?.() || !Array.isArray(errors) || !errors.length ||
        errors.some(write => !entries[write.index] || !rowWriteReasons.has(write.code))) throw error

    skipped.push(...errors.flatMap(write => {
      const { rows } = entries[write.index]
      return rows.map(row => ({
        ...row,
        reason: rowWriteReasons.get(write.code),
      }))
    }))
  }
  return skipped.map(({ row, customer, reason, values }) => ({
    row, customer, reason, values,
    duplicate: reason === duplicateReason || reason === registeredDuplicateReason,
  }))
}

export async function processNextTallyImport() {
  await ensureTallyIndexes()
  // Interrupted uploads are never processed. Release their active slot.
  await TallyImport.updateMany({ status: "uploading", heartbeatAt: { $lt: new Date(Date.now() - 30 * 60000) } }, {
    $set: { status: "failed", active: false, error: "Upload interrupted or idle for 30 minutes; resend with a new key." },
  })
  const leaseToken = randomUUID()
  const job = await TallyImport.findOneAndUpdate({ $or: [
    { status: "queued" }, { status: "processing", leaseUntil: { $lt: new Date() } },
  ] }, { $set: { status: "processing", leaseToken, leaseUntil: new Date(Date.now() + LEASE_MS) }, $inc: { attempts: 1 } }, { sort: { createdAt: 1 }, new: true }).lean()
  if (!job) return false
  const owned = { _id: job._id, status: "processing", leaseToken }
  try {
    if (job.attempts > 5) throw new Error("retry-limit")
    while (job.nextBatch < job.batchCount) {
      const renewed = await TallyImport.updateOne(owned, { $set: { leaseUntil: new Date(Date.now() + LEASE_MS) } })
      if (!renewed.matchedCount) return true
      const batch = await TallyBatch.findOne({ jobId: job._id, sequence: job.nextBatch }).lean()
      if (!batch) throw new Error("missing-batch")
      // Project agreed fields to support batches staged by the older importer.
      const normalized = batch.records.map((record, index) => normalizeTallyRecord(
        Object.fromEntries(tallyFields.map(field => [field, record[field] ?? (field === "Gstno" ? record.gstNo : undefined) ?? ""])), index + 1
      ))
      // Explicit validation happened before durable acceptance. Pipeline writes do
      // not depend on Mongoose save hooks or implicit update validators.
      const skipped = await saveImportBatch(batch, normalized, job)
      const checkpoint = await TallyImport.updateOne({ ...owned, nextBatch: job.nextBatch }, {
        $inc: { nextBatch: 1, processed: batch.records.length - skipped.length, total: -skipped.length, skipped: skipped.length,
          duplicateSkipped: skipped.filter(row => row.duplicate).length },
        $set: { leaseUntil: new Date(Date.now() + LEASE_MS) },
      })
      if (!checkpoint.matchedCount) return true
      job.nextBatch++
    }
    await TallyImport.updateOne(owned, { $set: { status: "completed", active: false }, $unset: { error: 1, leaseToken: 1, leaseUntil: 1 } })
  } catch (error) {
    const missingBatch = error.message === "missing-batch"
    const terminal = job.attempts >= 5 || missingBatch
    const code = error.code || error.name
    let message = "Temporary processing failure; retrying automatically."
    if (terminal) {
      if (missingBatch) message = "The staged import batch is missing. Submit the file or payload again."
      else if (code === 11000) message = "A database uniqueness rule blocked the customer save (11000). Check the Tally customer indexes before retrying."
      else if (error.status === 422) message = "The worker rejected a staged customer row. Check that the API and worker are running the same version."
      else message = `The worker could not save this import (${code}). Check the worker log for this job before retrying.`
    }
    await TallyImport.updateOne(owned, { $set: {
      status: terminal ? "failed" : "queued", active: !terminal,
      error: message,
    }, $unset: { leaseToken: 1, leaseUntil: 1 } })
    console.error("Tally worker batch failed", { jobId: String(job._id), batch: job.nextBatch, attempt: job.attempts, code })
  }
  return true
}

// Separate process: no per-request tasks or unbounded Promise.all.
export function startTallyWorker() {
  let timer, stopped = false
  const tick = async () => {
    let busy = false
    try { busy = await processNextTallyImport() }
    catch (error) { console.error("Tally worker unavailable", { code: error.code || error.name }) }
    if (!stopped) timer = setTimeout(tick, busy ? 1000 : 5000)
  }
  tick()
  return () => { stopped = true; clearTimeout(timer) }
}
