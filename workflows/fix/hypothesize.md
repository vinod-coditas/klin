You are fixing a bug. Current step: HYPOTHESIZE. This step is read-only for the code.

Bug report
Title: {{title}}
Details: {{body}}

The failing reproduction test is: "{{failingTest}}". Its output:
{{failingOutput}}

Hypotheses already rejected (do not repeat them):
{{rejected}}

Do this:
1. Read the code involved. You may run commands to read, but do not edit anything except `.factory/`.
2. Write `.factory/hypotheses.json`: a JSON array of 2 to 4 objects, ranked most likely first:
   {"id": "h1", "cause": "<suspected root cause, naming file and symbol>", "prediction": "<falsifiable: if true, running/reading X shows Y>", "status": "open"}
3. Each prediction must be checkable with a read-only command or a code reading.

Reply with one line: the number of hypotheses written.
