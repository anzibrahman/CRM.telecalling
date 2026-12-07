import { createHash, randomUUID } from "node:crypto";
import {
  TallyImport,
  TallyBatch,
  TallySequence,
} from "../model/tallyImportSchema.js";
import Customer from "../model/secondaryUser/tallyCustomerSchema.js";
import Branch from "../model/primaryUser/branchSchema.js";
import { normalizeTallyRecord } from "./tallyRecords.js";
import { createTallyJsonReader } from "./tallyJsonReader.js";

export const BATCH_SIZE = 500;
const MAX_LINE = 16384;
const MAX_BYTES = 512 * 1024 * 1024;
const RETENTION_MS = 7 * 86400000;
const branchNames = { Tally: "CAMET", Marg: "ACCUANET" };
const importBranchName = /^(CAMET|ACCUANET)$/i;
const httpError = (status, message) =>
  Object.assign(new Error(message), { status });
let readiness;
async function ensureCustomerIndexes() {
  await Customer.createIndexes();
  for (const name of ["tally_customer_name_mobile", "tally_customer_match"]) {
    try {
      await Customer.collection.dropIndex(name);
    } catch (error) {
      if (error.code !== 27) throw error;
    }
  }
}

export function ensureTallyIndexes() {
  if (!readiness) {
    readiness = Promise.all([
      ensureCustomerIndexes(),
      TallyImport.createIndexes(),
      TallyBatch.createIndexes(),
    ]).catch((error) => {
      readiness = undefined;
      throw error;
    });
  }
  return readiness;
}

export function publicJob(job) {
  const requestId = job.requestId?.split(":").at(-1);
  return {
    id: job._id,
    status: job.status,
    progressId: job.importMethod === "excel" && requestId?.startsWith("progress-") ? requestId : undefined,
    branch: job.branch,
    branchId: job.branchId,
    total: job.total,
    processed: job.processed,
    batchCount: job.batchCount,
    completedBatches: job.nextBatch,
    error: job.error || null,
    skipped: job.skipped ?? 0,
    duplicateSkipped: job.duplicateSkipped ?? 0,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export function receiveTallyImport(req, res) {
  return stageTallyImport(req, res, req);
}

export function listExcelImportBranches() {
  return Branch.find({ branchName: importBranchName }).select("branchName").sort({ branchName: 1, _id: 1 }).lean();
}

export async function stageTallyImport(req, res, bodyStream, excelImport) {
  const { enrichRecord, rowNumbers: excelRows, exportColumns, branchId, saveBatch } = excelImport || {};
  const skippedRows = [];
  const skippedExport = () => ({
    headers: exportColumns?.map(({ label }) => label) ?? [],
    rows: [...skippedRows].sort((first, second) => first.row - second.row),
  });
  let job;
  let published = false;
  let keepAlive;
  try {
    const isJson = Boolean(req.is("application/json"));
    if (!isJson && !req.is("application/x-ndjson"))
      throw httpError(
        415,
        "Use application/json with a customer object or array.",
      );
    if (
      req.get("content-encoding") &&
      req.get("content-encoding") !== "identity"
    )
      throw httpError(415, "Compressed uploads are not supported.");
    const suppliedRequestId = req.get("Idempotency-Key");
    const progressId = excelImport ? req.body.progressId : undefined;
    if (progressId !== undefined && (typeof progressId !== "string" || !/^progress-[a-f0-9]{32}$/.test(progressId)))
      throw httpError(400, "Invalid Excel import progress ID.");
    const requestId = progressId || suppliedRequestId || randomUUID();
    const checksum = (req.get("X-Content-SHA256") || "").toLowerCase();
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(requestId))
      throw httpError(
        400,
        "Provide an Idempotency-Key (1–100 letters, digits, underscores or hyphens).",
      );
    if (checksum && !/^[a-f0-9]{64}$/.test(checksum))
      throw httpError(
        400,
        "X-Content-SHA256 must be a SHA-256 hexadecimal digest.",
      );
    if (suppliedRequestId && !checksum)
      throw httpError(
        400,
        "When using optional Idempotency-Key, also provide X-Content-SHA256.",
      );
    if (Number(req.get("content-length")) > MAX_BYTES)
      throw httpError(413, "Upload exceeds 512 MiB.");
    await ensureTallyIndexes();
    const sourceCompanyId = req.tallyIntegration.sourceCompanyId;
    const selectedBranch = branchId
      ? await Branch.findOne({ _id: branchId, branchName: importBranchName }).select("branchName").lean()
      : null;
    if (branchId && !selectedBranch) throw httpError(400, "Choose an available Camet or Accuanet branch.");
    const branch = selectedBranch ? (selectedBranch.branchName.toUpperCase() === branchNames.Tally ? "Tally" : "Marg")
      : excelImport ? "Marg" : req.tallyIntegration.branch;
    const scopedRequestId = excelImport ? `Excel:${branch}:${requestId}` : branch === "Marg" ? `Marg:${requestId}` : requestId;
    const existing = await TallyImport.findOne({
      sourceCompanyId,
      requestId: scopedRequestId,
    }).lean();
    if (existing) {
      if (existing.checksum !== checksum)
        throw httpError(
          409,
          "This idempotency key was used for different content.",
        );
      return res
        .status(existing.status === "uploading" ? 409 : 200)
        .json({ ...publicJob(existing), replay: true });
    }
    const branchName = branchNames[branch];
    const branches = selectedBranch ? [selectedBranch]
      : await Branch.find({ branchName: new RegExp(`^${branchName}$`, "i") }).select("_id").limit(2).lean();
    if (branches.length !== 1) {
      throw httpError(503, `Configure exactly one ${branchName} branch before importing ${branch} customers.`);
    }
    const sequence = await TallySequence.findOneAndUpdate(
      { _id: sourceCompanyId },
      { $inc: { value: 1 } },
      { upsert: true, new: true },
    );
    job = await TallyImport.create({
      sourceCompanyId,
      requestId: scopedRequestId,
      checksum: checksum || "pending",
      generation: sequence.value,
      branch,
      branchId: branches[0]._id,
      importMethod: excelImport ? "excel" : "api",
      ...(progressId ? { total: req.body.data.length } : {}),
    });
    const hash = createHash("sha256");
    let pending = Buffer.alloc(0),
      records = [],
      batchExcelRows = [],
      count = 0,
      processed = 0,
      batchCount = 0,
      bytes = 0,
      line = 0;
    const flush = async () => {
      if (!records.length) return;
      if (excelImport) {
        const skipped = await saveBatch({ excelRows: batchExcelRows }, records, { ...job.toObject(), nextBatch: batchCount });
        skippedRows.push(...skipped);
        processed += records.length - skipped.length;
      } else {
        await TallyBatch.create({
          jobId: job._id,
          sequence: batchCount,
          records,
          expiresAt: new Date(Date.now() + RETENTION_MS),
        });
      }
      batchCount++;
      records = [];
      batchExcelRows = [];
      const result = await TallyImport.updateOne(
        { _id: job._id, status: "uploading" },
        { $set: {
          total: progressId ? req.body.data.length : count, batchCount, heartbeatAt: new Date(),
          ...(excelImport ? { processed, nextBatch: batchCount } : {}),
          ...(progressId ? { skipped: skippedRows.length } : {}),
        } },
      );
      if (!result.matchedCount)
        throw httpError(
          409,
          "Upload expired; retry with a new idempotency key.",
        );
    };
    const exportValues = (value) => exportColumns?.map(({ key }) => {
      const cell = value && Object.hasOwn(value, key) ? value[key] : "";
      return typeof cell === "string" ? cell : JSON.stringify(cell) ?? "";
    });
    const acceptRecord = async (value, position) => {
      const row = excelRows ? excelRows[position - 1] ?? position + 1 : undefined;
      let record;
      try {
        record = normalizeTallyRecord(value, position);
      } catch (error) {
        if (!excelRows || error.status !== 422) throw error;
        const name = value?.name || value?.Customer;
        skippedRows.push({
          row,
          customer: typeof name === "string" ? name.trim().slice(0, 300) : "",
          reason: error.message.replace(/^Line \d+: /, ""),
          values: exportValues(value),
        });
        return;
      }
      records.push(enrichRecord ? enrichRecord(record) : record);
      if (excelRows) batchExcelRows.push({ row, values: exportValues(value) });
      if (++count > 1000000)
        throw httpError(413, "Upload exceeds 1,000,000 records.");
      if (records.length === BATCH_SIZE) await flush();
    };
    const jsonReader = isJson && !excelRows
      ? createTallyJsonReader(acceptRecord, MAX_LINE)
      : null;
    const accept = async (buffer) => {
      line++;
      if (buffer.length > MAX_LINE)
        throw httpError(413, `Line ${line} exceeds 16 KiB.`);
      const text = buffer.toString("utf8").trim();
      if (!text) return;
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        throw httpError(422, `Line ${line}: invalid JSON.`);
      }
      await acceptRecord(value, line);
    };
    // This route is mounted before express.json: memory stays bounded by a batch.
    for await (const chunk of bodyStream) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw httpError(413, "Upload exceeds 512 MiB.");
      hash.update(chunk);
      if (excelRows) continue;
      if (jsonReader) {
        await jsonReader.write(chunk);
        continue;
      }
      pending = Buffer.concat([pending, chunk]);
      let start = 0,
        end;
      while ((end = pending.indexOf(10, start)) !== -1) {
        await accept(pending.subarray(start, end));
        start = end + 1;
      }
      pending = Buffer.from(pending.subarray(start));
      if (pending.length > MAX_LINE)
        throw httpError(413, "A line exceeds 16 KiB.");
    }
    if (!excelRows) {
      if (jsonReader) await jsonReader.end();
      else if (pending.length) await accept(pending);
    }
    const actualChecksum = hash.digest("hex");
    if (checksum && actualChecksum !== checksum)
      throw httpError(422, "Upload checksum does not match.");
    if (excelRows) {
      // Keep the original HTTP response open without persisting rejected rows.
      res.set("Cache-Control", "no-store");
      res.set("Content-Type", "application/json");
      res.set("X-Accel-Buffering", "no");
      keepAlive = setInterval(() => { if (!res.destroyed) res.write(" "); }, 10_000);
      for (const [index, value] of req.body.data.entries()) await acceptRecord(value, index + 1);
    }
    if (!count && !skippedRows.length) throw httpError(422, "Upload contains no customer records.");
    await flush();
    const status = excelImport ? (count ? "completed" : "failed") : "queued";
    const queued = await TallyImport.findOneAndUpdate(
      { _id: job._id, status: "uploading" },
      {
        $set: {
          status,
          ...(excelImport ? { active: false, processed, nextBatch: batchCount } : {}),
          ...(count ? {} : { error: "No valid rows to import. Review the skipped rows and try again." }),
          skipped: skippedRows.length,
          duplicateSkipped: skippedRows.filter(row => row.duplicate).length,
          checksum: actualChecksum,
          total: progressId ? req.body.data.length : excelImport ? processed : count,
          batchCount,
        },
      },
      { new: true },
    ).lean();
    if (!queued)
      throw httpError(409, "Upload expired; retry with a new idempotency key.");
    published = true;
    const result = { ...publicJob(queued), ...(excelImport ? { skippedExport: skippedExport() } : {}) };
    if (res.headersSent) return res.end(JSON.stringify(result));
    return res.status(excelImport ? 200 : 202).json(result);
  } catch (error) {
    if (job && !published) {
      await TallyImport.updateOne(
        { _id: job._id, status: "uploading" },
        {
          $set: {
            status: "failed",
            active: false,
            error: error.status
              ? error.message
              : "Upload storage failed; retry with a new key.",
          },
        },
      ).catch(() => {});
    }
    const status = error.code === 11000 ? 409 : error.status || 503;
    if (res.headersSent) {
      if (!res.destroyed) res.end(JSON.stringify({
        id: job._id, status: "failed", skipped: skippedRows.length, skippedExport: skippedExport(),
        error: "The import stopped before completing. Some earlier rows may have been saved.",
      }));
      return;
    }
    if (!res.destroyed)
      res
        .status(status)
        .json({
          message:
            error.code === 11000
              ? "An import is already active for this source company. Check its status before retrying."
              : error.status
                ? error.message
                : "Import service is temporarily unavailable.",
        });
  } finally {
    clearInterval(keepAlive);
  }
}
