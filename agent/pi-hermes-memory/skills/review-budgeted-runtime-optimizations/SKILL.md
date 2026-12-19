---
name: "review-budgeted-runtime-optimizations"
description: "Review caching, scheduling, and performance-test diffs for hidden behavioral changes and weak negative controls. Do not use for greenfield features or as authority to edit code in read-only reviews."
version: 3
created: "2026-10-02"
updated: "2026-12-19"
skill-governor-tier: auto
skill-governor-risk: low
---
## When to Use
Use for independent source reviews of runtime optimizations that claim behavior preservation; respect any prohibition on executing tests or changing source. Explicit task requirements and review constraints override this checklist.

## Procedure
1. Read the supplied diff, surrounding lifecycle/scheduler code and complete regression tests. Distinguish supplied baseline claims from independently observed results.
2. Trace boundary transitions over time, not only conditions at entry: holds, distance bands, hysteresis, animation modes and side effects such as alarms can interact.
3. For each guard test, establish that all other guards still permit the cached path. Check whether fixture movement or another invalidation independently makes the test pass.
4. Trace evidence to the actual output boundary. Recomputing expected data verifies the generator, but cannot establish that those data reached a renderer, serializer or other consumer unchanged.
5. Describe narrow negative mutations that preserve instrumentation and compile successfully. Identify the specific assertion each mutation should fail.
6. Report intended deviations, additional behavioral changes, coverage limitations and measured versus unmeasured performance separately. Do not run or patch anything without authorization.

## Pitfalls
- A cooldown can prevent a necessary promotion while active; hysteresis can preserve the changed state after cooldown expiry.
- A changed movement direction can also move the body beyond a position threshold, masking a missing direction guard.
- A golden hash of freshly regenerated transforms can stay green when the actual submitted transforms are wrong.
- A guaranteed first unit of work makes a time budget soft; deferred teardown and renderer work may remain outside the measured interval.
- Reverting an entire implementation while retaining tests referencing new APIs or counters produces compiler failures, not useful expected-red controls.
- When checking a retry's eligibility, compare actual post-operation geometry against an immutable pre-retry snapshot. Reading cache fields overwritten by that retry can make position/normal checks tautological; failing fixture preconditions must not be treated as a successful negative control.
## Verification
1. Findings include source locations, severity and concrete counterexamples or mutations.
2. Any claimed executed negative control fails an assertion, not parsing or initialization.
3. Read-only reviews explicitly withhold runtime, warning-clean, visual and performance acceptance.