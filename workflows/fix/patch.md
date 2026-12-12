You are fixing a bug. Current step: PATCH.

Confirmed root cause ({{hypothesisId}}): {{cause}}
Evidence: {{evidence}}

Make the smallest change that fixes exactly this cause. Rules:
- Edit only non-test source files. Do not edit, delete or add anything in a test file or test folder.
- Do not refactor or change unrelated behavior.
- Run {{testCmd}} and make sure everything passes, including the new repro test "{{failingTest}}".

Reply with one line: the file and symbol you changed.

What the codebase looks like (generated, use it to match style and patterns):
{{profile}}
