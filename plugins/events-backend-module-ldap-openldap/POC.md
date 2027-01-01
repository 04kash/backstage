# OpenLDAP catalog events PoC (correctness-first)

## Goal

Prove that OpenLDAP `cn=accesslog` change hints can refresh Backstage catalog
org entities faster than scheduled full sync, while staying **correct** for:

1. Org-wide relations (`memberOf` / `members` / `parent` / `children`) via an
   in-process mirror + the same `resolveOrgRelations` as full sync
2. Deletes / renames under custom `map.name` / transformers (cached identity)
3. Filter drift (configured filter miss ⇒ catalog removal)

## Non-goals (later)

- Durable accesslog cursor / multi-replica poll leader (HA)
- AD (or other vendor) event producers
- Upstream packaging (API reports, public module, adopter docs)

## Consistency model

```
Events: hint → re-query DN → update mirror/maps → resolveOrgRelations → delta
Full sync: bootstrap mirror, repair missed events / unknown identity
```

### Why a mirror (events alone are not enough)

OpenLDAP `cn=accesslog` with `logops=writes` records the **client** write.
Changing a group's `member` updates users' `memberOf` via the `memberof`
overlay, but accesslog typically emits **only the group DN** — not separate
rows for each affected user. Changing `logops` (for example to `all`) does
not fix that: overlay side-effects are internal and are not meant to be
audited as user accesses.

So a consumer that only re-reads/writes the event DN leaves peer entities
stale (for example bob still has `memberOf: engineering` after removal from
the group). The in-process mirror keeps entities + raw DN relation maps and
reuses the same `resolveOrgRelations` as full sync so membership and
hierarchy match a full read.

**Can events bypass the mirror?** Not while staying correct without some
equivalent retained state. Alternatives still need prior edges or a full
re-read:

| Approach                                                       | Still needs…                                                                                           |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Fan-out: on group hint, re-query every current `member`        | Prior members to detect **removals** (new entry no longer lists them), or accesslog `reqOld` / similar |
| Trust accesslog old/new `member` lists, patch only those users | Parsed audit detail + identity for deletes/renames; easy to drift from full-sync semantics             |
| On every hint, run a full LDAP sync                            | No mirror, but also no event benefit                                                                   |
| Persist mirror in DB / shared store                            | Still a mirror; helps HA, not “no mirror”                                                              |

Deletes/renames under custom `map.name` / transformers also need a cached
transformed catalog name (or a full sync). Filter miss needs “we used to
ingest this DN” identity the same way.

### Performance note

`resolveOrgRelations` is **not** an events-only tax: scheduled full sync
already runs it over the whole org. The event path runs that same in-memory
pass **more often** (per hint vs per schedule), while avoiding a full-tree
LDAP search and a full catalog provider replace.

For typical directory sizes (hundreds to low thousands of users) that graph
walk is usually cheap next to LDAP and catalog SQL. Treat very large orgs
with high membership churn as a scale footnote (batch/coalesce hints, or
incremental graph updates later)—not as evidence that mirror + resolve is
inherently slow or unsound.

## Demo

See README.md harness. After `yarn start` with the PoC app-config:

1. Run a full LDAP sync once (scheduled or manual) to seed the mirror
2. `ldapmodify` a user `cn` — catalog updates without waiting for the hour
3. Change group `member` — both group membership and user `memberOf` update
4. Rename/delete with a mapped name — old catalog entity is removed by cached name
5. Entry excluded by filter — removed from catalog on the next hint

## Known limits

- In-memory cursor: restart can skip accesslog rows until the next full sync
- Single-process mirror: not shared across replicas
- Empty mirror (no prior full sync) forces a full read before deltas apply
- Per-event full-graph resolve: fine at PoC scale; may need coalescing at very large scale

## Follow-ups

- Persist accesslog cursor + elect a single poller for multi-replica
- AD / other vendor producers on the same `ldap.change` contract
- Upstream packaging (API reports, public docs) once correctness holds in soak
