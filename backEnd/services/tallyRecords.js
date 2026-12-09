import { createHash } from "node:crypto"

const limits = { Customer: 300, Company: 300, Address: 2000, address2: 2000, address3: 2000, State: 150, Country: 150, Pincode: 30, Contactperson: 300, ContactNumber: 100, Phone2: 100, Mobilenumber: 100, Emailid: 320, Tallyserialno: 200, Gstno: 30, tin: 50, location: 300 }
export const tallyFields = Object.keys(limits)
const contactTextFields = new Set(["Emailid", "ContactNumber", "Phone2", "Mobilenumber"])
const aliases = {
  name: "Customer", address1: "Address", pin: "Pincode", email: "Emailid",
  contact: "Contactperson", phone1: "ContactNumber", phone2: "Phone2", mobile: "Mobilenumber",
  state: "State", country: "Country",
}

export function normalizeTallyRecord(input, line) {
  const fail = message => { throw Object.assign(new Error(`Line ${line}: ${message}`), { status: 422 }) }
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("expected an object")
  const record = Object.fromEntries(tallyFields.map(field => [field, ""]))
  const supplied = new Set()
  for (const [key, value] of Object.entries(input)) {
    const field = Object.hasOwn(aliases, key) ? aliases[key] : key
    if (!Object.hasOwn(limits, field)) fail(`unsupported field ${key.slice(0, 60)}`)
    if (supplied.has(field)) fail(`provide only one value for ${field}`)
    supplied.add(field)
    if (contactTextFields.has(field)) {
      record[field] = typeof value === "object" && value !== null
        ? JSON.stringify(value)
        : String(value ?? "").trim()
      continue
    }
    if (typeof value !== "string") fail(`${key} must be a string`)
    record[field] = value.trim()
    if (record[field].length > limits[field]) fail(`${key} exceeds ${limits[field]} characters`)
  }
  if (!record.Customer) fail("Customer is required for matching existing customers")
  return record
}

export function tallyIdentity(record, branch) {
  return createHash("sha256").update(JSON.stringify([
    record.Customer, record.Mobilenumber ?? "", record.Contactperson ?? "", String(branch ?? ""),
  ])).digest("hex")
}

export const excelPhoneFields = ["ContactNumber", "Phone2", "Mobilenumber"]

export function excelCustomerIdentity(record, branch) {
  return createHash("sha256").update(JSON.stringify([
    "excel", record.name || record.Customer, (record.Gstno || record.gstNo || "").trim().toUpperCase(),
    String(branch ?? ""),
  ])).digest("hex")
}

export function tallyCustomerFields(record, job) {
  const { Customer, Tallyserialno, ...details } = record
  const importMatchKey = tallyIdentity(record, job.branchId ?? job.branch)
  const values = {
    ...details, sourceCompanyId: job.sourceCompanyId, importMatchKey, name: Customer,
    Customer,
    ...(job.branch ? { branch: job.branch } : {}),
    ...(job.branchId ? { branchId: job.branchId } : {}),
  }
  return { importMatchKey, values }
}

// Pipeline updates fence out writes from older imports, including a stale worker.
// $literal keeps user values beginning with '$' as data.
export function tallyUpsert(record, job, existing, excelKey) {
  const { importMatchKey: tallyKey, values: customerValues } = tallyCustomerFields(record, job)
  const importMatchKey = excelKey ?? tallyKey
  const values = excelKey && existing
    ? Object.fromEntries(excelPhoneFields.map(field => [field, record[field]]))
    : { ...customerValues, importMatchKey }
  const filter = existing ? { _id: existing._id } : { sourceCompanyId: job.sourceCompanyId, importMatchKey }
  const generation = { $ifNull: ["$syncGeneration", -1] }
  const apply = { $or: [
    { $lt: [generation, job.generation] },
    { $and: [{ $eq: [generation, job.generation] }, { $lte: [{ $ifNull: ["$syncBatch", -1] }, job.nextBatch] }] },
  ] }
  Object.assign(values, { syncGeneration: job.generation, syncBatch: job.nextBatch, lastImportId: job._id })
  const set = Object.fromEntries(Object.entries(values).map(([field, value]) => [field, { $cond: [apply, { $literal: value }, `$${field}`] }]))
  if (record.Tallyserialno && !(excelKey && existing)) set.Tallyserialno = { $cond: [
    { $and: [apply, { $eq: [{ $ifNull: ["$Tallyserialno", ""] }, ""] }] },
    { $literal: record.Tallyserialno },
    "$Tallyserialno",
  ] }
  set.createdAt = { $ifNull: ["$createdAt", "$$NOW"] }
  set.updatedAt = { $cond: [apply, "$$NOW", "$updatedAt"] }
  return { updateOne: {
    filter,
    update: [{ $set: set }], upsert: !existing, timestamps: false,
  } }
}
