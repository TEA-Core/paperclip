# Child-carrier history mutation evidence

Run on disposable embedded PostgreSQL with Node 24.22.3, pnpm 9.15.4 and Vitest 5.1.2 in a non-root Docker container (4 CPUs, 8 GiB). Each mutation changed only the new migration SQL. Apply and test one mutation at a time. Restore the SQL before the next mutation.

| Mutation applied | File and test selector (`vitest run --maxWorkers=1 … -t …`) | Observed failure |
| --- | --- | --- |
| Build `…_history_uq` using only company, child, PR and head, dropping provider, case-folded owner/repo and ancestor from the new key | `server/src/services/child-carrier-attribution.test.ts`, `retains separate historical (repository\|ancestor) identity when replacing a current proof` | Exit 1, two assertion failures. Both the different-repository and different-ancestor substitutions returned `unresolvable` instead of the resolved proof for the same PR/head. |
| Drop `issue_child_carrier_attributions_current_child_uq` after the swap | Same file, `rejects a second current proof` | Exit 1, one assertion failure. A direct insert with distinct historical and ancestor/current index keys succeeded instead of rejecting with `23505`. |
| Append `UPDATE issue_child_carrier_attributions SET owner = lower(owner)` | `packages/db/src/client.test.ts`, `keeps pre-existing child-carrier rows` | Exit 1, one assertion failure. Both fixture rows changed from `ExampleOrg` to `exampleorg`; the old-row comparison caught the rewrite. |

All three mutations were reverted. The provider check permits only GitHub, so the fixture does not claim to distinguish valid rows from different providers.

Service oracle matrix: repository owner, repository, and ancestor each vary against both current and invalidated prior proofs. A verified switch keeps the old row and decision, has no attached decision on the new proof, and reuses the old row on return. PR-only mismatch on an otherwise identical current scope still refuses. A case-only duplicate is rejected even with a changed branch and state; a mixed-case stored row can be reused and approved. Detached invalidated history blocks the global stamp gate, explicit cancellation releases it, and other companies, repos, and PRs are not blocked. The migration oracle includes current and invalidated rows, original casing and provenance, an existing decision, an exact old-key reversal, SQL replay, and a reversal after a collision (rejected without data loss).

## Release-race fixture mutation

The release-race fixture keeps the released issue as the child and its carrier as the ancestor. It creates no attribution before the request and inserts one current proof once inside the first status POST callback. A separate table row pins a pre-seeded invalidated proof: release is refused with `child-carrier-owner-gate`, with no status write, marker, or confirmation. Consumer grep for `childCarrierStampBlock|carrierArmBlock|carrierOwnerChildAttributionBlock` found the direct publish, release and confirmation paths in `server/src/services/merge-arming.ts`, the done-close landing backstop, the arm wrapper in `server/src/routes/issues.ts`, and `server/src/services/approval-status-reconciler.ts`. None of those callers changed.

All commands used the same non-root Docker runtime and limits as above. The selector was passed to `corepack pnpm exec vitest run server/src/__tests__/merge-arming-republish.test.ts --maxWorkers=1 -t <selector>`.

| Mutation applied | Selector and runtime | Observed result |
| --- | --- | --- |
| Remove only the post-write `childCarrierStampBlock` check in `publishHeadBoundRelease` | `voids a possible success instead of confirming release when child-only authority appears during the write`; 38 seconds | Preliminary narrowing, not accepted as sufficient proof: HTTP 201 failed at `expect(response.body.outcome).toBe("stale")` with `released`; HTTP 502 still passed through the retry guard. |
| Remove both the post-write check and the retry/recheck `childCarrierStampBlock` guard in `publishHeadBoundRelease` | Same selector; 22 seconds | Exit 1, two assertion failures. Both HTTP 201 and HTTP 502 returned `released` instead of `stale` at the original outcome assertion. This is the accepted two-guard race mutant. |
| Restore both guards byte-for-byte | `child-only authority appears during the write\|invalidated child-carrier attribution already exists`; 20 seconds | Exit 0, three passed: both race variants returned `stale`, wrote `success` then `failure`, retained no confirmation, and recorded stale; the pre-seeded invalidated proof refused before writing. |

## Closing-round survivor mutations

Each row ran separately against disposable embedded PostgreSQL in the same non-root Node 24.22.3 Docker limits. The command was `corepack pnpm exec vitest run server/src/services/child-carrier-attribution.test.ts --maxWorkers=1 -t <selector>`. Every production guard was restored before the next run.

| Survivor mutation applied | Test selector | Observed kill |
| --- | --- | --- |
| Remove PR-number equality from the `currentCarrier` selection | `does not apply a stale stored branch through a different PR on the same carrier scope` | Exit 1, one assertion failure in 19 seconds. The mutant returned `commit enumeration is missing or extra`; the oracle requires `child carrier proof conflict` and an untouched different-PR proof. |
| Reduce `currentCarrier` selection to PR number without `sameCarrierScope` | `selects the scoped carrier instead of a same-PR current proof` | Exit 1, two assertion failures in 18 seconds. Both the different-repository and different-ancestor cases returned `unresolvable` instead of resolving the correctly scoped carrier at the same PR number and head. |
| Remove the `if (!retired) throw` retirement-conflict guard | `aborts a scope replacement when the retirement snapshot loses its race` | Exit 1, one assertion failure in 21 seconds. A deterministic proxy invalidated the persisted row before the snapshot update's `returning`; the mutant ignored the empty retirement result and returned `resolved` instead of the required proof conflict. |
| Remove the stored-versus-live branch comparison | `refreshes proof when the stored branch changes but the commits do not` | Exit 1, one assertion failure in 16 seconds. With an unchanged commit set, the mutant refreshed and returned `resolved` instead of invalidating the stale branch proof and returning `unresolvable`. |
