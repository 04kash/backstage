# `@backstage/plugin-events-backend-module-ldap-openldap`

PoC events-backend module that polls OpenLDAP `cn=accesslog` and publishes
`ldap.change` hints for `@backstage/plugin-catalog-backend-module-ldap`.

The catalog consumer treats payloads as **hints only**: it re-queries LDAP with
the configured filters/attributes, handles add/modify/delete/rename (including
removing the previous DN on rename), refreshes direct group members, and falls
back to a full sync after repeated processing failures. Scheduled full sync
remains the reconciliation path for org-wide relation consistency.

This is spike-quality code for RHIDP-13251. The accesslog cursor is in-memory;
production must persist it for multi-replica deployments.

## Local harness

```bash
docker compose -f plugins/events-backend-module-ldap-openldap/dev/docker-compose.yaml up -d
```

LDAP is exposed on **host port `1389`** (rootless Docker cannot bind 389).

Seed users: `alice`, `bob`. Group: `engineering`.

Wire the example backend with `dev/app-config.poc.yaml` and:

```ts
backend.add(import('@backstage/plugin-events-backend'));
backend.add(import('@backstage/plugin-events-backend-module-ldap-openldap'));
backend.add(import('@backstage/plugin-catalog-backend-module-ldap'));
```

## Manual test ideas

```bash
# modify user
ldapmodify -x -H ldap://127.0.0.1:1389 -D cn=admin,dc=example,dc=org -w admin <<'EOF'
dn: uid=alice,ou=people,dc=example,dc=org
changetype: modify
replace: cn
cn: Alice Updated
EOF

# membership change
ldapmodify -x -H ldap://127.0.0.1:1389 -D cn=admin,dc=example,dc=org -w admin <<'EOF'
dn: cn=engineering,ou=groups,dc=example,dc=org
changetype: modify
delete: member
member: uid=bob,ou=people,dc=example,dc=org
EOF
```

Watch catalog provider logs for `Processing LDAP change event` and confirm the
entity updates before the hourly full sync.
