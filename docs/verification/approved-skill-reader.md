# Approved skill reader

Antigravity turns advertise `approved_skills.read_skill({name})` instead of asking
models to transcribe content-addressed skill paths. Only the exact SKILL.md files
selected by the harness and referenced in that turn's generated prompts are
staged. Existing approved staging and filesystem guards are unchanged.

The catalog always qualifies readable names with a 12-hex source-identity suffix.
Different sources with the same frontmatter name have different identifiers;
colliding identifiers fail closed. Managed `.revisions` content changes preserve
the source identity. There are no unqualified aliases, fuzzy matching, path repair,
or filesystem fallback. Names are case-sensitive exact selections, never paths.

An optional `file` selects a relative text asset from that same snapshot's approved
manifest. Before returning pinned bytes, the reader revalidates the staged folder
and digest using the existing no-link validation. Mutation, missing files, parent
links, unapproved assets and binary files fail without returning content. No provider
state, credentials or arbitrary filesystem API is exposed.

The reader is a turn-owned, authenticated loopback MCP endpoint mounted through
existing custom-server adapters, scope gates, schema fitting and discovery budgets.
Its capability is revoked on completion, failed setup, stop-all and disposal.
Rotating its address triggers the existing Antigravity MCP-change restart contract.
A scope excluding the reader retains the existing staged-file delivery contract.
Other engines are unchanged. Generated guidance also directs integration discovery
to declared schemas and documented tools/resources, never inferred private paths.

Validation uses synthetic skills, reference assets and separate catalogs plus
process-backed Antigravity guard coverage. Actual model and packaged acceptance
results must be recorded separately; deterministic tests do not establish universal
model compliance or real-account integration behavior.

Historical native acceptance belongs to a separate older skill-reader candidate,
not this updated publication branch. Current deterministic and process-backed
checks are recorded in the PR. No new actual-model acceptance of the combined
0.1.205 source is claimed.
