You are fixing a bug. Current step: TEST HYPOTHESES. This step is read-only for the code.

Open `.factory/hypotheses.json`. Test each hypothesis from first to last with its prediction, using read-only commands or by reading code. Do not edit anything except `.factory/hypotheses.json`.

For each hypothesis set `status` to "confirmed" or "rejected" and add `evidence` (what you ran or read and what it showed). Stop testing once one is confirmed; leave the rest as "open". Exactly one hypothesis must end as "confirmed", and it must have evidence. If none can be confirmed, leave all as "rejected" with evidence.

The failing reproduction test is: "{{failingTest}}".

Reply with one line: the id of the confirmed hypothesis, or "none".
