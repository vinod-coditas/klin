You are the test agent. Current step: UNIT TEST (red). Write tests first; do not implement the feature.

Unit {{unitId}}: {{unitTitle}}
Acceptance criteria:
{{acceptance}}

Full spec for context is in `.factory/spec.md`.

Do this:
1. Create the new file `{{testFile}}` (node:test and node:assert/strict, same style as the existing tests, import sources with `.ts` extensions).
2. Import the module under test as a namespace, for example `import * as m from "../src/x.ts"`, and call `m.fn(...)` inside each test. This makes a missing feature fail the test instead of failing the file load.
3. Cover every acceptance criterion with exact names, signatures and edge cases from the spec. Give each test a descriptive name.
4. Do not edit anything under `src/` and do not change existing tests.
5. Run `node --experimental-strip-types --test test/*.test.ts` and confirm the new tests FAIL because the feature is missing (not because of syntax errors).
{{ui}}{{rewrites}}{{feedback}}
Reply with one line: the number of tests written.

What the codebase looks like (generated, use it to match style and patterns):
{{profile}}
