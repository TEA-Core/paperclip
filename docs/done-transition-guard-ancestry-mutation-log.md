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
Initial non-faithful surrogate: moving insertion before the owner/repo filter without a separate seen set left the SHA eligible for checking; the named test passed. This surrogate is not claimed as a kill or as the specified mutant.
Final mutation: add a seen set and mark each SHA seen before testing whether its citation applies to the delivery repository, then deduplicate later citations against that set.
Test selector: checks each distinct applicable SHA once after repository filtering
Observed: FAIL, a foreign-qualified citation followed by an unqualified citation incorrectly allowed the close; expected allowed=false and citedShas=[sha], received allowed=true. 1 failed, 27 skipped.
Restored: yes; `git diff --exit-code` and `git status --short` were empty.

(g) Restore the ten-SHA ancestry cap
Mutation: check only citations.slice(0, 10).
Test selectors: refuses a non-ancestor citation in position 11, 12, and 50
Observed: all 3 tests FAILED; each expected allowed=false with the final cited SHA but received allowed=true. 3 failed, 25 skipped.
Restored: yes; `git diff --exit-code` and `git status --short` were empty.

(h) Remove the total ancestry deadline
Mutation: delay the shared ancestry controller abort from 8 seconds to 60 seconds.
Test selector: bounds ancestry concurrency and audits every SHA unfinished at the total deadline
Observed: FAIL with TestTimeoutError after 30000ms; the guard remained pending after the fake clock advanced beyond the required 8-second deadline. 1 failed, 27 skipped.
Restored: yes; `git diff --exit-code` and `git status --short` were empty.

(i) Drop deadline-expired audit results
Mutation: disable the loop that adds checked SHAs without completed outcomes to the unmeasured results.
Test selector: bounds ancestry concurrency and audits every SHA unfinished at the total deadline
Observed: FAIL, the audit named only 4 deadline-expired SHAs instead of all 8 expected unfinished SHAs. 1 failed, 27 skipped.
Restored: yes; `git diff --exit-code` and `git status --short` were empty.

(j) Remove the 200-SHA sanity ceiling
Mutation: schedule every parsed applicable citation instead of slicing checked citations at 200.
Test selector: audits citations beyond the 200-SHA sanity ceiling as unmeasured
Observed: FAIL, expected 200 forge reads but received 201. 1 failed, 27 skipped.
Restored: yes; `git diff --exit-code` and `git status --short` were empty.

Observed kills claimed: 10/10 faithful final mutants (a-j). No survivor is claimed equivalent. The initial non-faithful f surrogate is documented separately and excluded from the tally.
