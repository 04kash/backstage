---
'@backstage/plugin-catalog-backend-module-ldap': patch
---

The LDAP organization provider can subscribe to `ldap.change` events and apply catalog delta updates from change hints, while keeping scheduled full synchronization as reconciliation. This is intended for use with vendor-specific event producers such as an OpenLDAP accesslog poller.
