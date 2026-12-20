# Summary workspace structural isolation matrix

The structural table is in `server/src/services/summary-slot-workspace.test.ts`.
It has 14 rows over 12 non-redundant production predicates and boundaries. With
the two retained symlink cases, the file has 16 tests.

Every production variant below changed exactly one line in a disposable archive.
Each ran against the complete committed test file as UID 1000 and UID 0 under
Node 24.22.3 with four CPUs and a 4 GiB memory limit. The production file was
restored and byte-compared after every variant. Before and after the series, the
real file passed 16/16 at both UIDs. Production SHA-256 throughout:
`c8a52f70185c1d4719c34d71054ef5627ce231c85e2fa2746a3df8e3ee84ca05`.

| ID | Matrix boundary or exact one-line mutation | UID 1000 result | UID 0 result |
| --- | --- | ---: | ---: |
| P01 | Company immediate-parent containment; condition replaced by `false` | 15 pass / 1 red | 15 pass / 1 red |
| P02 | Namespace owner differs; UID inequality removed | 15 pass / 1 red | 15 pass / 1 red |
| P03 | Missing root must be `0700`; creation mode changed to `0777` | 12 pass / 4 red | 12 pass / 4 red |
| P04 | Missing and regular-file winners refused; `winnerCwdIsDirectory` replaced by `true` | 14 pass / 2 red | 14 pass / 2 red |
| P05 | Issue immediate-parent containment and no escaped side effect; early condition replaced by `false` | 15 pass / 1 red | 15 pass / 1 red |
| P06 | Final canonical company containment; parent disjunct removed | 15 pass / 1 red | 15 pass / 1 red |
| P07 | Trusted non-unique canonical boundary; creation mode changed to `0750` | 12 pass / 4 red | 12 pass / 4 red |
| P08 | Writable company refusal in unique and non-unique modes; mode disjunct removed | 13 pass / 3 red | 13 pass / 3 red |
| P09 | Real `0750` company refused; mode mask weakened from `077` to `022` | 15 pass / 1 red | 15 pass / 1 red |
| P14 | Regular-file issue refused; `!entry.isDirectory()` removed | 15 pass / 1 red | 15 pass / 1 red |
| P15 | Trusted unique canonical boundary; creation mode changed to `0710` | 12 pass / 4 red | 12 pass / 4 red |
| P16 | Valid existing winner accepted; `lstat(...).then(entry => entry.isDirectory())` forced false | 15 pass / 1 red | 15 pass / 1 red |

P10/P11 have no row: they are redundant canonical/symlink guards with the lstat
directory predicate retained. P12/P13 have no row: they are inherited cleanup
lines outside this fold's changed predicate scope. These exclusions do not hide
a survivor: all 12 in-scope production variants above are red at both UIDs.

Run the real test file:

```sh
pnpm exec vitest run server/src/services/summary-slot-workspace.test.ts
```
