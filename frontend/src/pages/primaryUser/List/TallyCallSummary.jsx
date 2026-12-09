import { useEffect, useRef, useState } from "react"
import { useSelector } from "react-redux"
import { FiArrowRight, FiClock, FiCornerUpRight, FiPhone, FiPhoneMissed, FiPhoneOff, FiThumbsDown, FiThumbsUp, FiUsers } from "react-icons/fi"
import api from "../../../api/api"

const endpoint = "/reports/tally-customers/call-summary"
const metricCardClass = "flex min-h-[4.25rem] min-w-0 items-center gap-2 rounded-2xl border border-slate-200 bg-gradient-to-b from-white to-slate-50 px-2.5 py-2 text-left shadow-sm"
const transferOptionClass = "flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-slate-800 has-[:checked]:border-blue-300 has-[:checked]:bg-blue-50 focus-within:ring-2 focus-within:ring-blue-500"
const transferStaffFieldClass = "w-full min-w-0 rounded-xl border border-slate-300 bg-slate-50 px-3 py-2.5 font-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-60"

const metrics = [
  { label: "Total calls", icon: FiPhone, tone: "bg-indigo-100 text-indigo-800" },
  { label: "Interested", outcome: "Interested", icon: FiThumbsUp, tone: "bg-emerald-100 text-emerald-800" },
  { label: "Not Interested", outcome: "Not Interested", icon: FiThumbsDown, tone: "bg-rose-100 text-rose-800" },
  { label: "No Answer", outcome: "No Answer", icon: FiPhoneMissed, tone: "bg-amber-100 text-amber-900" },
  { label: "Do Not Call", outcome: "Do Not Call", icon: FiPhoneOff, tone: "bg-red-100 text-red-900" },
  { label: "Convert to Lead", outcome: "Convert to Lead", icon: FiCornerUpRight, tone: "bg-sky-100 text-sky-800" },
]

function countFor(row, outcome) {
  if (!row) return "—"
  return (outcome ? row.outcomes[outcome] ?? 0 : row.total).toLocaleString()
}

const dateFilters = [
  ["today", "Today"],
  ["yesterday", "Yesterday"],
  ["this-week", "This week"],
  ["this-month", "This month"],
  ["month", "Choose a month"],
  ["date", "Choose a date"],
  ["all", "All time"],
]

function CallDetails({ detail, staff, period, date, branch, canManage, onClose, onTransferred }) {
  const dialog = useRef(null)
  const transferRequest = useRef(null)
  const [detailPeriod, setDetailPeriod] = useState(period)
  const [detailDate, setDetailDate] = useState(date)
  const [page, setPage] = useState(null)
  const [cursors, setCursors] = useState([null])
  const [destination, setDestination] = useState("")
  const [source, setSource] = useState("")
  const [mode, setMode] = useState("same")
  const [selected, setSelected] = useState(new Set())
  const [selectAll, setSelectAll] = useState(false)
  const staffNames = new Map(staff.map(member => [member._id, member.name || "Unnamed staff member"]))
  const activeStaff = new Map(staff.filter(member => member.isVerified === true)
    .map(member => [member._id, staffNames.get(member._id)]))
  const canMove = call => activeStaff.has(call.staffId) && call.assignment?.staffId === call.staffId && call.staffId !== destination
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState("")
  const [saveError, setSaveError] = useState("")
  const [notice, setNotice] = useState("")
  const [reload, setReload] = useState(0)
  const before = cursors.at(-1)
  const detailNeedsDate = detailPeriod === "month" || detailPeriod === "date"

  useEffect(() => {
    dialog.current.showModal()
  }, [])

  useEffect(() => {
    if (detailNeedsDate && !detailDate) {
      setPage(null)
      setLoadError("")
      return
    }
    const controller = new AbortController()
    api.get(`${endpoint}/details`, {
      params: { staffId: source || undefined, outcome: detail.outcome, period: detailPeriod, date: detailDate || undefined, branch: branch || undefined, before: before || undefined },
      signal: controller.signal,
    }).then(({ data }) => {
      if (controller.signal.aborted) return
      if (!Array.isArray(data?.data)) throw new Error("Invalid call details response.")
      setPage(data)
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(error.response?.data?.message || "Unable to load call details.")
    })
    return () => controller.abort()
  }, [detail, detailPeriod, detailDate, detailNeedsDate, branch, before, reload, source])

  async function reassign() {
    setSaving(true)
    setSaveError("")
    setNotice("")
    try {
      const selection = {
        fromStaffId: source || undefined,
        toStaffId: destination,
        mode,
        outcome: detail.outcome,
        period: detailPeriod,
        branch: branch || undefined,
        date: detailDate || undefined,
        callIds: selectAll ? undefined : [...selected],
      }
      const selectionKey = JSON.stringify(selection)
      if (transferRequest.current?.key !== selectionKey) {
        transferRequest.current = { key: selectionKey, id: crypto.randomUUID() }
      }
      const { data } = await api.patch(`${endpoint}/reassign`, { ...selection, transferId: transferRequest.current.id })
      if (!Number.isInteger(data?.reassigned)) throw new Error("Transfer was not confirmed.")
      transferRequest.current = null
      setNotice(data.reassigned
        ? mode === "fresh"
          ? `Moved ${data.reassigned} customer(s) to Not Yet Called for ${staffNames.get(destination)}.`
          : `Moved ${data.reassigned} customer(s) to ${staffNames.get(destination)} with their current status.`
        : "No eligible calls were moved.")
      setSelected(new Set())
      setSelectAll(false)
      changePage([null])
      setReload(value => value + 1)
      onTransferred()
    } catch (error) {
      setSaveError(error.response?.data?.message || "Unable to reassign the calls.")
      onTransferred()
    } finally {
      setSaving(false)
    }
  }

  function changePage(next) {
    setPage(null)
    setLoadError("")
    setSaveError("")
    setCursors(next)
  }

  return (
    <dialog ref={dialog} aria-labelledby="call-details-title"
      onCancel={event => { event.preventDefault(); if (!saving) onClose() }}
      className="fixed inset-0 m-0 h-[100dvh] max-h-none w-full max-w-none flex-col overflow-y-auto bg-slate-50 text-slate-900 open:flex">
      <header className="flex shrink-0 items-center justify-between gap-3 bg-gradient-to-r from-slate-950 via-indigo-950 to-blue-900 px-4 py-4 text-white sm:px-6 sm:py-5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="hidden size-11 shrink-0 place-items-center rounded-xl bg-white/10 text-blue-100 ring-1 ring-inset ring-white/20 sm:grid"><FiUsers aria-hidden="true" className="size-5" /></span>
          <div className="min-w-0">
            <h2 id="call-details-title" className="text-lg font-semibold tracking-tight sm:text-2xl">Customer Reallocation</h2>
            <p className="text-sm text-blue-100">{detail.label}</p>
          </div>
        </div>
        <button type="button" onClick={onClose} disabled={saving} className="shrink-0 rounded-xl border border-white/30 bg-white/10 px-4 py-2 text-sm font-medium hover:bg-white/20 focus-visible:outline-white disabled:opacity-50">Close</button>
      </header>
      <div className="mx-3 mt-3 flex w-fit max-w-[calc(100%-1.5rem)] shrink-0 self-end flex-wrap items-end justify-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm shadow-sm sm:mx-5">
        <label className="grid gap-1 text-xs font-semibold text-slate-700">
          Detail date filter
          <select value={detailPeriod} disabled={saving} onChange={event => {
            setDetailPeriod(event.target.value)
            setDetailDate("")
            setSelected(new Set())
            setSelectAll(false)
            changePage([null])
          }} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
            {dateFilters.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {(detailPeriod === "month" || detailPeriod === "date") && <label className="grid gap-1 text-xs font-semibold text-slate-700">
          {detailPeriod === "month" ? "Month" : "Date"}
          <input type={detailPeriod} value={detailDate} disabled={saving} onChange={event => {
            setDetailDate(event.target.value)
            setSelected(new Set())
            setSelectAll(false)
            changePage([null])
          }} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" />
        </label>}
      </div>
      {canManage && <>
      <section aria-labelledby="transfer-settings-title" className="mx-3 mt-3 shrink-0 rounded-2xl border border-slate-200 bg-white p-4 text-sm shadow-sm sm:mx-5">
        <h3 id="transfer-settings-title" className="mb-3 font-semibold text-slate-950">Transfer settings</h3>
        <div className="grid gap-4 xl:grid-cols-2">
          <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
            <label className="grid min-w-0 gap-1.5 font-semibold text-slate-800">Source staff
              <select value={source} disabled={saving} className={transferStaffFieldClass}
                onChange={event => {
                  setSource(event.target.value)
                  setDestination("")
                  setSelected(new Set())
                  setSelectAll(false)
                  changePage([null])
                }}>
                <option value="">All staff</option>
                {[...activeStaff].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            <FiArrowRight aria-hidden="true" className="mb-3 hidden size-4 text-slate-400 sm:block" />
            <label className="grid min-w-0 gap-1.5 font-semibold text-slate-800">Destination staff
              <select value={destination} disabled={saving} className={transferStaffFieldClass}
                onChange={event => setDestination(event.target.value)}>
                <option value="">Select staff</option>
                {[...activeStaff].filter(([id]) => id !== source).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
          </div>
          <fieldset className="min-w-0" disabled={saving}>
            <legend className="mb-1.5 font-semibold text-slate-800">Transfer status</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className={transferOptionClass}>
                <input type="radio" name="transfer-mode" checked={mode === "same"} onChange={() => setMode("same")} className="mt-0.5 shrink-0 accent-blue-700" />
                <span><strong className="block text-xs">Same Status</strong><span className="block text-xs text-slate-600">Keep the latest outcome.</span></span>
              </label>
              <label className={transferOptionClass}>
                <input type="radio" name="transfer-mode" checked={mode === "fresh"} onChange={() => setMode("fresh")} className="mt-0.5 shrink-0 accent-blue-700" />
                <span><strong className="block text-xs">Fresh</strong><span className="block text-xs text-slate-600">Move to Not Yet Called.</span></span>
              </label>
            </div>
          </fieldset>
        </div>
      </section>
      <div className="mx-3 mt-3 flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm shadow-sm sm:mx-5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <span aria-live="polite" className="rounded-full bg-blue-50 px-2.5 py-1 text-xs font-semibold tabular-nums text-blue-900">
            {selectAll ? "All matches selected" : `${selected.size.toLocaleString()} selected`}
          </span>
          <label className="flex items-center gap-2 font-medium text-slate-700">
            <input type="checkbox" checked={selectAll} disabled={saving} className="size-4 accent-blue-700"
              onChange={event => { setSelectAll(event.target.checked); setSelected(new Set()) }} />
            Select all matching calls
          </label>
        </div>
        <button type="button" disabled={saving || !destination || (!selectAll && !selected.size)}
          onClick={reassign} className="rounded-xl bg-blue-700 px-4 py-2 font-semibold text-white shadow-sm transition-colors hover:bg-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 disabled:opacity-50">
          {saving ? "Reassigning…" : selectAll ? "Reassign all matches" : "Reassign selected"}
        </button>
      </div>
      </>}
      {notice && <p role="status" className="px-5 py-2 text-sm text-emerald-700">{notice}</p>}
      {saveError && <p role="alert" className="px-5 py-2 text-sm text-red-700">{saveError}</p>}
      {loadError ? <p role="alert" className="p-5 text-sm text-red-700">{loadError}</p>
        : !page ? <p role="status" className="p-5 text-sm">{detailNeedsDate && !detailDate ? `Select a ${detailPeriod} to see call details.` : "Loading call details…"}</p>
        : !page.data.length ? <p className="p-5 text-sm">No calls match this count.</p>
        : <div className="m-3 min-h-48 flex-1 overflow-auto rounded-2xl border border-slate-200 bg-white shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 sm:m-5"
            tabIndex={0} role="region" aria-label="Customer call details">
          <table className="w-full min-w-[840px] text-left text-sm">
            <thead className="sticky top-0 z-10 border-b border-slate-200 bg-slate-100 text-xs text-blue-950"><tr>
              {(canManage ? ["Select", "Customer", "Outcome", "Details and remarks", "Follow-up (IST)", "Call staff", "Assigned staff"] : ["Customer", "Outcome", "Details and remarks", "Follow-up (IST)", "Call staff", "Assigned staff"]).map(label => (
                <th key={label} scope="col" className="px-4 py-3">{label}</th>
              ))}
            </tr></thead>
            <tbody className="divide-y divide-slate-200">
              {page.data.map(call => (
                <tr key={call._id} className={`align-top ${canMove(call) && (selectAll || selected.has(call._id)) ? "bg-blue-50" : "even:bg-slate-50 hover:bg-blue-50/50"}`}>
                  {canManage && <td className="px-4 py-3">
                    <input type="checkbox" aria-label={`Select call for ${call.customerName}`}
                      disabled={saving || selectAll || !canMove(call)}
                      checked={canMove(call) && (selectAll || selected.has(call._id))}
                      onChange={event => {
                        const checked = event.target.checked
                        setSelected(current => {
                          const next = new Set(current)
                          if (checked) next.add(call._id)
                          else next.delete(call._id)
                          return next
                        })
                      }} />
                  </td>}
                  <td className="px-4 py-3">
                    <div className="max-w-48 break-words font-semibold text-slate-950">{call.customerName}</div>
                    <div className="mt-1 text-xs text-slate-700">
                      {call.createdAt ? <>Created <time dateTime={call.createdAt}>{new Date(call.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</time> IST</>
                        : "Creation date unavailable"}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <span className="inline-block rounded-md bg-slate-100 px-2 py-1 text-xs font-semibold text-slate-800">{call.outcome}</span>
                    {call.selectedOutcome && <div className="mt-1 text-xs text-slate-600">{call.selectedOutcome}</div>}
                  </td>
                  <td className="max-w-64 whitespace-pre-wrap break-words px-4 py-3">
                    {call.softwareTrade && <div>Trade · {call.softwareTrade}</div>}
                    {call.currentSoftware && <div>Current software · {call.currentSoftware}</div>}
                    {call.serialNumber && <div>Serial number · {call.serialNumber}</div>}
                    {call.remarks || (!call.softwareTrade && !call.currentSoftware && !call.serialNumber ? "—" : null)}
                  </td>
                  <td className="px-4 py-3">{call.followUpDate ? new Date(call.followUpDate).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "—"}</td>
                  <td className="px-4 py-3">{staffNames.get(call.callStaffId || call.staffId) || "Staff unavailable"}</td>
                  <td className="px-4 py-3 font-medium text-slate-900">{call.assignment ? staffNames.get(call.assignment.staffId) || "Staff unavailable" : "Unassigned"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>}
      {(cursors.length > 1 || page?.nextCursor) && <footer className="flex shrink-0 justify-end gap-4 border-t px-5 py-3 text-sm">
        <button type="button" disabled={saving || cursors.length === 1} onClick={() => changePage(cursors.slice(0, -1))} className="text-indigo-700 disabled:opacity-50">Previous</button>
        <button type="button" disabled={saving || !page?.nextCursor} onClick={() => changePage([...cursors, page.nextCursor])} className="text-indigo-700 disabled:opacity-50">Next</button>
      </footer>}
    </dialog>
  )
}

export default function TallyCallSummary() {
  const canManage = useSelector(state => state.auth.user?.role === "Admin")
  const [report, setReport] = useState(null)
  const assignedStaff = report?.staff.filter(member => member.assignedCount > 0) ?? []
  const [error, setError] = useState("")
  const [period, setPeriod] = useState("today")
  const [date, setDate] = useState("")
  const [branch, setBranch] = useState("")
  const [detail, setDetail] = useState(null)
  const [summaryRefresh, setSummaryRefresh] = useState(0)
  const needsDate = period === "month" || period === "date"
  const ready = !needsDate || Boolean(date)

  function updateFilter(nextPeriod, nextDate) {
    setReport(null)
    setError("")
    setPeriod(nextPeriod)
    setDate(nextDate)
  }

  useEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    api.get(endpoint, {
      params: { period, date: needsDate ? date : undefined, branch: branch || undefined },
      signal: controller.signal,
    })
      .then(({ data }) => {
        if (controller.signal.aborted) return
        if (!Array.isArray(data?.staff) || !data.totals?.outcomes) throw new Error("Invalid call summary response.")
        setReport(data)
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err.response?.data?.message || "Unable to load the call summary.")
      })
    return () => controller.abort()
  }, [period, date, branch, needsDate, ready, summaryRefresh])

  return (
    <section className="h-full overflow-y-auto bg-slate-50 p-3 text-slate-900 md:p-4">
      <header className="mb-2 flex flex-wrap items-end justify-between gap-2">
        <h1 className="text-xl font-bold tracking-tight text-slate-950">Call List Summary</h1>
        <div className="flex flex-wrap gap-3">
          <label className="grid gap-1 text-xs font-semibold text-slate-700">
            Branch
            <select value={branch} onChange={event => {
              setReport(null)
              setError("")
              setBranch(event.target.value)
            }} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
              <option value="">All branches</option>
              <option value="Tally">Camet</option>
              <option value="Marg">Accuanet</option>
            </select>
          </label>
          <label className="grid gap-1 text-xs font-semibold text-slate-700">
            Date filter
            <select value={period} onChange={event => updateFilter(event.target.value, "")}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
              {dateFilters.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {needsDate && (
            <label className="grid gap-1 text-xs font-semibold text-slate-700">
              {period === "month" ? "Month" : "Date"}
              <input type={period} value={date} onChange={event => updateFilter(period, event.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" />
            </label>
          )}
        </div>
      </header>
      <div className="mb-2 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        <div title="Assigned customers with no submitted calls"
          className={metricCardClass}>
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-slate-100 text-slate-700 ring-1 ring-inset ring-black/5"><FiClock aria-hidden="true" /></span>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-slate-600">Pending Calls</div>
            <div className="text-lg font-bold leading-tight tracking-tight tabular-nums">{report?.totals.pending?.toLocaleString() ?? "—"}</div>
          </div>
        </div>
        {metrics.map(({ label, outcome, icon: Icon, tone }) => (
          <button key={label} type="button" disabled={!report} onClick={() => setDetail({ label, outcome })}
            className={`${metricCardClass} transition-shadow hover:border-blue-300 hover:shadow-md focus-visible:outline-blue-600 disabled:opacity-60`}>
            <span className={`grid size-8 shrink-0 place-items-center rounded-xl ring-1 ring-inset ring-black/5 ${tone}`}><Icon aria-hidden="true" /></span>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-600">{label}</div>
              <div className="text-lg font-bold leading-tight tracking-tight tabular-nums">{countFor(report?.totals, outcome)}</div>
            </div>
          </button>
        ))}
      </div>
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm" aria-busy={ready && !report && !error}>
        <h2 className="border-b border-slate-200 px-4 py-3 text-sm font-semibold text-blue-950">Calls by staff</h2>
        {error ? <p role="alert" className="px-4 py-6 text-sm text-red-700">{error}</p>
          : !ready ? <p className="px-4 py-6 text-sm text-slate-600">Select a {period} to see call counts.</p>
          : !report ? <p role="status" className="px-4 py-6 text-sm text-slate-600">Loading call summary…</p>
          : !assignedStaff.length ? <p className="px-4 py-6 text-sm text-slate-600">No staff have customer assignments.</p>
          : <div className="min-h-0 flex-1 overflow-auto" tabIndex={0} role="region" aria-label="Staff call counts">
            <table className="w-full min-w-[820px] text-sm">
              <caption className="px-4 py-2 text-left text-xs text-slate-600">
                Total Calls credits each submission to the staff member who made it. Outcome columns show the latest status of customers currently assigned to each staff member for the selected dates.
              </caption>
              <thead className="bg-slate-100 text-xs text-slate-700"><tr>
                <th scope="col" className="px-4 py-3 text-left">Staff member</th>
                <th scope="col" className="px-3 py-3 text-right">Assigned Calls</th>
                <th scope="col" className="px-3 py-3 text-right">Pending Calls</th>
                {metrics.map(({ label }) => <th key={label} scope="col" className="px-3 py-3 text-right">{label}</th>)}
              </tr></thead>
              <tbody className="divide-y divide-slate-100">
                {assignedStaff.map(member => <tr key={member._id} className="even:bg-slate-50">
                  <th scope="row" className="px-4 py-2.5 text-left font-medium">{member.name || "Unnamed staff member"}</th>
                  <td className="px-3 py-2.5 text-right tabular-nums">{(member.assignedCount ?? 0).toLocaleString()}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{member.pendingCount?.toLocaleString() ?? "—"}</td>
                  {metrics.map(({ label, outcome }) => <td key={label} className="px-3 py-2.5 text-right tabular-nums">{countFor(member, outcome)}</td>)}
                </tr>)}
              </tbody>
            </table>
          </div>}
      </section>
      {detail && <CallDetails detail={detail} staff={report.staff} period={period} date={date} branch={branch} canManage={canManage} onClose={() => setDetail(null)} onTransferred={() => setSummaryRefresh(value => value + 1)} />}
    </section>
  )
}
