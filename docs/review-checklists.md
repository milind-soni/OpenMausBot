# Review checklists

Ten families of questions, plus the gates the tree runs by itself. A review pass
answers the families the diff touches; all ten are for a change that adds state
or crosses a boundary.

Run the pass with fresh context: a new conversation, or a sub-agent that sees
the diff and these questions and nothing else. Tests written by the same pass
that wrote the code record intent, not correctness.

## What the tree checks by itself

| Group | Gates |
| --- | --- |
| Syntax and types | `pnpm lint`, `pnpm typecheck` |
| Structure | `pnpm check:layers`, the file-size ratchet, the vocabulary test, `pnpm i18n:check`, `pnpm check:contrast`, `pnpm check:electron` |
| Behaviour | `pnpm test`, `pnpm broker:test`, `pnpm test:electron`, `pnpm test:packaged-server` |
| Before a push | `scripts/pre-push-check.mjs`: lint on the changed files, the locale check, the size and vocabulary guards |

A failing gate is cheaper than a review finding, so run the narrow ones first:
the test file of the module, then `pnpm typecheck`, then `pnpm lint`.

## 1. State lifecycle

For every value the change writes, reads, extends or frees.

1. Which line writes it, which lines read it, which line clears or expires it,
   and which line extends it? Name each with `file:line`; a value with a writer
   and no clearer is a leak.
2. Is it keyed by the identity every reader uses? A hold keyed by a resolved
   model and looked up by an alias misses.
3. Which single event ends it when the fault clears, and is there a test for
   that path? A test for the write is not a test for the clear.
4. Does it survive a restart, and does it come back with the same fields?
5. What do two writers in the same second produce, and is the write atomic?
6. Does every `return` and `throw` branch leave it consistent, or orphaned?

## 2. Boundary and contract

7. Who else implements this interface or matches this shape, and does each of
   them still hold?
8. Do the wire types in `shared/` change, and do both sides move together?
9. Does the preload bridge, an IPC message, or a host route carry a new field
   that the other end ignores?
10. Is a `config.json` field people edit added, renamed or given a new default?
11. Does a stored record gain a field that an older reader drops on rewrite?

## 3. Time and numeric edges

12. Write four to six concrete scenarios with numbers: no reset named, a reset
    further away than the cap, two refusals in sequence, a refusal exactly at
    expiry, a restart in the middle. Compute each by hand against the code.
13. Which clock does the code read, and can a test move it? A hold computed
    from `Date.now()` inside the module cannot be tested from outside.
14. Does a later refusal shorten a deadline an earlier one named, or lengthen
    it? State which, and check the arithmetic at the boundary.
15. Is a timezone or a formatted time shown to a person, and from whose clock?

## 4. Concurrency and ordering

16. What stops two callers from writing the same state at once, and is the
    guard inside the writer rather than at each call site?
17. Is the file written atomically, and what does a reader see mid-write?
18. Can a turn end while a write for it is still in flight, and which wins?
19. Can two bots, two threads, or a restart and a live turn touch this at once?

## 5. Error exits and side effects

20. Walk every `return` and `throw` added or changed: what state does each
    leave behind?
21. Can a retry repeat a tool call, a file write, or a message send? A retry
    must not re-run a side effect that already happened.
22. Does a failure path resend a turn that already ran tools?
23. Does an error carry enough for the person to act, without leaking a
    provider's raw text?

## 6. Policy and safety

24. Does this rotate to another account on the same subscription, which is
    refused, or only allow pay-per-use where the rule allows it?
25. Is approval still required where an engine, workspace or capability
    changes, and is the capability and workspace check still on the path?
26. Does a secret reach a log, a response, an event, or `argv`?
27. Is a provider's error text redacted before it reaches a person or a file?
28. Does a new branch bypass a check another branch enforces?

## 7. Resources and limits

29. Is a result, a transcript or a tool output bounded in bytes?
30. Does a map, array or file grow with turns, servers or models, and what
    trims it?
31. Does a tool schema or tool count stay inside its budget?
32. Does a file stay inside the size ratchet, or does the ratchet entry move
    with a reason?

## 8. Compatibility and migration

33. Does an older store file still load, with defaults for the new field?
34. Does a rollback after this change read what the new code wrote?
35. Is a schema version bumped where a reader depends on the shape?
36. Does a second instance of the app, or an older build, share this file?

## 9. What the person sees

37. Is the notice key present in every locale the catalog ships?
38. Does the text name the engine, the wait, and the way out?
39. Does UI work follow `DESIGN.md`?
40. Does user-facing text avoid internal identifiers, model ids and stack
    details?

## 10. Test quality

41. Would the test fail if the behaviour regressed? Name the line that would
    change.
42. Does it pin an implementation detail instead of an observable outcome?
43. Does it mock the code under test, or only the network and the clock?
44. Is there a test for the clear path, and for the second occurrence rather
    than only the first?

## Which families for which change

| Change | Families |
| --- | --- |
| A hold, a backup, a turn that switches engine | 1, 3, 4, 5, 6 |
| A proxy, a token broker, a credential path | 1, 2, 6, 7 |
| A refresh, an expiry, a stored credential | 1, 3, 8, 10 |
| A wire type, a preload method, a config field | 2, 8, 9 |
| A tool result, a transcript, a file written per turn | 7, 5 |
| A notice, a card, a screen | 9, 2 |

## Reporting a finding

Give the `file:line`, the scenario that breaks, and the smallest change that
fixes it. Separate what is proven from what is a risk: a finding with a
scenario that fails is proven; a finding without one is a risk to test before
any code moves.
