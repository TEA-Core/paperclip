# Server-test typecheck evidence

Canonical hosted check `typecheck:server-tests` passed on final candidate `f42438cca4f30041b02c9f019878fc9053b53fe9` in PR run `50915889052`, job `157185226355`. The failed first attempt was externally canceled and contained no `error TS`; the single failed-jobs retry completed successfully. This is the class-T evidence accepted by Firstmate, so the earlier requested 10 GiB local Docker rerun was not repeated.

The independent local static check also completed with exit code 0 before the final test-only timing commit:

```sh
pnpm --filter @paperclipai/server typecheck
```

It built the Runner and plugin-sdk prerequisites and checked all server layers: below, cycle, above, tests, and test trees 0–2. The final head's hosted canonical check covers the two subsequent test-only files.
