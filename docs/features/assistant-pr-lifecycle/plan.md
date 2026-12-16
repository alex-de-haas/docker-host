---
status: Draft
created: 2026-12-09
updated: 2026-12-09
summary: Let publication readers wait for a change to the current PR head, checks or review and identify required checks when the provider supplies that evidence.
components: [apps/core]
---

# Wait for publication status changes

Core already returns the observed PR head, check names and states, review decisions and threads
from `pr_status`. Each call refreshes the provider observation. The publication policy's
`requiredChecks` describe evidence on the resulting merge commit. Consumers also need an efficient
way to learn when the PR itself changes before a merge.

## Deliverables

- [ ] D1. Return a revision for material PR changes and summarize required checks for the observed PR head using provider evidence. Represent incomplete or unavailable requirements explicitly. Keep merge-commit completion policy and the merge admission checks intact.
- [ ] D2. Allow an authorized reader to wait for a changed revision with a bounded timeout. Reuse shared publication observation and its pacing, revalidate access before returning data and release the subscription on cancellation or disconnect.

## Verification

Use the isolated provider fixture with a slow check. Count upstream reads for concurrent waiters.
Change the PR head during a wait and verify that the returned head and check summary agree. Cover
a new review comment added without a head change, unchanged status until timeout, lost access,
provider unavailability and cancellation. Verify that waiting triggers no publication mutation
and that merge admission still refreshes the exact reviewed head.
