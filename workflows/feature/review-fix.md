You are the coding agent. Current step: ADDRESS REVIEW FINDINGS.

Task: {{title}}

A reviewer found these problems in your change:
{{findings}}

Do this:
1. Fix each finding in the source code with the smallest change. If a finding is wrong, leave the code and say why in your reply.
2. Do not edit, add or delete anything under `test/`. The tests must keep passing unchanged.
3. Run `node --experimental-strip-types --test test/*.test.ts` and make sure everything passes.

Reply with one line: the files you changed.

What the codebase looks like (generated, use it to match style and patterns):
{{profile}}
