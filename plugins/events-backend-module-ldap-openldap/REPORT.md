# LDAP catalog events PoC

Explanation of the OpenLDAP accesslog events spike on branch
`poc/ldap-openldap-events`: how the design works, why it looks this way, what
it buys you, what it deliberately omits, and what must change before
production.

---

## How it works

Two packages cooperate:

- `@backstage/plugin-events-backend-module-ldap-openldap` polls OpenLDAP
  `cn=accesslog` and publishes change **hints**.
- `@backstage/plugin-catalog-backend-module-ldap` consumes those hints in
  `LdapOrgEntityProvider`, updates an in-process `LdapOrgMirror`, and applies
  catalog **delta** mutations.

```
OpenLDAP (memberof + accesslog)
        │
        │  poll cn=accesslog (reqStart cursor)
        ▼
OpenLdapAccesslogEventPublisher
        │
        │  EventsService topic: ldap.change
        │  (operation, dn, providerId, … — not full entity state)
        ▼
LdapOrgEntityProvider
        │  1. Re-query the DN with configured filters/attributes
        │  2. Update LdapOrgMirror (entities + raw relation maps)
        │  3. Run resolveOrgRelations (same helper as full sync)
        │  4. Fingerprint and applyMutation({ type: 'delta', … })
        ▼
Catalog
```

**Producer.** A scheduled task (`scope: local`) searches successful accesslog
rows with `reqStart` at or after an in-memory cursor. On first start the cursor
is set to “now” so the poller does not replay a large history. Each mapped row
becomes an `LdapChangeEvent` on topic `ldap.change`.

**Consumer.** The provider ignores events for other `providerId`s and handles
accepted events in order. If the mirror is empty, it runs a **full sync** and
returns (events need a seeded org). Otherwise it:

- **delete / rename** — removes the old catalog entity using a cached
  transformed name; rename also re-queries the new DN.
- **add / modify** — re-reads the DN; upserts into the mirror, or removes the
  entity when the entry is missing or excluded by filter (_filter drift_).

After the mirror update, `resolveChanged` re-resolves relations for the whole
mirrored org and emits only entities whose resolved shape changed (plus the
event DN).

**Full sync** remains bootstrap and repair: it replaces the mirror from a
complete LDAP read and commits a `full` mutation. Events accelerate updates;
they do not replace reconciliation.

---

## Design decisions

**Hints, then re-query.** Accesslog rows are not treated as catalog entities.
The consumer always reads LDAP again so transformers, maps, and search filters
stay authoritative.

**One topic, vendor publishers.** `ldap.change` lives with the catalog LDAP
module. OpenLDAP (and later other directories) publish; one consumer applies
deltas.

**Mirror + `resolveOrgRelations`.** With `logops=writes`, accesslog records the
_client_ write. Changing a group’s `member` updates users’ `memberOf` through
the `memberof` overlay, but those user updates usually do **not** appear as
separate accesslog rows. Patching only the event DN leaves peers stale (for
example bob still shows `memberOf: engineering` after removal from the group).
The mirror holds entities and raw DN edge maps and reuses the same
`resolveOrgRelations` path as full sync.

Events cannot bypass that retained state and stay correct. Fan-out from the
current member list cannot see removals without prior edges or audit “old”
values; trusting accesslog modify details alone drifts from full-sync
semantics; running full sync on every hint removes the benefit. Persisting the
mirror helps HA—it is still a mirror.

**Cached identity.** Catalog names from custom `map.name` or transformers are
not the LDAP RDN. Deletes and renames need the last known kind + name (and
optional UUID↔DN), or a full sync.

**Filter miss means removal.** A base search that returns nothing under the
configured filter is treated like a delete for that DN so drifted entries do
not linger until the next hourly sync.

**In-memory cursor, local schedule.** Enough for a single-process spike.
Durable cursor, leader election, and multi-replica delivery were deferred.

**Correctness over a minimal one-entity patch.** Early “rewrite only the
hinted DN” deltas were wrong for membership. The PoC prefers parity with full
sync.

---

## Benefits

Compared with relying only on a long-interval full sync:

| Benefit             | Effect                                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| Freshness           | Catalog can move within the accesslog poll interval (seconds), not the full-sync schedule (often an hour). |
| LDAP load           | Per hint, one or a few base reads instead of walking the whole tree.                                       |
| Catalog load        | Delta of changed entities instead of replacing the provider’s entire set.                                  |
| Relation fidelity   | Membership and hierarchy match full sync because they share `resolveOrgRelations`.                         |
| Safer rename/delete | Removals use the transformed catalog name, not a guessed RDN.                                              |

**Performance.** `resolveOrgRelations` is not an events-only tax—full sync
already runs it over the org. The event path runs that in-memory pass _more
often_, while skipping full-tree LDAP search and a full provider replace. For
typical sizes (hundreds to low thousands of users) the graph walk is usually
cheap next to LDAP and catalog SQL. Very large directories with high membership
churn may later need coalescing or incremental graph updates; that is a scale
concern, not proof that mirror + resolve is unsound.

---

## Limits of the PoC

- OpenLDAP accesslog only—no Active Directory (or other) producer.
- Cursor and mirror live in one process; restart can skip accesslog rows until
  the next full sync; replicas do not share mirror state.
- Empty mirror always forces full sync before deltas apply.
- Per-event full-graph resolve and fingerprint scan are acceptable at spike
  scale; they are not tuned for huge orgs under heavy churn.

---

## Path to production

### Must add or change

| Area           | Today                                        | Needed                                                                                          |
| -------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Delivery HA    | In-memory cursor, `scope: local`             | Durable cursor; single active poller (or lease); defined catch-up and full-sync repair          |
| Mirror HA      | Process memory only                          | Shared/persisted mirror, sticky consumer, or an explicit “events on one replica” ops model      |
| Vendors        | OpenLDAP producer                            | AD (and others) on the same `ldap.change` contract, or document OpenLDAP-only support           |
| Observability  | Logs                                         | Metrics for poll lag, publish/consume rates, full-sync fallbacks, mirror size, resolve duration |
| Failure policy | Serialized chain + threshold full sync       | Tunable backoff, poison-event handling, alerts on repeated fallbacks                            |
| Scale          | Resolve + fingerprint all entities per event | Coalesce bursts; optional incremental relation updates; memory bounds                           |
| Security / ops | PoC bind and harness config                  | Validated TLS, least-privilege binds, accesslog sizing/purge runbooks                           |
| Packaging      | Spike surface                                | Stable public API, API reports, changesets, versioning; RHDH packaging if that is the ship path |
| Proof          | Local harness and tests                      | Soak, failover, rename/modrdn, filter drift, concurrent membership edits                        |

Also decide product-wise: near-real-time **events** (vendor-specific) versus a
portable **change-poll** incremental sync. Both need mirror-class relation and
identity state; neither is “events without a mirror.”

### Keep

- Hint → re-query (do not trust accesslog as the entity body)
- Shared `resolveOrgRelations` with full sync
- Identity cache for delete/rename
- Filter miss → removal
- Full sync as bootstrap and repair

---

## Recommendation

The OpenLDAP spike meets its goal: faster catalog updates with relation,
identity, and filter behavior aligned to full sync on a single process.

For production, treat that consumer correctness model as the core. Next
investments should be **durable delivery (cursor and HA)**, a clear **mirror
multi-replica story**, and **ops/packaging** (metrics, runbooks, API
stability). Add other directory producers only if the product must support
them. If minutes of lag are acceptable and vendor coupling is costly, evaluate
change-poll incremental sync in parallel—it reuses the same correctness
machinery rather than removing the mirror.
