# Inspect delivery changes in the browser

The source workbench now offers **Inspect deliveries** after a complete run. It compares a selected variant with the clear-road baseline by default, or compares two saved plans directly, without running the simulation again. This is a **source-only milestone**: no deployment or accessibility certification is implied. Later bounded native checks are recorded in [CSV verification](DELIVERY_CSV.md) and [search and ordering](DELIVERY_SEARCH.md).

## Find the difference hidden by a total

1. Run the experiment, then choose **Inspect deliveries** beside **Review results**.
2. Choose a variant inside the dialog. The workbench's selected variant follows that choice; its schedules and results are not edited.
3. Start with **Changed outcomes**, or choose **Status changes**, **Same-status arrival changes** or **All deliveries**.
4. Read baseline → variant for status, arrival, service completion and lateness. Every time is in seconds; signed changes are variant minus baseline.
5. Search by job, vehicle or node ID, and optionally order by **Largest arrival delay**. Default order remains the input order.
6. Use **Previous 20** and **Next 20** to inspect the other matching deliveries. These are pages, not a top-20-only sample. [Exact matching, ordering and limits](DELIVERY_SEARCH.md).

The complete summary always counts every delivery. A live status gives the page range, filtered count, total count and count excluded by the selected filter. The default changed-only view does not imply that unchanged work is absent. **All deliveries** includes it.

For the bundled `meridian-experiment.json`, `market-05` has 125 changed outcomes among 192 jobs: 118 status changes and seven same-status arrival changes. The timing-only filter exposes those seven directly. For `job-01-4`, arrival changes from 690 s to 741 s (+51 s) while both outcomes remain on time. Service completion changes from 710 s to 761 s. These values come from the completed simulation, not an estimate from the map.

For the tiny example, `close-at-10` shows on-time → late, arrival 20 s → 26 s, service completion 23 s → 29 s, and lateness 0 s → 4 s. `close-at-11` has no changed outcomes; select **All deliveries** to see its unchanged job.

## Compare two saved plans

In the source workbench, import the bundled [Meridian experiment](../examples/meridian-experiment.json)
and finish the run. Open **Inspect deliveries**. For **Candidate plan**, choose
**Market Bridge at 10:00**. For **Reference plan**, choose **Market Bridge at 05:00**.
The resulting candidate has 12 fewer late deliveries but 65 later arrivals;
46 are earlier and 81 unchanged. The metrics show distance, late, unreachable
and completed work for both sides with signed differences. Missing arrivals
are counted separately from unchanged arrivals. A reduction in completed
deliveries adds a coverage note even when late counts go down.

- The reference can be clear roads or any saved plan other than the candidate.
  Choosing the current named reference as candidate swaps the two plans.
  A different candidate keeps the existing reference. A reference change alone
  does not change the workbench's selected variant or replay time.
- Rows read **reference → candidate**, with signed change **candidate minus
  reference**. Search and order still apply to all matching evidence before
  paging. Changes to either plan reset to the first page, retaining the query,
  filter and ordering.
- **Replay reference arrival** and **Replay candidate arrival** open the same
  two plans side by side. Either action selects the delivery's vehicle, pauses
  both maps at that side's exact arrival and uses each plan's own ledger and
  closure schedule. A side without a recorded arrival has no replay action.
  **Return to delivery comparison** restores both plans, search, order, page and
  the exact arrival action without rewinding replay. A fresh **Inspect
  deliveries** still starts with the clear-road baseline.
- ### Share totals without listing deliveries

Use **Download totals only** in the source workbench to save plain text for
the entire displayed reference/candidate pair. It includes completed, late
and unreachable totals, arrival direction counts, deadline changes and
reachability changes. The names of the plans and experiment, IDs, routes,
the typed search and individual delivery rows are not in this file. Filtering,
sorting and paging do not change it. Clear roads is identified as such; saved
plans are described only by their role in the comparison.

For synthetic Meridian, compare the 5-minute and 10-minute Market Bridge
plans. The smaller late total (118 → 106) does not mean all deliveries
improved: 65 still arrived later. Small aggregates can still disclose
information; inspect the exported text before sharing. It is neither a
redacted dataset nor independently verifiable evidence. The JSON export
below is for reviewers allowed to see all inputs.

**Download all deliveries CSV** writes `detourlab-variant-comparison.csv`
  with both plan identities and all job rows in original input order. For
  machine-readable JSON and the same exact comparison values, use the
  [named-plan CLI](VARIANT_COMPARISON.md). The legacy baseline CSV is unchanged.

Focused source checks cover both directions, an unreachable side, tied names,
complete CSV, result invalidation, stale row actions and replay restoration.
The existing [CSV](DELIVERY_CSV.md) and [return](DELIVERY_RETURN.md) Chromium
harnesses now include a trusted keyboard path, actual named downloads checked
row-by-row against the CLI JSON, and named-pair replay/return. Those harnesses
do not certify OS file dialogs, assistive technology, physical devices, other
browser engines, or hosted deployment.

### Follow the same vehicle through both plans

For a hand-check, import the [four-node example](../examples/minimal-experiment.json).
Use **Close at 10 s** as reference and **Close at 11 s** as candidate. The
reference detours via D and reaches C at 26 s; the candidate enters B → C
before it closes and arrives at 20 s. Replay either arrival, then move the
shared clock to 15 s to see the routes and vehicle positions diverge. **Show
events → Scheduled closures** lists the reference's 10 s cutoff and the
candidate's 11 s cutoff, even though both schedules use the same closure ID.

The named split is temporary. Both panes share time, vehicle and zoom. Route
stats compare the displayed plans; status and stop details describe the
candidate. Fleet cards above the maps still show final clear-road deltas.
**Restore clear-road replay** returns to the ordinary split at the current
time, leaving the delivery return point available. Another map mode, another
candidate, an edit or a new run clears the named replay. Browser replay
bookmarks keep their existing format: restore clear-road replay before saving.
This is a vehicle-ledger view, not a trace attributed to a particular delivery.

## What the numbers mean

- `src/browser-impact.js` reuses `copyCompletedResults` and the same `projectJobOutcomes` function as the [CLI impact report](JOB_IMPACT.md). Existing metrics and signed aggregate deltas are copied without recalculation. Job differences retain exact JavaScript numeric values without display rounding.
- Job identity, assignment, destination, deadline and order come from the current validated experiment. Completed ledgers are checked using the shared report boundary. This checks internal consistency, not authenticity or engine provenance.
- Changed means status, arrival or service completion differs. Same-status arrival changes can remain within an arrival deadline and therefore disappear from aggregate lateness counts.
- **Not reached** represents an unreachable timing's explicit null. **Not comparable** represents a difference with at least one unreachable side. Neither is zero, an improvement or proof that no delay exists.
- The summary also shows baseline and variant completed/unreachable counts. Reduced distance or fewer late deliveries can reflect skipped work rather than a better plan.
- Empty experiments and empty filtered views have separate explanations. A no-match filter still reports total work and offers **All deliveries**.

This inspector is an outcome comparison. It does not infer per-delivery routes, edge distances or which closure caused a downstream delay. Unchanged outcomes do not establish unchanged paths. It evaluates no acceptance thresholds and makes no authenticated build-identity claim. The model, import/export format and headless reports remain unchanged.

## Bounded evidence and lifecycle

At most **20 body rows** are rendered per page, up to the existing 2,000-job input limit. Every row remains reachable through pagination. Filters operate over complete projected evidence. Search narrows the selected filter; optional arrival-delay ordering leaves incomparable deltas last. Changing filter, query, ordering or variant returns to the first page. Repeated activation of an already open inspector preserves the current page rather than rebuilding it.

The app holds references to the completed input and result set. A committed edit, successful import, reset, lesson transition, cancellation or rerun removes the old rows immediately and disables the inspection controls. Completion does not silently refill an already invalidated dialog; close and reopen it to inspect the new run. Stale Worker messages cannot reinstate old rows. A rejected import or mutation leaves the previous valid run intact.

Closing or Escape discards the inspection view. Reopening starts with changed outcomes, an empty query and input ordering. Replay time does not change final delivery evidence, and inspection pauses playback. Variant selection reuses the same completed result set and does not start a Worker. No data is uploaded. For complete portable evidence, close the inspector and use **Review results** to download the full JSON bundle.

## Keyboard and presentation

The inspector uses a named native dialog, native labeled selects and buttons, a captioned semantic table, scoped row/column headings, and text-only imported labels. Opening focuses the heading. Tab containment excludes disabled or hidden controls. The table's named scroll region is focusable so wide timing columns are not pointer-only. A page button that becomes disabled hands focus to the other available page action, or a filter when needed. Invalidation moves focus to Close before disabling the active control.

Escape and Close return to **Inspect deliveries**, or **Run all variants** if the former is disabled. Deferred close events cannot reclaim focus after the dialog reopens. Space inside the dialog does not toggle background playback. The new CSS introduces no animation and does not override the existing global reduced-motion rules. This design and automated handler evidence are not a native keyboard, screen-reader, mobile or reduced-motion pass.

## Reproduce source checks

```sh
node --test tests/browser-impact.test.js tests/browser-impact-ui.test.js tests/named-impact-ui.test.js
npm run check
node scripts/verify-dist.js
```

Focused tests cover exact CLI/report parity for all tiny and Meridian variants; 125/118/seven distinct counts; every filtered page and all 2,000 supported jobs; unreachable nulls; fractional engine tolerance; no simulation or mutation; stale/edit/import/cancel/reset/lesson/repeated-run flows; forced disabled dispatch; safe imported labels; keyboard focus, Escape and deferred close notifications; and bounded errors.

Before claiming a native-browser release, separately exercise actual keyboard traversal and focus visibility, horizontal table scrolling, last/first page transitions, Escape/reopen, selection and filter announcements with assistive technology, 200% zoom, narrow/mobile layouts, reduced motion and other browsers. Run native import/recompute/cancel paths too. The original source milestone had no native evidence; later bounded Chromium observations and screenshots are linked above. Those do not close the remaining checks.

## Isolate the outcome you need to investigate

Use **Later arrivals** to isolate comparable positive arrival delays, whether or
not the delivery became late. Choose **Largest arrival delay** to see the
largest changes first. For the Meridian 5-minute → 10-minute pair, there are
65 matching deliveries; searching for `job-11-4` shows one 84-second delay.

**Newly unreachable deliveries** shows stops reached by the reference but not
the candidate. **Recovered deliveries** shows the opposite transition. A
stop reached by neither plan appears in neither filter. These separate views
can expose changed coverage even when the two plans complete the same number
of deliveries. All three filters work with a saved reference or the implicit
clear-road baseline.

**Newly late deliveries** means on time in the reference and late in the
candidate. **Back on time** means late in the reference and on time in the
candidate. These counts exclude unreachable deliveries, which can otherwise
make a plan's total late count look better even when it serves fewer stops.
The summary reports both directions for the whole pair, not just visible rows.

For Meridian, compare **Market Bridge at 05:00** with **10:00**: 12
deliveries go back on time and none become newly late. Reverse the pair, select
**Newly late deliveries**, and choose **Most overdue in candidate**. The first
row is `job-05-5`, 121 seconds past its deadline. This order uses absolute
candidate lateness, not the candidate-minus-reference arrival shift. On-time
stops have zero lateness; unreachable stops have no value and sort last, not
as zero. Neither order ranks overall severity.

Search and pagination are local display controls. Replay and Return preserve
the filter without restarting the simulation. CSV and named comparison
evidence JSON still include every delivery, even when no filtered rows appear.

## Export a matching review cohort

In **Inspect deliveries**, choose an outcome filter, optional ID search and an
ordering. Choose **Download matching deliveries CSV** below the table to export
**every matching row**, from all pages in the displayed order. An empty
selection cannot produce a file. For example, the Meridian
5-minute → 10-minute pair exports 65 rows under **Later arrivals**, not just
the 20 visible at once. For deadline review, select **Newly late deliveries**
and order by **Most overdue in candidate**.

The file includes delivery, vehicle and destination IDs, plan names and
timings, plus the filter, order, matching row count and full comparison count.
It records whether a search was applied, but not the typed search text. It
does not include experiment inputs, schedules or other plans. This is a local
download, not a redaction tool or independently verifiable evidence. Share it only
with people who should see those IDs, names and outcomes.

**Download all deliveries CSV** and **Download comparison evidence JSON**
contain the complete comparison for the selected reference, even when the
screen is filtered. Use evidence JSON if a reviewer should independently
recompute results offline and is allowed to see the full experiment.

## Reopen the same review with a profile

In **Inspect deliveries**, choose **Save review profile** below the table.
A profile carries the candidate ID, saved reference ID or clear-road baseline, filter,
typed search, ordering and a SHA-256 of the canonical experiment. Unlike the
matching CSV, it **does include the typed search**, which may contain a delivery
ID. It does not contain the experiment, schedules or outcomes. Only share it
where those identifiers and the typed search may be shared.

To reopen it, import the same experiment normally, let it finish, return to
**Inspect deliveries**, and choose **Open review profile**. On a matching
completed experiment, the inspector restores both saved plans and controls
from page one without replacing the experiment or rerunning the simulation.
A mismatch or invalid profile leaves the current view in place. New navigation
wins over a pending file read. Named comparisons still use version 1. A
clear-road profile uses version 2 with a null reference, not the ID of a saved
plan. Older versions of the app cannot open it.

For a baseline example, run Meridian and select **Market Bridge at 10:00**
against **Clear-road baseline**. Choose **Later arrivals** and search for
`job-11-4`. It arrives at 726 s with clear roads and at 896 s in the candidate,
170 s later and 117 s past its deadline. Saving and reopening the profile
restores that exact comparison without having to add a clear-road plan.

Profiles are local UTF-8 JSON files limited to 2 KiB and require Web Crypto.
The fingerprint binds the saved view to the same canonical input, not to an
author, a build, or verified simulation outputs. For independent recomputation,
share **Download comparison evidence JSON** if the recipient may see the
complete experiment.

## Complete CSV download

The source inspector now offers **Download all deliveries CSV**. It exports the
selected variant's full completed comparison regardless of filter, search, ordering or page,
using the same deterministic serializer as the CLI. [Format, text precautions
and verification](DELIVERY_CSV.md) distinguish this source feature from hosted
deployment and spreadsheet-product testing.

## Continue from a row into replay

In the default comparison, the arrival cell provides separate baseline and variant replay actions for
recorded arrivals. A choice closes the inspector, selects the delivery’s vehicle
and pauses the synchronized maps at that exact timestamp. Null arrivals have no
action. [Navigation semantics, safeguards and evidence](DELIVERY_REPLAY.md).
This selects the existing vehicle replay, not a per-delivery route or a causal
explanation of the delay.
