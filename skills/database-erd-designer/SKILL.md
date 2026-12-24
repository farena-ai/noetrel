---
name: database-erd-designer
description: "Designs clean relational schemas and Mermaid entity-relationship diagrams with primary/foreign keys, cardinality, indexes, and access-pattern checks. Use when designing new tables, reviewing data models, or documenting a database."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "architecture-diagrams"
---

# Database ERD designer

## 1. Start from real queries and invariants
- List the top 5–8 read and write queries the feature must serve, plus uniqueness, retention, and multi-tenant isolation rules.

## 2. Model entities and relationships cleanly
- Define tables, primary keys, column types, nullability, timestamps, and foreign-key delete behavior (`CASCADE`, `RESTRICT`, `SET NULL`).
- Avoid polymorphic untyped foreign keys and unbounded JSON blobs for fields that need filtering or indexing.

## 3. Render a valid Mermaid `erDiagram`
- Show exact cardinality (`||--o{`, `}o--||`, `||--||`), PK/FK annotations, and concise relationship verbs.
- Keep column lists focused on keys, status/enum fields, and core attributes.

## 4. Validate indexes and lifecycle
- Map each hot query to a covering or composite index and flag any full-table scans.
- Specify retention, archival, and deletion behavior (including cascading cleanup on account/disconnect purge).
