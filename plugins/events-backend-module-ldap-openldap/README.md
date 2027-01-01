# `@backstage/plugin-events-backend-module-ldap-openldap`

PoC events-backend module that polls OpenLDAP `cn=accesslog` and publishes
`ldap.change` hints for `@backstage/plugin-catalog-backend-module-ldap`.

See [POC.md](./POC.md) for scope, correctness guarantees, why a mirror is
required (accesslog does not emit both sides of membership), performance
notes vs full sync, and non-goals.

## Local harness

```bash
docker compose -f plugins/events-backend-module-ldap-openldap/dev/docker-compose.yaml up -d
```

LDAP is on **host port `1389`**. Seed users: `alice`, `bob`. Group: `engineering`.

```ts
backend.add(import('@backstage/plugin-events-backend'));
backend.add(import('@backstage/plugin-events-backend-module-ldap-openldap'));
backend.add(import('@backstage/plugin-catalog-backend-module-ldap'));
```

Use `dev/app-config.poc.yaml`. Run a **full LDAP sync once** so the consumer
org mirror is seeded, then make LDAP changes and watch event-driven deltas.

### Manual demo

```bash
# displayName change
ldapmodify -H ldap://127.0.0.1:1389 -D 'cn=admin,dc=example,dc=org' -w admin <<'EOF'
dn: uid=bob,ou=people,dc=example,dc=org
changetype: modify
replace: cn
cn: Bob Demo
EOF

# membership change (engineering members)
ldapmodify -H ldap://127.0.0.1:1389 -D 'cn=admin,dc=example,dc=org' -w admin <<'EOF'
dn: cn=engineering,ou=groups,dc=example,dc=org
changetype: modify
replace: member
member: uid=alice,ou=people,dc=example,dc=org
EOF
```

Expect catalog updates for the touched users/groups without waiting for the
hourly full sync. Deletes/renames use the mirror’s cached transformed name.
