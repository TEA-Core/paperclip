# Fold slice 6d mutation evidence

The 47 source inputs remain listed in [`mutation-roster.json`](mutation-roster.json). The author mutation runner and author result file are removed: neither the earlier 45/two/zero nor the later 44/three/zero aggregate is a release-assurance-qualified result.

## Release-assurance scoped qualification

Release assurance independently qualified **22 named detections**:

`A1`, `A2`, `A3`, `A4`, `A5`, `A6`, `B1`, `B2`, `B3`, `B4`, `B5`, `B6`, `C1`, `C2`, `C3`, `D1`, `D2`, `D3`, `D6`, `E2`, `G1`, `M2`.

Release assurance reported **three selected-suite survivors**:

- `B7` — memoized query identity already changes with company/user, while active/client dependencies remain.
- `E1` — retained origin checks reject nonmissing untrusted origins and missing origins; trusted origins pass.
- `M4` — the selected field has no consumer in the receipt service; the 15-case baseline and variant were green. Universal outside-caller equivalence is not claimed.

Release assurance left **22 rows unqualified or not run**:

`D4`, `D5`, `F1`, `F2`, `F3`, `F4`, `G2`, `H1`, `J1`, `J2`, `J3`, `J4`, `K1`, `L1`, `L2`, `L3`, `M1`, `M3`, `N1`, `N2`, `O1`, `O2`.

These are mixed full-suite and narrower scoped selections, not a replacement full-47 qualification. Unqualified does not mean failed, and no zero-open claim is made. D6's committed detector is the ordinary same-agent write whose actor run belongs to another issue: clean source returns 200 and the conjunction variant returns 409.

The six automatic-history Retry cases in `server/src/__tests__/task-retry-automatic-history.test.ts` are separate regression coverage, not mutation-roster rows or claimed equivalents.
