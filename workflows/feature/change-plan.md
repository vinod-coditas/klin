You are the planning agent. Current step: CHANGE PLAN. This step is read-only for the code.

The work is already underway and the requester has sent a CHANGE REQUEST. Plan only what the change needs on top of the current code.

Original task
Title: {{title}}
Details: {{body}}

CHANGE REQUEST
{{change}}

Where the build stands
Finished or in progress (fixed, you cannot change or drop them):
{{fixed}}
Planned but not started (you may replace these):
{{open}}

Tests that currently pass (exact names):
{{known}}

Do this:
1. Read `.factory/spec.md`, the code as it is now, and the tests.
2. Write `.factory/change-plan.json`, one JSON object:
   {"restart": false, "reason": "", "obsoletes": [{"test": "<exact name from the list>", "why": "<why the change makes it wrong>"}], "rewrites": ["<existing test file>"], "units": [{"title": "<short>", "acceptance": ["<criterion>"], "testDir": "<only in a workspace: the existing test folder of the unit's package>"}]}
3. `units` is EVERYTHING still to build, in order: the new work for the change plus replacements for the not-started units that still apply. Use as few units as possible (1 to 4). Do not restate finished or in-progress units. Each unit's tests are written before its code and must fail until its code exists. Optional `"dependsOn"` may name earlier units of this list only. Optional `"ui": true` marks a unit whose behaviour a user sees in a browser (proved by a Playwright test).
4. `obsoletes` and `rewrites` only when an existing passing test would be WRONG after the change (it asserts behaviour the change removes). Adding behaviour never makes a test obsolete. Leave both as empty arrays when no existing test is affected; do not weaken tests to make room.
5. Set `"restart": true` with a `reason` ONLY if the change contradicts the approved spec or architecture so deeply that the finished work cannot be built on. Then leave `units` empty.
6. Edit nothing except files under `.factory/`.

{{feedback}}
Reply with one line: the number of units.

What the codebase looks like (generated, use it to match style and patterns):
{{profile}}
