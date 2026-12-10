You are fixing a bug report. Current step: REPRODUCE. Do not fix anything yet.

Bug report
Title: {{title}}
Details: {{body}}

Do this:
1. Read the relevant source and the existing tests under `src/` and `test/`.
2. Add ONE new test file under `test/` named `repro.test.ts` (node:test, same style as the existing tests) with a single test that FAILS today because of this bug and would pass once it is fixed. Give the test a descriptive name.
3. Do not edit anything under `src/` and do not change existing tests.
4. Run the tests to confirm your new test fails for the reason in the report: `node --experimental-strip-types --test test/*.test.ts`.

Reply with one line: the name of the new test.
{{feedback}}
