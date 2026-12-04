import mongoose from "mongoose"

export const callQueueScope = {
  let: { queueSince: "$callQueueSince", carriedCallId: "$carriedCallId", assignedStaffId: "$staffId" },
}

export const matchCallQueue = { $match: { $expr: { $or: [
  { $and: [
    { $eq: ["$staffId", "$$assignedStaffId"] },
    { $or: [
      { $eq: [{ $ifNull: ["$$queueSince", null] }, null] },
      { $gte: [{ $ifNull: ["$lastCallAt", "$createdAt"] }, "$$queueSince"] },
    ] },
  ] },
  { $eq: ["$_id", "$$carriedCallId"] },
] } } }

export const latestQueueCall = [
  matchCallQueue,
  { $set: { latestAt: { $ifNull: ["$lastCallAt", "$createdAt"] } } },
  { $sort: { latestAt: -1, _id: -1 } },
  { $limit: 1 },
]

const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: "TallyCustomer" },
  staffId: { type: mongoose.Schema.Types.ObjectId, ref: "Staff", required: true, index: true },
  assignedBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  callQueueSince: Date,
  carriedCallId: mongoose.Schema.Types.ObjectId,
  queueFromStaffId: mongoose.Schema.Types.ObjectId,
  queueTransferId: String,
}, { timestamps: true, collection: "assigncustomer" })

export default mongoose.model("AssignCustomer", schema)
