import { randomUUID } from "node:crypto"
import Customer from "../model/secondaryUser/tallyCustomerSchema.js"
import { TallyBatch, TallyImport } from "../model/tallyImportSchema.js"
import { ensureTallyIndexes } from "./tallyImportService.js"
import { tallyIdentity, tallyUpsert, tallyFields, normalizeTallyRecord } from "./tallyRecords.js"

const LEASE_MS = 5 * 60000
const duplicateReason = "Duplicate data: customer name, mobile number, contact person, and branch match."
const rowWriteReasons = new Map([
  [11000, "Conflicts with an existing customer under a database uniqueness rule. Check the matching customer details before retrying."],
  [121, "The database rejected this customer's details under a validation rule."],
])

async function findExistingCustomers(groups, job, branch) {
  const names = [...new Set([...groups.values()].map(({ record }) => record.Customer))]
  const branchScope = job.branchId
    ? [{ branchId: job.branchId }, { branchId: null, branch: job.branch }]
    : [{ branchId: null, branch: job.branch ?? null }]
  const customers = await Customer.collection.find({
    sourceCompanyId: job.sourceCompanyId,
    $or: [
      { importMatchKey: { $in: [...groups.keys()] } },
      { importMatchKey: { $exists: false }, $and: [
        { $or: branchScope },
        { $or: [{ name: { $in: names } }, { Customer: { $in: names } }] },
      ] },
    ],
  }).sort({ _id: 1 }).toArray()
  const existing = new Map()
  for (const customer of customers) {
    const key = customer.importMatchKey ?? tallyIdentity({
      ...customer, Customer: customer.name || customer.Customer,
    }, branch)
    if (customer.importMatchKey || !existing.has(key)) existing.set(key, customer)
  }
  return existing
}

export async function saveImportBatch(batch, records, job) {
  const groups = new Map()
  const branch = job.branchId ?? job.branch
  for (const [index, record] of records.entries()) {
    const key = tallyIdentity(record, branch)
    const group = groups.get(key) ?? { record, rows: [] }
    if (batch.excelRows) {
      const row = { ...batch.excelRows[index], record }
      if (!group.primary || (!group.primary.record.Tallyserialno && record.Tallyserialno)) group.primary = row
      group.rows.push(row)
    } else {
      group.record = { ...record, Tallyserialno: record.Tallyserialno || group.record.Tallyserialno }
    }
    groups.set(key, group)
  }
  const existingCustomers = await findExistingCustomers(groups, job, branch)
  const entries = []
  const skipped = []
  for (const [key, group] of groups) {
    const existing = existingCustomers.get(key)
    if (!batch.excelRows) {
      entries.push({ ...group, existing })
      continue
    }
    const record = group.primary.record
    const replay = existing?.syncGeneration === job.generation && existing.syncBatch === job.nextBatch
    const fillSerial = Boolean(existing && !existing.Tallyserialno && record.Tallyserialno)
    const save = !existing || replay || fillSerial
    if (save) entries.push({ record, rows: [group.primary], existing, serialOnly: Boolean(existing) })
    for (const row of group.rows) {
      if (save && row === group.primary) continue
      skipped.push({ ...row, customer: row.record.Customer, reason: duplicateReason })
    }
  }
  try {
    if (entries.length) {
      await Customer.bulkWrite(entries.map(({ record, existing, serialOnly }) => tallyUpsert(record, job, existing, serialOnly)), { ordered: false, strict: false })
    }
  } catch (error) {
    const errors = error.writeErrors
    if (batch.excelRows?.length !== records.length ||
        error.result?.getWriteConcernError?.() || !Array.isArray(errors) || !errors.length ||
        errors.some(write => !entries[write.index] || !rowWriteReasons.has(write.code))) throw error

    skipped.push(...errors.flatMap(write => {
      const { record, rows } = entries[write.index]
      return rows.map(row => ({
        ...row,
        customer: record.Customer,
        reason: rowWriteReasons.get(write.code),
      }))
    }))
  }
  return skipped.map(({ row, customer, reason, values }) => ({ row, customer, reason, values, duplicate: reason === duplicateReason }))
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
