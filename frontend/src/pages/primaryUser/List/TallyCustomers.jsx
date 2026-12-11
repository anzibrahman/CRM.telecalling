import { useEffect, useRef, useState } from "react"
import { useSelector } from "react-redux"
import { FiChevronLeft, FiChevronRight, FiDownload, FiLoader, FiSearch } from "react-icons/fi"
import api from "../../../api/api"

const columns = [
  ["Customer", "Name"], ["Address", "Address 1"],
  ["address2", "Address 2"], ["address3", "Address 3"], ["location", "City"],
  ["State", "State"], ["Country", "Country"], ["Pincode", "Pincode"], ["Contactperson", "Contact person"],
  ["ContactNumber", "Phone 1"], ["Phone2", "Phone 2"], ["Mobilenumber", "Mobile number"],
  ["Emailid", "Email ID"], ["tin", "TIN"], ["Tallyserialno", "Tally serial number"], ["branch", "Branch"],
]

const addressCell = "min-w-36 max-w-48 whitespace-pre-wrap text-slate-600"
const customerCellStyles = {
  Customer: "min-w-36 max-w-48 text-[13px] font-semibold text-slate-900",
  branch: "whitespace-nowrap font-medium text-slate-700",
  Address: addressCell,
  address2: addressCell,
  address3: addressCell,
  Pincode: "whitespace-nowrap tabular-nums",
  ContactNumber: "whitespace-nowrap tabular-nums",
  Phone2: "whitespace-nowrap tabular-nums",
  Mobilenumber: "whitespace-nowrap tabular-nums",
  tin: "whitespace-nowrap tabular-nums",
  Tallyserialno: "tabular-nums",
  Emailid: "min-w-32 max-w-48",
}

const importColumns = [
  ...columns.filter(([key]) => key !== "branch"), ["Customer", "Customer"], ["Address", "Address"],
  ["Company", "Company"], ["Tallyserialno", "Tally serial no."],
  ["Gstno", "GST no."], ["Gstno", "GSTIN"], ["Gstno", "GSTIN number"],
]

const excelFields = ["name", "address1", "address2", "address3", "pin", "email", "contact", "phone1", "phone2", "mobile", "state", "country", "tin", "location"]
const fieldClass = "h-8 rounded-lg border border-slate-300 bg-white px-3 text-xs text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:bg-slate-100"
const pageButtonClass = "grid size-8 place-items-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40"
const branchLabels = { Tally: "Camet", Marg: "Accuanet" }
const pageSize = 100

function importBranchLabel(branchName) {
  const normalized = branchName?.trim().toUpperCase()
  if (normalized === "CAMET") return "Camet"
  if (normalized === "ACCUANET") return "Accuanet"
  return branchName
}

function reportList(payload) {
  if (!Array.isArray(payload?.data)) throw new Error("Unexpected Tally report response.")
  return payload.data
}

function reportLoadError(error, fallback) {
  if (error.response?.status === 401) return "Sign in to this CRM server again to load the report."
  if (error.response?.status === 403) return "An administrator account is required to load this report."
  const message = error.response?.data?.message
  return typeof message === "string" && message ? message : fallback
}

function skippedIssue(reason) {
  if (reason === "Emailid is invalid") return ["Email", "Invalid email address. Correct it or leave the email cell blank."]
  const field = reason.match(/^(\w+) (?:is required|must be|exceeds)/)?.[1]
  return [field === "Customer" ? "Customer name" : field ?? "", reason]
}

function ExcelImportDialog({ onImport, onClose }) {
  const dialog = useRef(null)
  const [branches, setBranches] = useState(null)
  const [branchId, setBranchId] = useState("")
  const [file, setFile] = useState(null)
  const [error, setError] = useState("")

  useEffect(() => {
    dialog.current.showModal()
    const controller = new AbortController()
    api.get("/reports/tally-customers/import-branches", { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setBranches(reportList(data))
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(reportLoadError(err, "Unable to load branches."))
      })
    return () => controller.abort()
  }, [])

  function submit(event) {
    event.preventDefault()
    if (file && branchId) onImport(file, branchId)
  }

  return (
    <dialog ref={dialog} aria-labelledby="excel-import-title" onCancel={event => { event.preventDefault(); onClose() }}
      className="m-auto w-11/12 max-w-sm rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-900 shadow-xl backdrop:bg-slate-950/50">
      <h2 id="excel-import-title" className="text-base font-semibold">Import customers from Excel</h2>
      <form onSubmit={submit} className="mt-4 space-y-4">
        <label className="grid gap-1 font-medium">Branch
          <select required value={branchId} onChange={event => setBranchId(event.target.value)}
            disabled={!branches?.length} className={fieldClass}>
            <option value="">{branches || error ? "Select a branch" : "Loading branches…"}</option>
            {branches?.map(branch => <option key={branch._id} value={branch._id}>{importBranchLabel(branch.branchName)}</option>)}
          </select>
        </label>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        {branches?.length === 0 && <p role="alert" className="text-red-700">Camet and Accuanet are unavailable in the branch list.</p>}
        <label className="grid gap-1 font-medium">Excel file
          <input required type="file" accept=".xlsx,.xls" onChange={event => setFile(event.target.files?.[0] ?? null)}
            className="w-full rounded-lg border border-slate-300 p-2 text-xs" />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-3 py-2">Cancel</button>
          <button type="submit" disabled={!file || !branchId}
            className="rounded-lg bg-blue-700 px-3 py-2 font-semibold text-white disabled:opacity-50">Import</button>
        </div>
      </form>
    </dialog>
  )
}

function SkippedImportRows({ job, onClose }) {
  const dialog = useRef(null)
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState("")

  useEffect(() => {
    dialog.current.showModal()
  }, [])

  async function downloadSkipped() {
    setDownloading(true)
    setDownloadError("")
    try {
      const { headers, rows } = job.skippedExport
      const XLSX = await import("xlsx")
      const workbook = XLSX.utils.book_new()
      const correctionRows = new Map()
      if (headers.length) {
        rows.forEach((row, index) => correctionRows.set(row.row, index + 2))
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
          headers,
          ...rows.map(row => row.values),
        ]), "Correct and Re-upload")
      }
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
        ["Correction sheet row", "Original Excel row", "Customer", "Field", "Reason"],
        ...rows.map(row => [correctionRows.get(row.row) ?? "", row.row, row.customer, ...skippedIssue(row.reason)]),
      ]), "Import Issues")
      XLSX.writeFile(workbook, `skipped-customers-${job.id}.xlsx`)
    } catch (err) {
      setDownloadError(reportLoadError(err, "Unable to download skipped rows."))
    } finally {
      setDownloading(false)
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="skipped-import-title" onCancel={event => { event.preventDefault(); onClose() }}
      className="m-auto w-11/12 max-w-sm rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-900 shadow-xl backdrop:bg-slate-950/50">
      <h2 id="skipped-import-title" className="text-base font-semibold">{job.skipped.toLocaleString()} skipped Excel rows</h2>
      {downloadError && <p role="alert" className="mt-2 text-red-700">{downloadError}</p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button type="button" className="rounded-lg border border-slate-300 px-3 py-2" onClick={onClose}>Close</button>
        <button type="button" disabled={downloading} onClick={downloadSkipped}
          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3 py-2 font-semibold text-white disabled:opacity-50">
          <FiDownload aria-hidden="true" /> {downloading ? "Preparing Excel…" : "Download Excel"}
        </button>
      </div>
    </dialog>
  )
}

export default function TallyCustomers() {
  const canManage = useSelector(state => state.auth.user?.role === "Admin")
  const columnCount = columns.length + (canManage ? 2 : 1)
  const [rows, setRows] = useState([])
  const [jobs, setJobs] = useState([])
  const [cursors, setCursors] = useState([null])
  const [search, setSearch] = useState("")
  const [branchFilter, setBranchFilter] = useState("")
  const [gstFilter, setGstFilter] = useState("")
  const [allocationFilter, setAllocationFilter] = useState("pending")
  const [counts, setCounts] = useState(null)
  const [nextCursor, setNextCursor] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [progressError, setProgressError] = useState("")
  const [refresh, setRefresh] = useState(0)
  const [selected, setSelected] = useState(new Set())
  const [staff, setStaff] = useState([])
  const [staffId, setStaffId] = useState("")
  const [start, setStart] = useState("")
  const [end, setEnd] = useState("")
  const [busyAction, setBusyAction] = useState(null)
  const busy = busyAction !== null
  const importing = busyAction === "import"
  const [allocationProgress, setAllocationProgress] = useState(null)
  const [importProgressId, setImportProgressId] = useState(null)
  const activeImport = importProgressId ? jobs.find(job => job.progressId === importProgressId) : undefined
  const checkedRows = activeImport ? activeImport.processed + activeImport.skipped : 0
  const [actionError, setActionError] = useState("")
  const [notice, setNotice] = useState("")
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [skippedJob, setSkippedJob] = useState(null)
  const pageCheckbox = useRef(null)
  const tableRegion = useRef(null)
  const firstRow = Number(start.trim())
  const lastRow = Number(end.trim())
  const validRange = /^\d+$/.test(start.trim()) && /^\d+$/.test(end.trim()) &&
    Number.isSafeInteger(firstRow) && Number.isSafeInteger(lastRow) && firstRow > 0 && firstRow <= lastRow
  const rangeStart = validRange ? start.trim() : undefined
  const rangeEnd = validRange ? end.trim() : undefined
  const pendingIds = rows.filter(row => !row.isAllocated).map(row => row._id)
  const pageSelected = validRange ? pendingIds.length : pendingIds.filter(id => selected.has(id)).length
  const cursor = cursors[cursors.length - 1]
  const pageOffset = (cursors.length - 1) * pageSize
  const rowOffset = pageOffset + (validRange ? firstRow - 1 : 0)
  const visibleRange = rows.length ? `${(pageOffset + 1).toLocaleString()}–${(pageOffset + rows.length).toLocaleString()}` : "0"

  useEffect(() => {
    if (pageCheckbox.current) {
      pageCheckbox.current.indeterminate = pageSelected > 0 && pageSelected < pendingIds.length
    }
  }, [pageSelected, pendingIds.length])

  useEffect(() => {
    if (!canManage) return
    const controller = new AbortController()
    api.get("/reports/tally-customers/staff", { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setStaff(reportList(data))
      })
      .catch(error => {
        if (!controller.signal.aborted) setActionError(reportLoadError(error, "Unable to load staff."))
      })
    return () => controller.abort()
  }, [canManage])

  function toggleSelection(ids, checked) {
    setSelected(previous => {
      const next = new Set(previous)
      for (const id of ids) checked ? next.add(id) : next.delete(id)
      return next
    })
  }

  async function allocate() {
    const hasRange = Boolean(start.trim() || end.trim())
    let allocatedSoFar = 0
    let allocationTotal = 0
    setActionError("")
    setNotice("")
    if (hasRange && !validRange) {
      setActionError("Enter positive row numbers, with Start from at or below End to.")
      return
    }
    setBusyAction("allocate")
    setAllocationProgress({ phase: hasRange ? "range" : "allocating", completed: 0, total: hasRange ? 0 : selected.size, allocated: 0 })
    try {
      if (hasRange) {
        const { data } = await api.post("/reports/tally-customers/assign", {
          staffId, rowStart: rangeStart, rowEnd: rangeEnd, allocation: allocationFilter, pendingOnly: true,
          search: search.trim() || undefined, branch: branchFilter || undefined, gst: gstFilter || undefined,
        })
        if (!Number.isInteger(data?.assigned) || data.assigned < 0) {
          throw new Error("The CRM API did not confirm allocation. Check that the connected backend has the Tally allocation update.")
        }
        allocatedSoFar = data.assigned
      } else {
        const ids = [...selected]
        if (!ids.length) {
          setActionError("Select customers or enter a row-number range.")
          return
        }
        allocationTotal = ids.length
        for (let offset = 0; offset < ids.length; offset += 100) {
          const { data } = await api.post("/reports/tally-customers/assign", {
            staffId, customerIds: ids.slice(offset, offset + 100), pendingOnly: true,
            ...(branchFilter ? { branch: branchFilter } : {}),
            ...(gstFilter ? { gst: gstFilter } : {}),
          })
          if (!Number.isInteger(data?.assigned) || data.assigned < 0) {
            throw new Error("The CRM API did not confirm allocation. Check that the connected backend has the Tally allocation update.")
          }
          allocatedSoFar += data.assigned
          setAllocationProgress({ phase: "allocating", completed: Math.min(offset + 100, allocationTotal), total: allocationTotal, allocated: allocatedSoFar })
        }
      }
      if (!allocatedSoFar) {
        setActionError("No matching pending customers found.")
        return
      }
      setNotice(`Allocated ${allocatedSoFar} customer(s) to ${staff.find(member => member._id === staffId)?.name}.`)
      setSelected(new Set())
      setStart("")
      setEnd("")
      setCursors([null])
      setRefresh(value => value + 1)
    } catch (err) {
      const response = err.response
      const message = response?.data?.message
      if (Number.isInteger(response?.data?.assigned)) allocatedSoFar = response.data.assigned
      const partial = allocatedSoFar ? ` ${allocatedSoFar} customer(s) were allocated before the error.` : ""
      if (typeof message === "string" && message) {
        setActionError(`${message}${partial}`)
      } else if (err.message?.startsWith("The CRM API did not confirm allocation.")) {
        setActionError(`${err.message}${partial}`)
      } else if (response?.status === 404 || response?.status === 405) {
        setActionError(`Tally allocation is unavailable on the connected CRM backend. Deploy the Tally allocation update to that backend.${partial}`)
      } else if (!response) {
        setActionError(`Could not reach the CRM API to confirm allocation. Check your connection and try again.${partial}`)
      } else {
        setActionError(`The CRM API could not confirm allocation (HTTP ${response.status}).${partial}`)
      }
      if (allocatedSoFar) setRefresh(value => value + 1)
    } finally { setBusyAction(null); setAllocationProgress(null) }
  }

  async function importExcel(file, branchId) {
    setImportDialogOpen(false)
    setBusyAction("import")
    setNotice("")
    setActionError("")
    setSkippedJob(null)
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("Choose an Excel file up to 10 MiB.")
      const XLSX = await import("xlsx")
      const maxRows = 100_000
      const workbook = XLSX.read(await file.arrayBuffer(), { sheets: 0, sheetRows: maxRows + 2 })
      const sheet = workbook.Sheets[workbook.SheetNames[0]]
      if (!sheet) throw new Error("The workbook has no worksheets.")
      if (XLSX.utils.decode_range(sheet["!fullref"] || sheet["!ref"] || "A1").e.r > maxRows) {
        throw new Error("Excel import supports up to 100,000 rows below the header.")
      }
      const sheetRows = XLSX.utils.sheet_to_json(sheet, {
        header: 1, raw: false, defval: "", blankrows: true,
      })
      const firstRow = XLSX.utils.decode_range(sheet["!ref"] || "A1").s.r + 1
      const [heading, ...records] = sheetRows.map((cells, index) => ({ cells, number: firstRow + index }))
        .filter(({ cells }) => cells.some(cell => cell !== ""))
      const headers = heading?.cells ?? []
      const normalizedHeaders = headers.map(header => String(header).trim().toLowerCase())
      const keys = normalizedHeaders.map(header => excelFields.includes(header) ? header : importColumns.find(([key, label]) =>
        [key.toLowerCase(), label.toLowerCase()].includes(header)
      )?.[0])
      const newFormat = keys.includes("name")
      if (!newFormat && !keys.includes("Customer")) {
        throw new Error("Excel needs a Name or Customer column.")
      }
      if (new Set(keys.filter(Boolean)).size !== keys.filter(Boolean).length) {
        throw new Error("Remove duplicate customer column headers from the workbook.")
      }
      const ledgerIndex = normalizedHeaders.indexOf("ledger")
      const cityIndex = normalizedHeaders.indexOf("city")
      const rows = records.map(({ cells: row }) => {
        const record = Object.fromEntries(keys.flatMap((key, index) => key ? [[key, row[index] || ""]] : []))
        if (newFormat && !record.name.trim() && ledgerIndex >= 0) record.name = row[ledgerIndex] || ""
        if (newFormat && !record.location && cityIndex >= 0) record.location = row[cityIndex] || ""
        if (!record.Gstno?.trim() && record.tin?.trim()) record.Gstno = record.tin
        return record
      })
      const progressId = `progress-${Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")}`
      setImportProgressId(progressId)
      const { data } = await api.post("/reports/tally-customers/imports", {
        data: rows,
        progressId,
        branchId,
        rowNumbers: records.map(row => row.number),
        exportColumns: keys.flatMap((key, index) => key ? [{ key, label: String(headers[index]) }] : []),
      })
      if (!["completed", "failed"].includes(data?.status)) throw new Error("The server did not return an import result.")
      if (data.skippedExport?.rows?.length) setSkippedJob(data)
      setCursors([null])
      setRefresh(value => value + 1)
      if (data.status === "completed") {
        const duplicates = data.duplicateSkipped > 0 ? ` (${data.duplicateSkipped.toLocaleString()} due to duplicate data)` : ""
        setNotice(`Excel import completed. ${data.processed.toLocaleString()} rows saved · ${data.skipped.toLocaleString()} skipped${duplicates}.`)
      } else {
        setActionError(data.error || "Excel import failed.")
      }
    } catch (err) {
      setActionError(err.response?.data?.message || err.message || "Unable to import Excel file.")
    } finally {
      setImportProgressId(null)
      setBusyAction(null)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError("")
    setNextCursor(null)
    api.get("/reports/tally-customers", {
      params: {
        limit: pageSize, after: cursor || undefined, search: search.trim() || undefined,
        rowStart: rangeStart, rowEnd: rangeEnd, branch: branchFilter || undefined, gst: gstFilter || undefined,
        allocation: allocationFilter,
      },
      signal: controller.signal,
    })
      .then(({ data }) => {
        if (controller.signal.aborted) return
        setRows(reportList(data))
        setNextCursor(data.nextCursor)
        setCounts(Number.isInteger(data.total) && Number.isInteger(data.matchingTotal)
          ? { total: data.total, matchingTotal: data.matchingTotal } : null)
        if (tableRegion.current) tableRegion.current.scrollTop = 0
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setRows([])
          setCounts(null)
          setError(reportLoadError(err, "Unable to load customer details."))
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [cursor, refresh, search, rangeStart, rangeEnd, branchFilter, gstFilter, allocationFilter])

  useEffect(() => {
    if (!canManage) return
    const controller = new AbortController()
    let timer
    const load = async () => {
      try {
        const { data } = await api.get("/reports/tally-customers/imports", { signal: controller.signal })
        const recentJobs = reportList(data)
        setJobs(recentJobs)
        setProgressError("")
      } catch (err) {
        if (!controller.signal.aborted) setProgressError(err.response?.data?.message || "Unable to load import progress.")
      }
      if (!controller.signal.aborted) timer = setTimeout(load, importProgressId ? 1500 : 5000)
    }
    load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [canManage, importProgressId])

  return (
    <section className="flex h-full min-h-0 flex-col overflow-y-auto bg-[#ADD8E6] p-3 text-xs text-slate-900 md:p-4">
      <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-slate-950">Customer List</h1>
        </div>
        <label className="relative w-full sm:w-80">
          <FiSearch aria-hidden="true" className="pointer-events-none absolute left-2.5 top-2.5 text-slate-500" />
          <span className="sr-only">Search Tally customers</span>
          <input type="search" value={search} maxLength={100} placeholder="Search name, phone, email, serial or branch" className={`${fieldClass} w-full pl-8`} onChange={event => { setSearch(event.target.value); setCursors([null]) }} />
        </label>
      </div>
      <div className="mb-3 flex shrink-0 flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-white p-2.5 shadow-sm">
        <label className="grid gap-1 font-semibold">Allocation
          <select value={allocationFilter} className={fieldClass} disabled={busy} onChange={event => {
            setAllocationFilter(event.target.value)
            setCursors([null])
          }}>
            <option value="pending">Pending</option>
            <option value="all">All customers</option>
          </select>
        </label>
        <label className="grid gap-1 font-semibold">Branch
          <select value={branchFilter} disabled={busy} className={fieldClass} onChange={event => {
            setBranchFilter(event.target.value)
            setCursors([null])
            setSelected(new Set())
          }}>
            <option value="">All branches</option>
            {Object.entries(branchLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="grid gap-1 font-semibold">GST
          <select value={gstFilter} disabled={busy} className={fieldClass} onChange={event => {
            setGstFilter(event.target.value)
            setCursors([null])
            setSelected(new Set())
          }}>
            <option value="">All customers</option>
            <option value="with">GST</option>
            <option value="without">No GST</option>
          </select>
        </label>
        <label className="flex flex-col gap-1.5 text-xs font-semibold text-slate-600">Start from
          <input type="text" inputMode="numeric" maxLength={200} value={start} disabled={busy} onChange={event => { setStart(event.target.value); setCursors([null]); setSelected(new Set()) }} placeholder="First row no." className={`${fieldClass} w-36 font-normal`} />
        </label>
        <label className="flex flex-col gap-1.5 text-xs font-semibold text-slate-600">End to
          <input type="text" inputMode="numeric" maxLength={200} value={end} disabled={busy} onChange={event => { setEnd(event.target.value); setCursors([null]); setSelected(new Set()) }} placeholder="Last row no." className={`${fieldClass} w-36 font-normal`} />
        </label>
        {canManage && <>
        <label className="flex flex-col gap-1.5 text-xs font-semibold text-slate-600">Allocated to
          <select value={staffId} disabled={busy} onChange={event => setStaffId(event.target.value)} className={`${fieldClass} w-40 font-normal`}>
            <option value="">Select staff</option>
            {staff.map(member => <option key={member._id} value={member._id}>{member.name}</option>)}
          </select>
        </label>
        <button type="button" disabled={busy || !staffId || (!selected.size && !start.trim() && !end.trim())} onClick={allocate} className="h-8 rounded-lg bg-blue-700 px-4 text-xs font-semibold text-white shadow-sm hover:bg-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40">Allocate</button>
        {selected.size > 0 && <span className="self-end py-2 text-xs text-slate-600">{selected.size} checked</span>}
        <button type="button" disabled={busy} onClick={() => setImportDialogOpen(true)} aria-haspopup="dialog"
          className="ml-auto inline-flex h-8 items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 shadow-sm hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40">
          {importing ? <FiLoader aria-hidden="true" className="motion-safe:animate-spin" /> : <FiDownload aria-hidden="true" />}
          <span aria-live="polite">{importing ? "Importing…" : "Import"}</span>
        </button>
        </>}
      </div>
      {importDialogOpen && <ExcelImportDialog onImport={importExcel} onClose={() => setImportDialogOpen(false)} />}
      {importing && <div className="mb-3 rounded-lg border border-slate-200 bg-white px-3 py-2">
        <div role="status" className="tabular-nums">
          {activeImport ? <>
            <p>{checkedRows.toLocaleString()} / {activeImport.total.toLocaleString()} rows checked ({Math.floor(100 * checkedRows / activeImport.total)}%)</p>
            <p>{activeImport.processed.toLocaleString()} saved · {activeImport.skipped.toLocaleString()} skipped</p>
          </> : <p>{importProgressId ? "Starting import…" : "Preparing Excel file…"}</p>}
        </div>
        <progress className="mt-2 w-full" aria-label="Excel import progress" max={activeImport?.total} value={activeImport ? checkedRows : undefined} />
      </div>}
      {busyAction === "allocate" && allocationProgress && <div className="mb-3 rounded-lg border border-slate-200 bg-white px-3 py-2">
        <div role="status" aria-live="polite" className="tabular-nums">
          {allocationProgress.phase === "range"
            ? <p>Allocating selected customer range…</p>
            : <p>Processed {allocationProgress.completed.toLocaleString()} / {allocationProgress.total.toLocaleString()} customers ({Math.floor(100 * allocationProgress.completed / allocationProgress.total)}%) · {allocationProgress.allocated.toLocaleString()} allocated</p>}
        </div>
        <div
          role="progressbar"
          aria-label="Customer allocation progress"
          aria-valuemin={0}
          aria-valuemax={allocationProgress.total || undefined}
          aria-valuenow={allocationProgress.total ? allocationProgress.completed : undefined}
          aria-valuetext={allocationProgress.total
            ? `${allocationProgress.completed} of ${allocationProgress.total} customers processed`
            : "Allocating selected customer range"}
          className="relative mt-2 h-2 w-full overflow-hidden rounded-full bg-blue-100"
        >
          {allocationProgress.total
            ? <div className="h-full rounded-full bg-blue-700 transition-[width] duration-300" style={{ width: `${100 * allocationProgress.completed / allocationProgress.total}%` }} />
            : <div className="customer-allocation-progress-indicator absolute inset-y-0 left-0 w-1/3 rounded-full bg-blue-700" />}
        </div>
      </div>}
      {notice && <p role="status" className="mb-3 text-slate-700">{notice}</p>}
      {actionError && <p role="alert" className="mb-3 text-red-700">{actionError}</p>}
      {skippedJob && <SkippedImportRows key={skippedJob.id} job={skippedJob} onClose={() => setSkippedJob(null)} />}
      {error && <p role="alert" className="mb-3 text-red-700">{error}</p>}
      <p className="mb-2 shrink-0 font-medium text-slate-800" aria-live="polite">
        {allocationFilter === "pending" ? "Total pending customers" : "Total customers"} ·{" "}
        <strong className="text-sm tabular-nums text-blue-950">{counts?.total?.toLocaleString() ?? "—"}</strong>
      </p>
      <div ref={tableRegion} className="min-h-[55vh] flex-1 overflow-auto rounded-xl border border-slate-300 bg-white shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600" aria-busy={loading} tabIndex={0} role="region" aria-label="Tally customer details table">
        <table className="w-full min-w-[1200px] text-left text-xs leading-snug text-slate-700">
          <caption className="sr-only">Tally customer contact and address details</caption>
          <thead className="sticky top-0 z-10 bg-slate-100 text-blue-950 shadow-sm">
            <tr className="border-b border-slate-300">
              {canManage && <th scope="col" className="pl-3">
                <input ref={pageCheckbox} type="checkbox" className="size-4 align-middle accent-blue-700"
                  aria-label="Select all pending customers on this page" disabled={loading || busy || validRange || !pendingIds.length}
                  checked={pendingIds.length > 0 && pageSelected === pendingIds.length}
                  onChange={event => toggleSelection(pendingIds, event.target.checked)} />
              </th>}
              <th scope="col" className="whitespace-nowrap px-2.5 py-2 text-right font-semibold">Sl. No.</th>
              {columns.map(([key, label]) => (
                <th scope="col" key={key} className="whitespace-nowrap px-2.5 py-2 font-semibold">
                  {key === "Customer" ? "Customer name" : label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200/80">
            {loading ? <tr><td colSpan={columnCount} className="p-10 text-center text-slate-500">Loading customer details…</td></tr> : rows.length ? rows.map((row, index) => (
              <tr key={row._id} className={`align-middle ${row.isAllocated ? "[&>td]:bg-gradient-to-b [&>td]:from-blue-300 [&>td]:to-blue-100" : "even:bg-slate-50/70 hover:bg-blue-50"}`}>
                {canManage && <td className="py-2 pl-3">
                  <input type="checkbox" className="size-4 align-middle accent-blue-700"
                    aria-label={row.isAllocated ? `${row.Customer} is already allocated` : `Select ${row.Customer}`}
                    disabled={busy || validRange || row.isAllocated}
                    checked={!row.isAllocated && (validRange || selected.has(row._id))}
                    onChange={event => toggleSelection([row._id], event.target.checked)} />
                </td>}
                <td className="px-2.5 py-2 text-right tabular-nums text-slate-600">{rowOffset + index + 1}</td>
                {columns.map(([key]) => (
                  <td key={key} className={`break-words px-2.5 py-2 ${customerCellStyles[key] ?? "min-w-20 max-w-40"}`}>
                    {(key === "tin" ? row.tin || row.Gstno : key === "branch" ? branchLabels[row.branch] : row[key]) ||
                      <span className="text-slate-400">—</span>}
                  </td>
                ))}
              </tr>
            )) : <tr><td colSpan={columnCount} className="p-10 text-center"><p className="font-medium">{error ? "Customer details unavailable" : search.trim() || branchFilter || gstFilter || validRange ? "No matching customers" : allocationFilter === "pending" ? "No pending customers" : "No customers"}</p><p className="mt-2 text-xs text-slate-500">{error ? "Try refreshing the report." : search.trim() || branchFilter || gstFilter || validRange ? "Change or clear the filters." : "Newly imported customers will appear here when they are available to allocate."}</p></td></tr>}
          </tbody>
        </table>
      </div>
      <div className="mt-2 flex shrink-0 items-center justify-end gap-2">
        <button type="button" aria-label="Previous page" disabled={loading || cursors.length === 1} onClick={() => setCursors(value => value.slice(0, -1))} className={pageButtonClass}><FiChevronLeft aria-hidden="true" /></button>
        <span className="px-2 text-xs font-medium tabular-nums text-slate-700" aria-live="polite">
          {loading || !counts ? "—" : `${visibleRange} of ${counts.matchingTotal.toLocaleString()}`}
        </span>
        <button type="button" aria-label="Next page" disabled={loading || !nextCursor} onClick={() => setCursors(value => [...value, nextCursor])} className={pageButtonClass}><FiChevronRight aria-hidden="true" /></button>
      </div>
      {canManage && <details className="mt-2 shrink-0 rounded-lg border border-slate-200 bg-white px-3 py-2">
        <summary className="cursor-pointer text-xs font-semibold">Sync activity <span className="ml-2 font-normal text-slate-500">Latest 5 imports</span></summary>
        {progressError && <p role="alert" className="mt-2 text-red-700">{progressError}</p>}
        {!jobs.length && !progressError && <p className="mt-2 text-xs text-slate-500">No imports received yet.</p>}
        <ul className="mt-2 max-h-40 space-y-2 overflow-y-auto">
          {jobs.map(job => (
            <li key={job.id} className="border-b pb-2 text-xs">
              <div className="flex flex-wrap justify-between gap-2">
                <span>{new Date(job.createdAt).toLocaleString()}{job.branch && ` · ${job.branch}`} · <strong>{job.status}</strong></span>
                <span>{(job.processed + (job.progressId ? job.skipped : 0)).toLocaleString()} / {job.total.toLocaleString()} rows {job.progressId ? "checked" : "processed"}</span>
              </div>
              <progress className="mt-2 w-full" aria-label={`Import ${job.status}`} max={Math.max(job.total, 1)} value={job.processed + (job.progressId ? job.skipped : 0)} />
              {job.error && <p className="text-red-700">{job.error}</p>}
              {job.skipped > 0 && <p>{job.skipped.toLocaleString()} rows skipped</p>}
            </li>
          ))}
        </ul>
      </details>}
    </section>
  )
}
