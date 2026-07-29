# Cross-Engine AST Compare & Migrate Correctness (MySQL ⇄ Postgres)

Status: planning complete, implementation not started.

## Requirement contract

- **Objective:** Fix AST compare + ALTER SQL generation so cross-engine MySQL⇄Postgres schema
  comparison is semantically correct and generated migration SQL actually runs on the target engine.
- **In scope:** column-level semantic compare, ALTER TABLE SQL generation, object DDL
  (trigger/procedure/function/view) cross-engine, both directions (MySQL→Postgres, Postgres→MySQL).
- **Out of scope:** SQLite as cross-engine source/target, auto-generating Postgres `CREATE FUNCTION`
  bodies for trigger logic translation, index/FK diff (already fixed in a prior session), UI/display,
  parser performance.
- **Whitelist for Phase 2 auto-translation:** INT, VARCHAR, TEXT, DATETIME/TIMESTAMP, BOOLEAN,
  DECIMAL, JSON/JSONB, ENUM (→ Postgres CHECK constraint). Anything outside this whitelist must be
  flagged `requiresManualReview`, never silently guessed.
- **Done criteria:**
  - Round-trip test: two semantically-equivalent MySQL/Postgres table DDLs → `hasChanges: false`.
  - Generated ALTER SQL parses successfully under `node-sql-parser` with the correct target dialect
    (proxy for "syntactically valid" — no live Postgres container in this repo's test bundle).

## Impact map

- **Directly touched:** `SemanticMapper` (comparator/utils/semantic-mapper.ts), `ComparatorService`
  (compareColumns/compareFromStorage/compareArbitraryDDL), `MysqlMigrator`/`PostgresMigrator`,
  `DialectTranslatorService`/`ParserService.translateDDL`, `IObjectDiff` (needs `tableName`),
  `postgres-ast.parser.ts` (IDENTITY column detection).
- **Downstream:** `andb-desktop` Compare UI (reads `operations[].definition` for user review before
  Alter), `andb-cli` (inherits via `BaseStorageStrategy`, no independent logic here).
- **Risk: HIGH** — this engine generates SQL that runs against real production/UAT databases. Partially
  mitigated by the existing UI review step before "Alter Target" is confirmed (verify this still holds
  in Phase 0.2 — do not weaken it).

## Plan

### Phase 0 — Safety net (do first, low risk)
1. Add `warnings: string[]` to `IDiffOperation`/`ITableDiff` — a place for migrators to attach explicit
   warnings ("UNSIGNED range loss", "ENUM not natively supported, using CHECK",
   "cross-engine trigger requires manual review") instead of silently generating SQL that may be wrong.
   - Verify: compiles, field is additive/optional, no existing consumer breaks.
2. Audit `andb-desktop`'s `CompareDetailView.vue` / migration confirm flow — confirm there is no
   auto-apply-without-review path today. Read-only; if an auto-apply path is found, stop and discuss
   before continuing to Phase 1-3.

### Phase 1 — Column-level false-positive/false-negative fixes (LOW-MEDIUM risk)
3. `SemanticMapper.normalizeType` — actually use the `dialect` param (currently ignored); extend the
   type map: `CHARACTER VARYING`↔`VARCHAR`, `DOUBLE PRECISION`↔`DOUBLE`, `TIMESTAMPTZ`↔`TIMESTAMP`/
   `DATETIME`, `JSON`/`JSONB`↔`JSON`, `ENUM(...)`↔ Postgres CHECK-backed columns.
   - Verify: new `semantic-mapper.spec.ts` with a two-way type-pair test table.
4. `autoIncrement` — detect `GENERATED ALWAYS/BY DEFAULT AS IDENTITY` in `postgres-ast.parser.ts`
   (currently only detects literal `serial`/`bigserial` dataType).
   - Verify: round-trip MySQL `AUTO_INCREMENT` vs Postgres `IDENTITY` → no diff on this property.
5. `default` — normalize MySQL `b'0'`/`b'1'` ↔ Postgres `false`/`true`.
   - Verify: explicit test case per default-value pair.
6. `comment` — add to `shouldIgnoreProperty` cross-engine (Postgres has no inline column comment
   syntax the same way MySQL does; direct comparison is pure noise today).
   - Verify: table with a MySQL column comment vs. no Postgres equivalent → no diff.
7. `unsigned` — keep ignoring cross-engine (correct), but attach a `warnings[]` entry when a MySQL
   UNSIGNED column loses its range guarantee migrating to Postgres INTEGER.
   - Verify: warning appears exactly when expected.

### Phase 2 — ALTER SQL generation using the correct migrator + dialect (MEDIUM-HIGH risk)
8. `ComparatorService` — stop hardcoding `new MysqlMigrator()` (comparator.service.ts:15); select the
   migrator based on `destDialect`, which is already threaded through `compareFromStorage`/
   `compareArbitraryDDL` but currently unused for this decision.
   - Verify: MySQL→Postgres migration produces `ALTER COLUMN ... TYPE` syntax, never `MODIFY COLUMN`.
9. Wire `DialectTranslatorService`/`translateDDL` into the pipeline: when `srcDialect !== destDialect`,
   translate the column definition before the migrator consumes it, restricted to the Phase-1-whitelist
   types above. Anything outside the whitelist → `requiresManualReview: true`, no guessing.
   - Verify: `TINYINT(3) UNSIGNED NOT NULL DEFAULT 0 COMMENT '...'` → correctly becomes
     `SMALLINT NOT NULL DEFAULT 0` on Postgres, with a warning about UNSIGNED and comment handled
     via separate `COMMENT ON COLUMN` (not inline).
10. Update `generateTableAlterSQL` in both migrators to consume the already-translated definition from
    step 9, removing the current regex-surgery-on-source-text approach.
    - Verify: full existing `mysql.migrator.spec.ts`/`postgres.migrator.spec.ts` suite still passes
      (same-engine paths must not regress — they're the most-used path today).

### Phase 3 — Object DDL (trigger/procedure/function/view) cross-engine (LOW risk for 3.1, scoped for 3.2)
11. Add `tableName` to `IObjectDiff` for triggers — fixes the `"unknown_table_fallback"` bug (every
    Postgres trigger DROP currently targets a literal nonexistent table name).
    - Verify: trigger diff generates `DROP TRIGGER IF EXISTS "x" ON "real_table_name"`.
12. Cross-engine trigger/procedure/function: do NOT attempt automatic body translation (MySQL body →
    PL/pgSQL is a different, much higher-risk project). Instead emit a scaffold + explicit
    `requiresManualReview: true`, and the UI must not allow one-click "Apply" for this case.
    - Verify: object diffs of type TRIGGER/PROCEDURE/FUNCTION across engines always carry
      `requiresManualReview: true` in their output.

## Branch / PR strategy

- Base: `main` (andb-core). Working branch: `fix/cross-engine-compare-migrate`.
- One PR per phase into `main`. No dual-PR (user confirmed: not using dual-pr flow here).
- Cherry-pick/merge order: Phase 0 → 1 → 2 → 3, each independently revertible.

## Verification

- Unit: new `semantic-mapper.spec.ts`; extended `mysql.migrator.spec.ts`/`postgres.migrator.spec.ts`.
- Integration proxy: parse generated SQL with `node-sql-parser` under the target dialect (no live
  Postgres container — user confirmed parse-valid is sufficient for now).
- Lint/typecheck: `npm run build` for `andb-core`/`andb-cli`; `vue-tsc` + `tsc -p tsconfig.electron.json`
  for `andb-desktop` after bumping the core dependency.
- Manual: re-test the real case that surfaced this work (trigger `AFTER_UPDATE_COLLECTION`, MySQL DEV
  vs Postgres UAT) after Phase 1+2 land.

## Decisions locked in

- No dual-PR for this work.
- Phase 3.2 (cross-engine trigger/procedure body translation) is explicitly deferred — scaffold +
  manual-review flag only, accepted as-is for now.
