import express from "express"
import { randomUUID } from "node:crypto"
import mongoose from "mongoose"
import { getPincodeData } from "@optiwari.india/pincode-india"
import authMiddleware from "../middleware/authMiddleware.js"
import models from "../model/auth/authSchema.js"
import Customer from "../model/secondaryUser/tallyCustomerSchema.js"
import CustomerCall, { callOutcomeGroups, callOutcomes, getCallStatus } from "../model/secondaryUser/customerCallSchema.js"
import AssignCustomer, { callQueueScope, latestQueueCall, matchCallQueue } from "../model/secondaryUser/assignCustomerSchema.js"
import { TallyImport } from "../model/tallyImportSchema.js"
import { listExcelImportBranches, publicJob, stageTallyImport } from "../services/tallyImportService.js"
import { saveImportBatch } from "../services/tallyWorker.js"
import { tallyFields } from "../services/tallyRecords.js"
import { INDIA_UTC_OFFSET_MS, TALLY_COMPANY } from "../config/tally.js"

const router = express.Router()
const isId = value => typeof value === "string" && /^[a-f0-9]{24}$/i.test(value)
const isSerial = value => typeof value === "string" && /^\d{1,200}$/.test(value)
const numericSerialCollation = { locale: "en", numericOrdering: true }
const reportBranches = ["Tally", "Marg"]
function matchCallBranch(sourceCompanyId, branch) {
  return [
    { $lookup: {
      from: Customer.collection.name, localField: "customerId", foreignField: "_id",
      pipeline: [{ $match: { sourceCompanyId, branch } }, { $project: { _id: 1 } }],
      as: "branchCustomer",
    } },
    { $match: { "branchCustomer.0": { $exists: true } } },
  ]
}
const callOutcomeFilter = outcome => callOutcomeGroups[outcome]
  ? { outcome: { $in: callOutcomeGroups[outcome] } }
  : { $or: [{ outcome }, { selectedOutcome: outcome }] }
const gstOptions = ["with", "without"]
const gstFields = [
  { Gstno: /\S/ },
  { gstNo: /\S/ },
  { tin: /^\s*\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\s*$/i },
]
const gstFilter = gst => gst === "with" ? { $or: gstFields } : { $nor: gstFields }
router.use(authMiddleware)
const staffReportPermissions = new Map([
  ["/", "CustomerContacts"],
  ["/call-summary", "CustomerCallsSummary"],
  ["/call-summary/details", "CustomerCallsSummary"],
])

router.use(async (req, res, next) => {
  try {
    const userId = req.owner?.userId
    if (!mongoose.isValidObjectId(userId)) {
      return res.status(403).json({ message: "Administrator access is required." })
    }
    // Login resolves users from both collections. Staff registration also
    // supports the Admin role; collection membership alone is not the role.
    const adminAccount = await models.Admin.findById(userId).select("role").lean()
    const account = adminAccount || await models.Staff.findById(userId).select("role permissions").lean()
    if (account?.role !== "Admin") {
      const path = req.path.replace(/\/$/, "").toLowerCase() || "/"
      const permission = req.method === "GET" ? staffReportPermissions.get(path) : undefined
      if (account?.role !== "Staff" || !permission || account.permissions?.[0]?.[permission] !== true) {
        return res.status(403).json({ message: "You do not have access to this report or action." })
      }
    }
    req.tallySourceCompanyId = TALLY_COMPANY
    next()
  } catch { res.status(503).json({ message: "Report service is temporarily unavailable." }) }
})
router.get("/", async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50))
    const filter = {}
    const pageFilter = {}
    const { start, end, rowStart, rowEnd, branch, gst, allocation = "pending" } = req.query
    if (!["pending", "all"].includes(allocation)) return res.status(400).json({ message: "Invalid allocation filter." })
    if (branch !== undefined) {
      if (!reportBranches.includes(branch)) return res.status(400).json({ message: "Invalid branch filter." })
      filter.branch = branch
    }
    const hasRange = start !== undefined || end !== undefined
    const hasRowRange = rowStart !== undefined || rowEnd !== undefined
    const firstRow = Number(rowStart)
    const lastRow = Number(rowEnd)
    if (hasRowRange && (hasRange || !isSerial(rowStart) || !isSerial(rowEnd) ||
        !Number.isSafeInteger(firstRow) || !Number.isSafeInteger(lastRow) || firstRow < 1 || lastRow < firstRow)) {
      return res.status(400).json({ message: "Enter a valid row-number range." })
    }
    const rowRange = hasRowRange ? [{ $skip: firstRow - 1 }, { $limit: lastRow - firstRow + 1 }] : []
    if (hasRange && (!isSerial(start) || !isSerial(end) || BigInt(start) > BigInt(end))) {
      return res.status(400).json({ message: "Enter a valid start and end serial number in ascending order." })
    }
    if (req.query.after) {
      if (typeof req.query.after !== "string" || !/^[a-f0-9]{24}$/i.test(req.query.after)) return res.status(400).json({ message: "Invalid cursor." })
      pageFilter._id = { $gt: new mongoose.Types.ObjectId(req.query.after) }
    }
    if (req.query.serial) {
      if (typeof req.query.serial !== "string" || req.query.serial.length > 200) return res.status(400).json({ message: "Invalid serial number." })
      filter.Tallyserialno = req.query.serial.trim()
    }
    if (hasRange) {
      filter.$and = [{ Tallyserialno: { $regex: /^\d+$/, $gte: start, $lte: end } }]
    }
    if (gst !== undefined) {
      if (!gstOptions.includes(gst)) return res.status(400).json({ message: "Invalid GST filter." })
      filter.$and = [...(filter.$and ?? []), gstFilter(gst)]
    }
    if (req.query.search !== undefined) {
      if (typeof req.query.search !== "string" || req.query.search.length > 100) {
        return res.status(400).json({ message: "Invalid customer search." })
      }
      const query = req.query.search.trim()
      if (query) {
        const pattern = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        filter.$or = ["name", "Customer", "Contactperson", "Mobilenumber", "ContactNumber", "Emailid", "Tallyserialno", "branch"]
          .map(field => ({ [field]: { $regex: pattern, $options: "i" } }))
        const branch = { camet: "Tally", accuanet: "Marg" }[query.toLowerCase()]
        if (typeof branch === "string") filter.$or.push({ branch })
      }
    }
    const projection = Object.fromEntries(tallyFields.map(field => [field, 1]))
    projection.branch = 1
    projection.branchId = 1
    projection.Customer = { $ifNull: ["$name", "$Customer"] }
    // Keep GST visible for rows imported before the agreed field capitalization.
    projection.Gstno = { $ifNull: ["$Gstno", "$gstNo"] }
    const report = Customer.aggregate([
      { $match: { sourceCompanyId: req.tallySourceCompanyId } },
      { $sort: { _id: 1 } },
      { $lookup: {
        from: AssignCustomer.collection.name, localField: "_id", foreignField: "_id",
        pipeline: [{ $match: { staffId: { $type: "objectId" } } }, { $project: { _id: 1 } }],
        as: "assignment",
      } },
      ...(allocation === "pending" ? [{ $match: { "assignment.0": { $exists: false } } }] : []),
      { $facet: {
        total: [{ $count: "count" }],
        matches: [{ $match: filter }, ...rowRange, { $count: "count" }],
        rows: [
          { $match: filter },
          ...rowRange,
          { $match: pageFilter },
          { $limit: limit + 1 },
          { $project: { ...projection, isAllocated: { $gt: [{ $size: "$assignment" }, 0] } } },
        ],
      } },
    ])
    if (hasRange) report.collation(numericSerialCollation)
    const [{ rows, total, matches }] = await report
    const hasMore = rows.length > limit
    const data = rows.slice(0, limit)
    const nextCursor = hasMore ? String(data[data.length - 1]._id) : null
    res.json({ data, nextCursor, total: total[0]?.count ?? 0, matchingTotal: matches[0]?.count ?? 0 })
  } catch { res.status(503).json({ message: "Report service is temporarily unavailable." }) }
})
function callSummaryDateRange(period, date) {
  // Use UTC calendar arithmetic on the India-local date.
  const start = new Date(Date.now() + INDIA_UTC_OFFSET_MS)
  start.setUTCHours(0, 0, 0, 0)

  switch (period) {
    case "today": break
    case "yesterday": start.setUTCDate(start.getUTCDate() - 1); break
    case "this-week": start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7); break
    case "this-month": start.setUTCDate(1); break
    case "month":
    case "date": {
      const pattern = period === "month" ? /^\d{4}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}$/
      if (typeof date !== "string" || !pattern.test(date)) return null
      const day = period === "month" ? `${date}-01` : date
      start.setTime(Date.parse(`${day}T00:00:00Z`))
      if (!Number.isFinite(start.getTime()) || start.toISOString().slice(0, 10) !== day) return null
      break
    }
    default: return null
  }

  const end = new Date(start)
  if (period === "month" || period === "this-month") end.setUTCMonth(end.getUTCMonth() + 1)
  else end.setUTCDate(end.getUTCDate() + (period === "this-week" ? 7 : 1))

  return { $gte: new Date(start.getTime() - INDIA_UTC_OFFSET_MS), $lt: new Date(end.getTime() - INDIA_UTC_OFFSET_MS) }
}

function currentAssignedCalls(sourceCompanyId, branch, staffIds) {
  return [
    ...(staffIds ? [{ $match: { staffId: { $in: staffIds } } }] : []),
    { $lookup: {
      from: Customer.collection.name, localField: "_id", foreignField: "_id",
      pipeline: [{ $match: { sourceCompanyId, ...(branch ? { branch } : {}) } }, { $project: { _id: 1 } }],
      as: "customer",
    } },
    { $match: { "customer.0": { $exists: true } } },
    { $lookup: {
      from: CustomerCall.collection.name, localField: "_id", foreignField: "customerId",
      ...callQueueScope, pipeline: latestQueueCall, as: "latestCall",
    } },
    { $unwind: "$latestCall" },
    { $replaceWith: { $mergeObjects: ["$latestCall", {
      staffId: "$staffId", callStaffId: "$latestCall.staffId", createdAt: "$latestCall.latestAt",
    }] } },
  ]
}

function callsInPeriod(range) {
  if (!range) return { $ifNull: ["$callCount", 1] }
  const day = date => new Date(date.getTime() + INDIA_UTC_OFFSET_MS).toISOString().slice(0, 10)
  return { $cond: [
    { $eq: ["$rollup", true] },
    { $sum: { $map: {
      input: { $filter: {
        input: { $objectToArray: { $ifNull: ["$dailyCounts", {}] } },
        cond: { $and: [{ $gte: ["$$this.k", day(range.$gte)] }, { $lt: ["$$this.k", day(range.$lt)] }] },
      } },
      in: "$$this.v",
    } } },
    { $cond: [{ $and: [{ $gte: ["$createdAt", range.$gte] }, { $lt: ["$createdAt", range.$lt] }] }, 1, 0] },
  ] }
}

router.get("/call-summary", async (req, res) => {
  try {
    const { period = "all", date, branch } = req.query
    if (branch !== undefined && !reportBranches.includes(branch)) return res.status(400).json({ message: "Invalid branch filter." })
    const range = period === "all" ? null : callSummaryDateRange(period, date)
    if (period !== "all" && !range) return res.status(400).json({ message: "Choose a valid date filter." })
    const [staff, counts, statuses, assignments] = await Promise.all([
      models.Staff.find().select("name isVerified").sort({ name: 1, _id: 1 }).lean(),
      CustomerCall.aggregate([
        ...(branch ? matchCallBranch(req.tallySourceCompanyId, branch) : []),
        { $group: { _id: "$staffId", count: { $sum: callsInPeriod(range) } } },
      ]),
      AssignCustomer.aggregate([
        ...currentAssignedCalls(req.tallySourceCompanyId, branch),
        ...(range ? [{ $match: { createdAt: range } }] : []),
        { $group: { _id: { staffId: "$staffId", outcome: "$outcome" }, count: { $sum: 1 } } },
      ]),
      AssignCustomer.aggregate([
        { $lookup: {
          from: Customer.collection.name, localField: "_id", foreignField: "_id",
          pipeline: [{ $match: { sourceCompanyId: req.tallySourceCompanyId, ...(branch ? { branch } : {}) } }, { $project: { _id: 1 } }],
          as: "customer",
        } },
        { $match: { "customer.0": { $exists: true } } },
        { $lookup: {
          from: CustomerCall.collection.name, localField: "_id", foreignField: "customerId",
          ...callQueueScope,
          pipeline: [matchCallQueue, { $limit: 1 }, { $project: { _id: 1 } }],
          as: "call",
        } },
        { $group: {
          _id: "$staffId",
          count: { $sum: 1 },
          pending: { $sum: { $cond: [{ $eq: [{ $size: "$call" }, 0] }, 1, 0] } },
        } },
      ]),
    ])
    const assignmentsByStaff = new Map(assignments.map(row => [String(row._id), row]))
    const staffRows = new Map(staff.map(member => {
      const id = String(member._id)
      const assignment = assignmentsByStaff.get(id)
      return [id, {
        ...member, assignedCount: assignment?.count ?? 0, pendingCount: assignment?.pending ?? 0, total: 0, outcomes: {},
      }]
    }))
    const pending = [...staffRows.values()].reduce((sum, row) => sum + row.pendingCount, 0)
    const totals = { total: 0, pending, outcomes: {} }
    for (const { _id, count } of counts) {
      const row = staffRows.get(String(_id))
      if (!row) continue
      row.total = count
      totals.total += count
    }
    for (const { _id: { staffId, outcome }, count } of statuses) {
      const row = staffRows.get(String(staffId))
      if (!row) continue
      const status = getCallStatus(outcome)
      row.outcomes[status] = (row.outcomes[status] || 0) + count
      totals.outcomes[status] = (totals.outcomes[status] || 0) + count
    }
    res.json({ staff: [...staffRows.values()], totals })
  } catch {
    res.status(503).json({ message: "Unable to load the call summary." })
  }
})

router.get("/staff", async (req, res) => {
  try {
    const data = await models.Staff.find({ isVerified: true }).select("name").sort({ name: 1, _id: 1 }).lean()
    res.json({ data })
  } catch { res.status(503).json({ message: "Unable to load staff." }) }
})

router.get("/call-summary/details", async (req, res) => {
  const { staffId, outcome, before, period = "all", date, branch } = req.query
  const range = period === "all" ? null : callSummaryDateRange(period, date)
  if ((staffId !== undefined && !isId(staffId)) || (before !== undefined && !isId(before)) ||
      (branch !== undefined && !reportBranches.includes(branch)) ||
      (outcome !== undefined && !callOutcomes.includes(outcome)) || (period !== "all" && !range)) {
    return res.status(400).json({ message: "Invalid call summary filter." })
  }
  try {
    const calls = await AssignCustomer.aggregate([
      ...currentAssignedCalls(req.tallySourceCompanyId, branch, staffId ? [new mongoose.Types.ObjectId(staffId)] : undefined),
      { $match: {
        ...(outcome ? callOutcomeFilter(outcome) : {}),
        ...(range ? { createdAt: range } : {}),
        ...(before ? { _id: { $lt: new mongoose.Types.ObjectId(before) } } : {}),
      } },
      { $sort: { _id: -1 } },
      { $limit: 51 },
      { $project: { dailyCounts: 0 } },
    ])
    const page = calls.slice(0, 50)
    const ids = page.map(call => call.customerId)
    const [customers, assignments] = await Promise.all([
      Customer.find({ _id: { $in: ids }, sourceCompanyId: req.tallySourceCompanyId }).select("name Customer Contactperson").lean(),
      AssignCustomer.find({ _id: { $in: ids } }).select("staffId").lean(),
    ])
    const byId = rows => new Map(rows.map(row => [String(row._id), row]))
    const customerById = byId(customers)
    const assignmentById = byId(assignments)
    res.json({
      data: page.map(call => {
        const customer = customerById.get(String(call.customerId))
        const outcome = getCallStatus(call.outcome)
        return {
          ...call,
          outcome,
          selectedOutcome: call.selectedOutcome ?? (outcome !== call.outcome ? call.outcome : undefined),
          customerName: customer?.name || customer?.Customer || customer?.Contactperson || "Customer unavailable",
          assignment: customer ? assignmentById.get(String(call.customerId)) : undefined,
        }
      }),
      nextCursor: calls.length > 50 ? page.at(-1)._id : null,
    })
  } catch {
    res.status(503).json({ message: "Unable to load call details." })
  }
})

router.patch("/call-summary/reassign", async (req, res) => {
  const { fromStaffId, toStaffId, outcome, period = "all", date, callIds, branch, mode, transferId = randomUUID() } = req.body || {}
  const range = period === "all" ? null : callSummaryDateRange(period, date)
  if (!isId(toStaffId) || (fromStaffId !== undefined && (!isId(fromStaffId) || fromStaffId.toLowerCase() === toStaffId.toLowerCase())) ||
      (!fromStaffId && !mode) ||
      typeof transferId !== "string" || !/^[a-f0-9-]{36}$/i.test(transferId) ||
      (mode !== undefined && !["same", "fresh"].includes(mode)) ||
      (branch !== undefined && !reportBranches.includes(branch)) ||
      (outcome !== undefined && !callOutcomes.includes(outcome)) || (period !== "all" && !range) ||
      (callIds !== undefined && (!Array.isArray(callIds) || !callIds.length || !callIds.every(isId)))) {
    return res.status(400).json({ message: "Choose a source staff member, a destination, and valid calls." })
  }
  try {
    if (!await models.Staff.exists({ _id: toStaffId, isVerified: true })) {
      return res.status(404).json({ message: "Choose an active destination staff member." })
    }
    const sources = await models.Staff.distinct("_id", {
      isVerified: true, _id: fromStaffId ?? { $ne: toStaffId },
    })
    if (fromStaffId && !sources.length) return res.status(404).json({ message: "Choose an active source staff member." })
    const queueSince = new Date()
    let reassigned = 0
    await AssignCustomer.aggregate([
      ...currentAssignedCalls(req.tallySourceCompanyId, branch, sources),
      { $match: {
        ...(outcome ? callOutcomeFilter(outcome) : {}),
        ...(range ? { createdAt: range } : {}),
        ...(callIds ? { _id: { $in: callIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}),
      } },
      { $project: { customerId: 1, staffId: 1 } },
    ]).cursor({ batchSize: 250 }).eachAsync(async batch => {
      const result = await AssignCustomer.bulkWrite(batch.map(call => ({
        updateOne: {
          filter: { _id: call.customerId, staffId: call.staffId },
          update: {
            $set: {
              staffId: toStaffId, callQueueSince: queueSince,
              queueFromStaffId: call.staffId, queueTransferId: transferId,
              ...(mode !== "fresh" ? { carriedCallId: call._id } : {}),
            },
            ...(mode === "fresh" ? { $unset: { carriedCallId: 1 } } : {}),
          },
          timestamps: false,
        },
      })))
      reassigned += result.modifiedCount
    }, { batchSize: 250 })
    res.json({ reassigned })
  } catch {
    res.status(503).json({ message: "The transfer could not finish. Retry the same selection to complete it." })
  }
})

router.post("/assign", async (req, res) => {
  const { start, end, rowStart, rowEnd, customerIds = [], staffId, branch, gst, search, allocation = "pending", pendingOnly = false } = req.body || {}
  const hasRowRange = rowStart !== undefined || rowEnd !== undefined
  const firstRow = Number(rowStart)
  const lastRow = Number(rowEnd)
  if (!isId(staffId) || !Array.isArray(customerIds) || !customerIds.every(isId) ||
      (branch !== undefined && !reportBranches.includes(branch)) || (gst !== undefined && !gstOptions.includes(gst)) ||
      (search !== undefined && (typeof search !== "string" || search.length > 100)) ||
      !["pending", "all"].includes(allocation) || typeof pendingOnly !== "boolean") {
    return res.status(400).json({ message: "Select a staff member and valid customers." })
  }
  if (hasRowRange && (!isSerial(rowStart) || !isSerial(rowEnd) || !Number.isSafeInteger(firstRow) ||
      !Number.isSafeInteger(lastRow) || firstRow < 1 || lastRow < firstRow || start !== undefined || end !== undefined || customerIds.length)) {
    return res.status(400).json({ message: "Enter a valid row-number range without another selection." })
  }
  const selectors = []
  if (start !== undefined || end !== undefined) {
    if (!isSerial(start) || !isSerial(end) || BigInt(start) > BigInt(end)) {
      return res.status(400).json({ message: "Enter a valid start and end serial number in ascending order." })
    }
    selectors.push({ Tallyserialno: { $regex: /^\d+$/, $gte: start, $lte: end } })
  }
  if (customerIds.length) selectors.push({ _id: { $in: customerIds } })
  if (!hasRowRange && !selectors.length) return res.status(400).json({ message: "Select customers or enter a serial range." })

  const rowFilter = {}
  if (branch) rowFilter.branch = branch
  const rowConditions = []
  if (gst) rowConditions.push(gstFilter(gst))
  const query = search?.trim()
  if (query) {
    const pattern = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const searchableFields = ["name", "Customer", "Contactperson", "Mobilenumber", "ContactNumber", "Emailid", "Tallyserialno", "branch"]
    const matches = searchableFields.map(field => ({ [field]: { $regex: pattern, $options: "i" } }))
    const matchingBranch = { camet: "Tally", accuanet: "Marg" }[query.toLowerCase()]
    if (matchingBranch) matches.push({ branch: matchingBranch })
    rowConditions.push({ $or: matches })
  }
  if (rowConditions.length) rowFilter.$and = rowConditions

  let assigned = 0
  try {
    if (!await models.Staff.exists({ _id: staffId, isVerified: true })) {
      return res.status(404).json({ message: "Select an active staff member." })
    }
    const assignBatch = async batch => {
      const assignment = { staffId, assignedBy: req.owner.userId }
      const now = new Date()
      const result = await AssignCustomer.bulkWrite(batch.map(({ _id }) => ({
        updateOne: {
          filter: { _id },
          update: pendingOnly
            ? { $setOnInsert: { ...assignment, createdAt: now, updatedAt: now } }
            : { $set: assignment },
          ...(pendingOnly ? { timestamps: false } : {}),
          upsert: true,
        },
      })))
      assigned += pendingOnly ? result.upsertedCount : batch.length
    }
    if (hasRowRange) {
      const pipeline = [
        { $match: { sourceCompanyId: req.tallySourceCompanyId } },
        { $sort: { _id: 1 } },
        { $lookup: {
          from: AssignCustomer.collection.name, localField: "_id", foreignField: "_id",
          pipeline: [{ $project: { _id: 1 } }], as: "assignment",
        } },
        ...(allocation === "pending" ? [{ $match: { "assignment.0": { $exists: false } } }] : []),
        ...(Object.keys(rowFilter).length ? [{ $match: rowFilter }] : []),
        { $skip: firstRow - 1 },
        { $limit: lastRow - firstRow + 1 },
        ...(pendingOnly && allocation === "all" ? [{ $match: { "assignment.0": { $exists: false } } }] : []),
        { $project: { _id: 1 } },
      ]
      const customers = Customer.aggregate(pipeline).cursor({ batchSize: 500 })
      await customers.eachAsync(assignBatch, { batchSize: 500 })
    }
    if (selectors.length) {
      const customers = Customer.find({
        sourceCompanyId: req.tallySourceCompanyId, ...(branch ? { branch } : {}),
        ...(gst ? { $and: [gstFilter(gst)] } : {}), $or: selectors,
      }).collation(numericSerialCollation).select("_id").sort({ _id: 1 }).lean().cursor()
      await customers.eachAsync(assignBatch, { batchSize: 500 })
    }
    if (!assigned) return res.status(404).json({ message: pendingOnly ? "No matching pending customers found." : "No matching customers found." })
    res.json({ assigned })
  } catch {
    res.status(503).json({ message: "Allocation could not finish. Retry the same selection to complete it.", assigned })
  }
})

const taxStates = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab",
  "04": "Chandigarh", "05": "Uttarakhand", "06": "Haryana", "07": "Delhi",
  "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim",
  "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur",
  "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam",
  "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh",
  "23": "Madhya Pradesh", "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra", "29": "Karnataka", "30": "Goa", "31": "Lakshadweep",
  "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry",
  "35": "Andaman and Nicobar Islands", "36": "Telangana", "37": "Andhra Pradesh",
}

function stateFromTaxNumber(number) {
  const prefix = number.slice(0, 2)
  if (/^\d{11}$/.test(number)) {
    if (prefix === "25") return "Daman and Diu"
    if (prefix === "26") return "Dadra and Nagar Haveli"
    if (prefix === "28") return "Andhra Pradesh"
    return taxStates[prefix]
  }
  if (/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/i.test(number)) {
    return prefix === "38" ? "Ladakh" : taxStates[prefix]
  }
}

function enrichExcelCustomer(record) {
  if (record.Country && record.Country.toLowerCase() !== "india") return record
  const postal = /^[1-9]\d{5}$/.test(record.Pincode) ? getPincodeData(record.Pincode) : null
  const postalState = postal?.state?.toLowerCase().replace(/\b[a-z]/g, letter => letter.toUpperCase())
  const useDefault = !record.Pincode && !record.tin && !record.Gstno
  const inferredState = postalState || stateFromTaxNumber(record.tin) || stateFromTaxNumber(record.Gstno) || (useDefault ? "Kerala" : "")
  record.State ||= inferredState
  if (inferredState) record.Country ||= "India"
  record.location = postal?.district || record.location || (!record.Pincode ? "Kerala" : "")
  return record
}

router.get("/import-branches", async (req, res) => {
  try {
    res.json({ data: await listExcelImportBranches() })
  } catch {
    res.status(503).json({ message: "Unable to load import branches." })
  }
})

router.post("/imports", express.json({ limit: "64mb" }), (req, res) => {
  const { data, rowNumbers, exportColumns, branchId } = req.body || {}
  const maxRows = 100_000
  if (!Array.isArray(data) || !data.length || data.length > maxRows) {
    return res.status(400).json({ message: "Provide 1 to 100,000 Excel customer rows." })
  }
  if (branchId !== undefined && !isId(branchId)) {
    return res.status(400).json({ message: "Choose a valid branch for the Excel import." })
  }
  if (rowNumbers !== undefined && (!Array.isArray(rowNumbers) || rowNumbers.length !== data.length ||
      rowNumbers.some((row, index) => !Number.isInteger(row) || row < 2 || row > maxRows + 1 || (index > 0 && row <= rowNumbers[index - 1])))) {
    return res.status(400).json({ message: "Invalid Excel row numbers." })
  }
  if (exportColumns !== undefined && (!Array.isArray(exportColumns) || !exportColumns.length || exportColumns.length > 50 ||
      exportColumns.some(column => !column || typeof column.key !== "string" || !/^[a-zA-Z][a-zA-Z0-9]{0,59}$/.test(column.key) ||
        typeof column.label !== "string" || !column.label.trim() || column.label.length > 120))) {
    return res.status(400).json({ message: "Invalid Excel column headers." })
  }
  req.tallyIntegration = { sourceCompanyId: req.tallySourceCompanyId }
  return stageTallyImport(req, res, [Buffer.from(JSON.stringify(req.body))], {
    enrichRecord: enrichExcelCustomer, rowNumbers: rowNumbers ?? [], exportColumns, branchId, saveBatch: saveImportBatch,
  })
})

router.get("/imports", async (req, res) => {
  try {
    const jobs = await TallyImport.find({ sourceCompanyId: req.tallySourceCompanyId }).select("-skippedRows").sort({ createdAt: -1, _id: -1 }).limit(5).lean()
    res.json({ data: jobs.map(publicJob) })
  } catch { res.status(503).json({ message: "Report service is temporarily unavailable." }) }
})
export default router
