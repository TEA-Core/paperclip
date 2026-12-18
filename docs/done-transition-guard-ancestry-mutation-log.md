# SUP-26698 mutation execution log

Date: 2026-12-18
Runtime: node:24.22.3-bookworm Docker, --cpus 4, --memory 8g, --user 1000:1000, one job at a time.
Oracle: existing DB-backed done-transition guard suites with the real service and mocked forge/credential/git boundaries.

(a) Accept a forge-reported non-ancestor
Mutation: ancestry.nonAncestorShas.length > 0 changed to < 0.
Test selector: maps GitHub compare status ahead
Observed: FAIL, expected allowed=false but received true; 1 failed, 22 skipped.
Restored: yes.

(b) Refuse an unmeasurable response
Mutation: GitHubHttpError classified as not_ancestor instead of unmeasured/http status.
Test selector: keeps the close fail-open and audits 5xx
Observed: FAIL, expected allowed=true but received false; 1 failed, 22 skipped.
Restored: yes.

(c) Drop the unmeasured audit row
Mutation: unmeasured.length > 0 changed to < 0.
Test selector: keeps the close fail-open and audits transport error
Observed: FAIL, expected one audit row but received zero; 1 failed, 22 skipped.
Restored: yes.

(d) Make an audit-write failure change the outcome
Mutation: writeAuditLog rethrew the activity-log error after logging it.
Test selector: keeps the branch-absent outcome when the unmeasured-ancestry audit write fails
Observed: FAIL with injected "activity store unavailable"; 1 failed, 876 skipped.
Restored: yes.

(e) Perform the forge call under the terminal issue-row lock
Initial attempts: an added pre-guard transaction did not distinguish an unrelated earlier route lock (test passed); a terminal-lock call with invalid tx/override scope failed HTTP 500 before the placement assertion. Neither is claimed as a kill.
Final mutation: initial guard received closeComment=null and a second real guard evaluation with the close comment was inserted immediately after terminal getByIdForUpdate, while holding that lock.
Test selector: performs the branch-absent ancestry read before the terminal issue-row lock
Observed: FAIL on the placement assertion, events=['ancestry'] lacked the required later 'lock'; HTTP close itself remained 200; 1 failed, 133 skipped.
Restored: yes.

(f) Deduplicate before repository filtering
Mutation: record each SHA's first citation before testing whether that citation applies to the delivery repository.
Test selector: checks each distinct applicable SHA once after repository filtering
Expected kill: a foreign-qualified citation followed by an unqualified citation would incorrectly allow the close.

(g) Restore the ten-SHA ancestry cap
Mutation: check only citations.slice(0, 10).
Test selectors: refuses a non-ancestor citation in position 11, 12, and 50
Expected kills: each selector would incorrectly allow the close.

(h) Remove the total ancestry deadline
Mutation: do not abort the shared ancestry controller after 8 seconds.
Test selector: bounds ancestry concurrency and audits every SHA unfinished at the total deadline
Expected kill: the guard would remain pending after the clock advances.

(i) Drop deadline-expired audit results
Mutation: omit checked SHAs without a completed ancestry outcome from the unmeasured results.
Test selector: bounds ancestry concurrency and audits every SHA unfinished at the total deadline
Expected kill: the close would lack the separate audit results for all 8 unfinished SHAs.

(j) Remove the 200-SHA sanity ceiling
Mutation: schedule every parsed applicable citation.
Test selector: audits citations beyond the 200-SHA sanity ceiling as unmeasured
Expected kill: 201 forge reads would run and no sanity-ceiling audit would be written.

Observed kills claimed: 5/5 retained executed mutants (a-e). Mutants f-j are recorded as pending execution and are not claimed.
