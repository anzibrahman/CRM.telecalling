import { randomUUID } from "node:crypto"
import Customer from "../model/secondaryUser/tallyCustomerSchema.js"
import RegisteredCustomer from "../model/secondaryUser/customerSchema.js"
import { TallyBatch, TallyImport } from "../model/tallyImportSchema.js"
import { ensureTallyIndexes } from "./tallyImportService.js"
import { excelCustomerIdentity, excelPhoneFields, tallyIdentity, tallyUpsert, tallyFields, normalizeTallyRecord } from "./tallyRecords.js"

const LEASE_MS = 5 * 60000
const duplicateReason = "Duplicate data: customer name, GSTIN, Phone 1, Phone 2, and Mobile number match."
const registeredDuplicateReason = "Already exists in Customers"
const missingContactReason = "No phone number or GSTIN provided"
const ambiguousReason = "Multiple customers have this name and GSTIN in the selected branch."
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
      { $and: [
        { $or: branchScope },
        { $or: [{ name: { $in: names } }, { Customer: { $in: names } }] },
      ] },
    ],
  }).sort({ _id: 1 }).toArray()
  const existing = new Map()
  for (const customer of customers) {
    if (groups.has(customer.importMatchKey)) {
      existing.set(customer.importMatchKey, customer)
      continue
    }
    if (customer.importMatchKey && customer.importMatchKey !== excelCustomerIdentity(customer, branch)) continue
    const key = tallyIdentity({ ...customer, Customer: customer.name || customer.Customer }, branch)
    if (groups.has(key) && !existing.has(key)) existing.set(key, customer)
  }
  return existing
}

async function findExcelCustomers(records, job, branch) {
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
    const key = excelCustomerIdentity(customer, branch)
    const group = matches.get(key) ?? []
    group.push(customer)
    matches.set(key, group)
  }
  return matches
}

const customerMobilePair = (name, mobile) => JSON.stringify([name, mobile])
const hasExcelContact = record => Boolean(record.Gstno || excelPhoneFields.some(field => record[field]))

async function findRegisteredDuplicates(records) {
  const mobiles = [...new Set(records.map(record => record.Mobilenumber).filter(Boolean))]
  if (!mobiles.length) return new Set()
  const customers = await RegisteredCustomer.find({ mobile: { $in: mobiles } })
    .select({ _id: 0, customerName: 1, mobile: 1 }).lean()
  return new Set(customers.map(({ customerName, mobile }) => customerMobilePair(customerName, mobile)))
}

export async function saveImportBatch(batch, records, job) {
  const groups = new Map()
  const branch = job.branchId ?? job.branch
  const isExcel = Boolean(batch.excelRows)
  const registeredDuplicates = isExcel ? await findRegisteredDuplicates(records) : null
  const isRegistered = record => registeredDuplicates.has(customerMobilePair(record.Customer, record.Mobilenumber))
  const excelCustomers = isExcel
    ? await findExcelCustomers(records.filter(record => hasExcelContact(record) && !isRegistered(record)), job, branch)
    : null
  const skipped = []
  for (const [index, record] of records.entries()) {
    if (isExcel) {
      const reason = !hasExcelContact(record) ? missingContactReason : isRegistered(record) ? registeredDuplicateReason : null
      if (reason) {
        skipped.push({ ...batch.excelRows[index], customer: record.Customer, reason })
        continue
      }
    }
    const key = isExcel ? excelCustomerIdentity(record, branch) : tallyIdentity(record, branch)
    const group = groups.get(key) ?? { record: { ...record }, rows: [] }
    if (isExcel) {
      const matches = excelCustomers.get(key) ?? []
      const row = { ...batch.excelRows[index], customer: record.Customer }
      const previous = groups.has(key) ? group.record : matches[0]
      const duplicate = previous && excelPhoneFields.every(field => (previous[field] ?? "") === record[field])
      if (matches.length > 1 || duplicate) {
        skipped.push({ ...row, reason: matches.length > 1 ? ambiguousReason : duplicateReason })
        continue
      }
      for (const field of excelPhoneFields) group.record[field] = record[field]
      group.rows.push(row)
      group.existing = matches[0]
      group.excelKey = key
    } else {
      group.record = { ...record, Tallyserialno: record.Tallyserialno || group.record.Tallyserialno }
    }
    groups.set(key, group)
  }
  const existingCustomers = isExcel ? null : await findExistingCustomers(groups, job, branch)
  const entries = [...groups].map(([key, group]) =>
    isExcel ? group : { ...group, existing: existingCustomers.get(key) })
  try {
    if (entries.length) {
      await Customer.bulkWrite(entries.map(({ record, existing, excelKey }) => tallyUpsert(record, job, existing, excelKey)), { ordered: false, strict: false })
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
