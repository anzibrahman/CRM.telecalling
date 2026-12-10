import { createHash } from "node:crypto"

const limits = { Customer: 300, Company: 300, Address: 2000, address2: 2000, address3: 2000, State: 150, Country: 150, Pincode: 30, Contactperson: 300, ContactNumber: 100, Phone2: 100, Mobilenumber: 100, Emailid: 320, Tallyserialno: 200, Gstno: 30, tin: 50, location: 300 }
export const tallyFields = Object.keys(limits)
const excelSourceFields = Symbol("excelSourceFields")
const enrichedFields = ["State", "Country", "location"]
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
  Object.defineProperty(record, excelSourceFields, {
    value: Object.fromEntries(enrichedFields.map(field => [field, record[field]])),
  })
  return record
}

export const customerPhoneFields = ["ContactNumber", "Phone2", "Mobilenumber"]

export function customerNameIdentity(name, branch) {
  return createHash("sha256").update(JSON.stringify(["excel-name", name, String(branch ?? "")])).digest("hex")
}

export function customerBackfill(record, existing) {
  const supplied = { ...record, ...record[excelSourceFields] }
  return Object.fromEntries(tallyFields.filter(field => field !== "Customer" && supplied[field] &&
    String((field === "Gstno" ? existing.Gstno ?? existing.gstNo : existing[field]) ?? "").trim() === ""
  ).map(field => [field, supplied[field]]))
}

export function tallyCustomerFields(record, job) {
  const { Customer, Tallyserialno, ...details } = record
  return {
    ...details, sourceCompanyId: job.sourceCompanyId, name: Customer,
    Customer,
    ...(job.branch ? { branch: job.branch } : {}),
    ...(job.branchId ? { branchId: job.branchId } : {}),
  }
}

// Pipeline updates fence out writes from older imports, including a stale worker.
// $literal keeps user values beginning with '$' as data.
export function tallyUpsert(record, job, existing, importMatchKey = customerNameIdentity(record.Customer, job.branchId ?? job.branch), accepted) {
  const values = existing ? { ...record } : { ...tallyCustomerFields(record, job), importMatchKey }
  const filter = existing ? { _id: existing._id } : { sourceCompanyId: job.sourceCompanyId, importMatchKey }
  const generation = { $ifNull: ["$syncGeneration", -1] }
  const apply = { $or: [
    { $lt: [generation, job.generation] },
    { $and: [{ $eq: [generation, job.generation] }, { $lte: [{ $ifNull: ["$syncBatch", -1] }, job.nextBatch] }] },
  ] }
  Object.assign(values, { syncGeneration: job.generation, syncBatch: job.nextBatch, lastImportId: job._id })
  if (accepted) values.importBatchRows = { accepted, inserted: !existing }
  const set = Object.fromEntries(Object.entries(values).map(([field, value]) => [field, { $cond: [apply, { $literal: value }, `$${field}`] }]))
  if (existing) {
    for (const field of Object.keys(record)) {
      const current = field === "Gstno" ? { $ifNull: ["$Gstno", "$gstNo", ""] } : { $ifNull: [`$${field}`, ""] }
      set[field].$cond[0] = { $and: [apply, { $eq: [{ $trim: { input: { $toString: current } } }, ""] }] }
    }
  }
  if (record.Tallyserialno && !existing) set.Tallyserialno = { $cond: [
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
