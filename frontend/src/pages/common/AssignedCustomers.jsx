import { useEffect, useState } from "react"
import { FiMail, FiMapPin, FiPhone, FiUser } from "react-icons/fi"
import api from "../../api/api"
import { softwareTrades } from "../../utils/softwareTrades"

const endpoint = "/reports/assigned-customers"
const notYetCalledOutcome = "Not Yet Called"
const priorityOutcomes = ["Not Interested", "Do Not Call", "Convert to Lead"]
const emptyCall = {
  outcome: "", followUpDate: "", remarks: "",
  softwareTrade: "", currentSoftware: "", serialNumber: "",
}
const outcomeTiles = [
  ["Not Interested", "border-rose-200 bg-rose-50 text-rose-900"],
  ["Do Not Call", "border-red-300 bg-red-100 text-red-950"],
  ["Convert to Lead", "border-sky-200 bg-sky-50 text-sky-900"],
  [notYetCalledOutcome, "border-slate-300 bg-slate-100 text-slate-900"],
  ["Interested", "border-emerald-200 bg-emerald-50 text-emerald-900"],
  ["No Answer", "border-amber-200 bg-amber-50 text-amber-900"],
]
const inputClass = "mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
const avatarTones = [
  "bg-violet-100 text-violet-700",
  "bg-teal-100 text-teal-800",
  "bg-sky-100 text-sky-800",
  "bg-rose-100 text-rose-700",
  "bg-amber-100 text-amber-800",
]

function tileForOutcome(outcome, groups) {
  return Object.entries(groups).find(([, values]) => values.includes(outcome))?.[0]
}

export default function AssignedCustomers() {
  const [report, setReport] = useState({ data: [], total: 0, outcomeCounts: {}, outcomes: [], nextCursor: null })
  const [cursors, setCursors] = useState([null])
  const [selected, setSelected] = useState(null)
  const [draft, setDraft] = useState(emptyCall)
  const interested = report.outcomeGroups?.Interested?.includes(draft.outcome)
  const outcomeGroups = report.outcomeGroups ?? {}
  const dropdownGroups = [
    ...priorityOutcomes.filter(outcome => Object.hasOwn(outcomeGroups, outcome)),
    ...Object.keys(outcomeGroups).filter(outcome => !priorityOutcomes.includes(outcome)),
  ]
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState("")
  const [saveError, setSaveError] = useState("")
  const [notice, setNotice] = useState("")
  const [historyOutcome, setHistoryOutcome] = useState(notYetCalledOutcome)
  const [historyCursors, setHistoryCursors] = useState([null])
  const [history, setHistory] = useState({ data: [], counts: {}, nextCursor: null })
  const [historyLoading, setHistoryLoading] = useState(true)
  const [historyError, setHistoryError] = useState("")
  const [historyRefresh, setHistoryRefresh] = useState(0)
  const historyCursor = historyCursors.at(-1)
  const cursor = cursors.at(-1)
  const listOutcome = historyOutcome || notYetCalledOutcome
  const showCallTable = Boolean(historyOutcome && historyOutcome !== notYetCalledOutcome)

  useEffect(() => {
    function refreshOnFocus() {
      setHistoryRefresh(value => value + 1)
    }
    window.addEventListener("focus", refreshOnFocus)
    return () => window.removeEventListener("focus", refreshOnFocus)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setLoadError("")
    api.get(endpoint, {
      params: { after: cursor || undefined, outcome: listOutcome },
      signal: controller.signal,
    })
      .then(({ data }) => {
        if (!Array.isArray(data?.data) || !Array.isArray(data.outcomes) || !data.outcomeCounts) throw new Error("Invalid report response.")
        if (controller.signal.aborted) return
        setReport(data)
        setSelected(current => current ? data.data.find(customer => customer._id === current._id) ?? null : null)
      })
      .catch(error => {
        if (!controller.signal.aborted) setLoadError(error.response?.data?.message || "Unable to load your assigned customers.")
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [cursor, historyRefresh, listOutcome])

  useEffect(() => {
    if (!showCallTable) {
      setHistoryError("")
      return
    }
    const controller = new AbortController()
    setHistoryLoading(true)
    setHistoryError("")
    api.get(`${endpoint}/calls`, {
      params: { outcome: historyOutcome || undefined, before: historyCursor || undefined },
      signal: controller.signal,
    }).then(({ data }) => {
      if (controller.signal.aborted) return
      if (!Array.isArray(data?.data) || !data.counts) throw new Error("Invalid call history response.")
      setHistory(data)
    }).catch(error => {
      if (!controller.signal.aborted) setHistoryError(error.response?.data?.message || "Unable to load your call history.")
    }).finally(() => {
      if (!controller.signal.aborted) setHistoryLoading(false)
    })
    return () => controller.abort()
  }, [showCallTable, historyOutcome, historyCursor, historyRefresh])

  function openCall(customer) {
    setSelected(customer)
    setDraft(emptyCall)
    setSaveError("")
    setNotice("")
  }

  function changePage(next) {
    openCall(null)
    setCursors(next)
  }

  async function saveCall(event) {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setSaveError("")
    try {
      const { data } = await api.post(`${endpoint}/${selected._id}/calls`, {
        outcome: draft.outcome,
        ...(interested ? {
          followUpDate: draft.followUpDate ? new Date(`${draft.followUpDate}+05:30`).toISOString() : null,
          remarks: draft.remarks,
          softwareTrade: draft.softwareTrade, currentSoftware: draft.currentSoftware, serialNumber: draft.serialNumber,
        } : {}),
      })
      if (!data?.id) throw new Error("Call save was not confirmed.")
      setNotice(`Call saved for ${selected.Contactperson || selected.Customer}.`)
      setCursors([null])
      const tileOutcome = tileForOutcome(draft.outcome, outcomeGroups)
        ?? (outcomeTiles.some(([outcome]) => outcome === data.tileOutcome) ? data.tileOutcome : historyOutcome)
      setHistoryOutcome(tileOutcome)
      setHistoryCursors([null])
      setHistoryRefresh(value => value + 1)
      setDraft(emptyCall)
      setSelected(null)
    } catch (error) {
      setSaveError(error.response?.data?.message || "Unable to save call details.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="flex h-full min-h-0 flex-col overflow-y-auto bg-[#ADD8E6] md:overflow-hidden p-4 text-slate-900 md:p-6">
      <div className="grid gap-4 md:min-h-0 md:flex-1 md:grid-cols-[minmax(230px,300px)_minmax(0,1fr)]">
        <section className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          <h2 className="flex items-center justify-between gap-2 bg-gradient-to-r from-indigo-950 to-blue-900 px-4 py-3 text-sm font-semibold tracking-tight text-white">
            My Calling List
            {!loadError && !loading && <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-xs font-semibold tabular-nums ring-1 ring-inset ring-white/20">{report.total.toLocaleString()}</span>}
          </h2>
          {loadError ? <p role="alert" className="p-4 text-red-700">{loadError}</p>
            : loading ? <p role="status" className="p-4">Loading customers…</p>
            : !report.data.length ? <p className="p-4 text-slate-600">{showCallTable ? "No customers with this outcome." : "No uncalled customers on this page."}</p>
            : <ul className="max-h-[45vh] min-h-0 flex-1 space-y-1 overflow-y-auto p-2 md:max-h-none">
              {report.data.map((customer, index) => (
                <li key={customer._id} className={`flex items-center justify-between gap-2 rounded-lg border-l-2 px-2.5 py-2 transition-colors ${selected?._id === customer._id ? "border-indigo-600 bg-indigo-50" : "border-transparent bg-white hover:bg-slate-50"}`}>
                  <div className="flex min-w-0 items-center gap-3">
                    <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-full ${avatarTones[index % avatarTones.length]}`}>
                      <FiUser aria-hidden="true" />
                    </span>
                    <div className="min-w-0 break-words">
                      <p className="text-sm font-semibold leading-snug text-slate-950">{customer.Customer || customer.Contactperson}</p>
                      <p className="text-xs leading-snug tabular-nums text-slate-600">{[customer.Company || (customer.Customer && customer.Contactperson), customer.Mobilenumber || customer.ContactNumber || customer.Phone2].filter(Boolean).join(" · ")}</p>
                    </div>
                  </div>
                  <button type="button" disabled={saving} aria-pressed={selected?._id === customer._id} aria-label={`Call ${customer.Customer || customer.Contactperson}`} onClick={() => { if (selected?._id !== customer._id) openCall(customer) }} className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-blue-50 text-blue-800 ring-1 ring-inset ring-blue-200 transition-colors hover:bg-blue-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 aria-pressed:bg-blue-700 aria-pressed:text-white disabled:opacity-50">
                    <FiPhone aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>}
          {(!loading && (cursors.length > 1 || report.nextCursor)) && <div className="mt-auto flex shrink-0 justify-between border-t px-4 py-3 text-sm">
            <button type="button" disabled={saving || cursors.length === 1} onClick={() => changePage(cursors.slice(0, -1))} className="text-blue-700 disabled:text-slate-400">Previous</button>
            <span>Page {cursors.length}</span>
            <button type="button" disabled={saving || !report.nextCursor || Boolean(loadError)} onClick={() => changePage([...cursors, report.nextCursor])} className="text-blue-700 disabled:text-slate-400">Next</button>
          </div>}
        </section>

        <div className="flex min-h-0 min-w-0 flex-col gap-4">
          <h1 className="shrink-0 text-xl font-bold tracking-tight text-slate-950">Call List</h1>
          <div className="grid shrink-0 auto-rows-fr grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6" aria-label="Call outcomes">
            {outcomeTiles.map(([outcome, tone], index) => (
              <button key={outcome} type="button" disabled={saving} aria-pressed={historyOutcome === outcome}
                onClick={() => {
                  setHistoryOutcome(current => current === outcome ? "" : outcome)
                  setHistoryCursors([null])
                  changePage([null])
                }}
                className={`flex min-h-16 min-w-0 flex-col justify-between gap-1 rounded-xl border px-3 py-2.5 text-left shadow-sm hover:shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-600 ${tone} ${historyOutcome === outcome ? "ring-2 ring-indigo-600" : ""}`}>
                <span className={`block text-xs ${index < 3 ? "font-bold" : "font-semibold"}`}>{outcome}</span>
                <span className="text-xl font-bold tracking-tight tabular-nums">{loadError ? "—" : report.outcomeCounts[outcome] ?? (loading ? "—" : 0)}</span>
              </button>
            ))}
          </div>
          {notice && <p role="status" className="shrink-0 text-emerald-700">{notice}</p>}
          {historyError && <p role="alert" className="shrink-0 text-sm text-red-700">{historyError}</p>}
          <div className="min-h-0 min-w-0 md:overflow-y-auto">
            {showCallTable && !selected ? <section className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
              <h2 className="border-b border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold">{historyOutcome} Call History</h2>
              {historyLoading ? <p role="status" className="p-4 text-sm">Loading calls…</p> : !historyError && (
                history.data.length ? <div className="min-h-0 flex-1 overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
                  tabIndex={0} role="region" aria-label={`${historyOutcome} call history`}>
                  <table className="w-full min-w-[620px] text-left text-sm leading-snug text-slate-700">
                    <thead className="sticky top-0 border-b border-slate-300 bg-slate-100 text-xs text-blue-950 shadow-sm"><tr>
                      <th scope="col" className="px-4 py-2">Customer name</th>
                      <th scope="col" className="px-4 py-2">Call date (IST)</th>
                      <th scope="col" className="px-4 py-2">Status</th>
                      <th scope="col" className="px-4 py-2">Follow-up date (IST)</th>
                      <th scope="col" className="px-4 py-2">Details and remarks</th>
                    </tr></thead>
                    <tbody className="divide-y divide-slate-200/80">
                      {history.data.map(call => <tr key={call._id} className="even:bg-slate-50/70 hover:bg-blue-50">
                        <td className="max-w-48 break-words px-4 py-2 font-semibold text-slate-950">{call.customerName}</td>
                        <td className="px-4 py-2 tabular-nums">{call.createdAt ? new Date(call.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "—"}</td>
                        <td className="max-w-48 break-words px-4 py-2">
                          <div className="font-semibold text-slate-950">{call.status ?? call.outcome}</div>
                          {call.status && call.outcome && call.status !== call.outcome && (
                            <div className="mt-1 text-xs text-slate-600">{call.outcome}</div>
                          )}
                        </td>
                        <td className="px-4 py-2 tabular-nums">{call.followUpDate ? new Date(call.followUpDate).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "—"}</td>
                        <td className="max-w-64 whitespace-pre-wrap break-words px-4 py-2">
                          {call.softwareTrade && <div>Trade · {call.softwareTrade}</div>}
                          {call.currentSoftware && <div>Current software · {call.currentSoftware}</div>}
                          {call.serialNumber && <div>Serial number · {call.serialNumber}</div>}
                          {call.remarks || (!call.softwareTrade && !call.currentSoftware && !call.serialNumber ? "—" : null)}
                        </td>
                      </tr>)}
                    </tbody>
                  </table>
                </div> : <p className="p-4 text-sm text-slate-600">No calls with this outcome.</p>
              )}
              {!historyLoading && !historyError && (historyCursors.length > 1 || history.nextCursor) && (
                <div className="flex shrink-0 justify-end gap-4 border-t px-4 py-2 text-sm">
                  <button type="button" disabled={historyCursors.length === 1} onClick={() => setHistoryCursors(value => value.slice(0, -1))} className="text-indigo-700 disabled:text-slate-400">Previous calls</button>
                  <button type="button" disabled={!history.nextCursor} onClick={() => setHistoryCursors(value => [...value, history.nextCursor])} className="text-indigo-700 disabled:text-slate-400">Next calls</button>
                </div>
              )}
            </section> : historyOutcome === notYetCalledOutcome && !selected ? <div className="flex items-center justify-center rounded-xl border border-dashed border-slate-400 bg-white/70 px-4 py-10 text-center text-sm text-slate-700">
              Customers in the calling list have not been contacted yet. Select a phone icon to record their first call.
            </div> : selected ? <section className="min-h-0 overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-sm">
              <header className="rounded-t-xl border-b border-indigo-100 bg-gradient-to-r from-indigo-50 to-teal-50 px-5 py-4">
                <div className="flex items-center gap-3">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-indigo-100 text-indigo-700"><FiUser aria-hidden="true" /></span>
                  <div className="min-w-0 break-words">
                    <h2 className="text-lg font-semibold leading-tight">{selected.Contactperson || selected.Customer}</h2>
                    <p className="text-sm text-slate-600">{selected.Company || (selected.Contactperson && selected.Customer)}</p>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-xs text-slate-700">
                  {[
                    ["Mobile number", selected.Mobilenumber],
                    ["Phone 1", selected.ContactNumber],
                    ["Phone 2", selected.Phone2],
                  ].filter(([, number]) => number).map(([label, number]) => (
                    <span key={label} className="inline-flex items-center gap-1.5 rounded-md bg-teal-100 px-2.5 py-1.5 font-medium text-teal-900">
                      <FiPhone aria-hidden="true" className="shrink-0" />{label} · {number}
                    </span>
                  ))}
                  {(selected.Gstno || selected.gstNo) && <span className="inline-flex items-center rounded-md bg-slate-100 px-2.5 py-1.5 font-medium">GSTIN · {selected.Gstno || selected.gstNo}</span>}
                  {selected.Emailid && <span className="inline-flex min-w-0 items-center gap-1.5 break-all rounded-md bg-violet-100 px-2.5 py-1.5 font-medium text-violet-900"><FiMail aria-hidden="true" className="shrink-0" />{selected.Emailid}</span>}
                  {(selected.Address || selected.address2 || selected.address3) && <span className="inline-flex min-w-0 items-center gap-1.5 break-words rounded-md bg-sky-100 px-2.5 py-1.5 font-medium text-sky-900"><FiMapPin aria-hidden="true" className="shrink-0" />{[selected.Address, selected.address2, selected.address3].filter(Boolean).join(", ")}</span>}
                  {selected.location && <span className="inline-flex items-center gap-1.5 rounded-md bg-sky-100 px-2.5 py-1.5 font-medium text-sky-900"><FiMapPin aria-hidden="true" className="shrink-0" />City · {selected.location}</span>}
                </div>
              </header>
              {selected.latestCall && <div className="space-y-1 border-b border-slate-200 bg-slate-50 px-5 py-3 text-sm">
                <p className="font-semibold">Latest outcome · {selected.latestCall.outcome}</p>
                {selected.latestCall.followUpDate && <p>Follow-up (IST) · {new Date(selected.latestCall.followUpDate).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</p>}
                {selected.latestCall.remarks && <p className="whitespace-pre-wrap break-words">{selected.latestCall.remarks}</p>}
              </div>}
              <form onSubmit={saveCall} className="p-4 sm:p-6">
                <fieldset disabled={saving} className="mx-auto max-w-3xl space-y-5">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="block min-w-0 text-sm font-medium">Call outcome
                      <select required value={draft.outcome} onChange={event => setDraft({ ...draft, outcome: event.target.value })} className={inputClass}>
                        <option value="">Select outcome</option>
                        {dropdownGroups.map(tile => outcomeGroups[tile].length === 1
                          ? <option key={tile} className={priorityOutcomes.includes(tile) ? "font-semibold" : undefined}>{outcomeGroups[tile][0]}</option>
                          : <optgroup key={tile} label={tile}>
                            {outcomeGroups[tile].map(outcome => <option key={outcome}>{outcome}</option>)}
                          </optgroup>)}
                      </select>
                    </label>
                    {interested && <label className="block min-w-0 text-sm font-medium">Follow-up date (IST)
                      <input type="datetime-local" min={`${new Date(Date.now() + (24 * 60 + 330) * 60_000).toISOString().slice(0, 10)}T00:00`}
                        value={draft.followUpDate} onChange={event => setDraft({ ...draft, followUpDate: event.target.value })} className={inputClass} />
                    </label>}
                  </div>
                  {interested && <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                    <label className="min-w-0 text-sm font-medium sm:col-span-2 xl:col-span-1">Trade
                      <select value={draft.softwareTrade} onChange={event => setDraft({ ...draft, softwareTrade: event.target.value })} className={inputClass}>
                        <option value="">Select trade</option>
                        {softwareTrades.map(trade => <option key={trade}>{trade}</option>)}
                      </select>
                    </label>
                    <label className="min-w-0 text-sm font-medium">Current software
                      <input value={draft.currentSoftware} maxLength={200} onChange={event => setDraft({ ...draft, currentSoftware: event.target.value })} className={inputClass} />
                    </label>
                    <label className="min-w-0 text-sm font-medium">Serial number
                      <input value={draft.serialNumber} maxLength={200} onChange={event => setDraft({ ...draft, serialNumber: event.target.value })} className={inputClass} />
                    </label>
                  </div>}
                  {interested && <label className="block text-sm font-medium">Remarks
                    <textarea rows={3} maxLength={4000} value={draft.remarks} onChange={event => setDraft({ ...draft, remarks: event.target.value })} className={inputClass} />
                  </label>}
                  {saveError && <p role="alert" className="text-sm text-red-700">{saveError}</p>}
                  <div className="flex justify-end border-t border-slate-200 pt-4">
                    <button type="submit" disabled={!draft.outcome} className="rounded-lg bg-indigo-700 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-60">{saving ? "Saving…" : "Save call"}</button>
                  </div>
                </fieldset>
              </form>
            </section> : <div className="hidden rounded-xl border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-600 md:block">
              Select a customer’s phone icon to open the call form.
            </div>}
          </div>
        </div>
      </div>
    </section>
  )
}
