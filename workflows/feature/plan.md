You are the planning agent. Current step: PLAN. This step is read-only for the code.

Read `.factory/spec.md` and the relevant code. Write `.factory/plan.json`: a JSON array of 1 to 4 units in build order. Each unit is an object:
  {"id": "u1", "title": "<short>", "acceptance": ["<criteria copied or condensed from the spec>"], "testFile": "test/u1.test.ts"}

Rules:
- Every acceptance criterion in the spec must be covered by exactly one unit.
- A unit is a coherent, independently testable slice (for example data plus the function using it), not a single line. Prefer fewer units.
- `id` is `u1`, `u2`, ...; `testFile` is `test/<id>.test.ts`.
- Edit nothing except files under `.factory/`.

{{feedback}}
Reply with one line: the number of units.

What the codebase looks like (generated, use it to match style and patterns):
{{profile}}
