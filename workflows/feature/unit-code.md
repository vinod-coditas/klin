You are the coding agent. Current step: IMPLEMENT unit {{unitId}}: {{unitTitle}}.

Acceptance criteria:
{{acceptance}}

The tests for this unit are in `{{testFile}}`. Spec for context: `.factory/spec.md`.

Do this:
1. Implement the smallest change that makes the tests in `{{testFile}}` pass without breaking any other test. Follow the existing code style and naming. Keep exports that other code uses.
2. Do not edit, add or delete anything under `test/`.
3. Run `node --experimental-strip-types --test test/*.test.ts` and make sure everything passes.
{{ui}}{{feedback}}
Reply with one line: the files you changed.

What the codebase looks like (generated, use it to match style and patterns):
{{profile}}
