import { SqliteDbDriver } from '../src/modules/driver/sqlite/sqlite.driver';
import { schemaTemplateSql } from '../src/modules/storage/schema_template';
import { ComparatorService } from '../src/modules/comparator/comparator.service';
import { ParserService } from '../src/modules/parser/parser.service';
import * as BetterSqlite3 from 'better-sqlite3';

const Database = (BetterSqlite3 as any).default || BetterSqlite3;

async function run() {
  const memDb = new Database(':memory:');
  memDb.exec(schemaTemplateSql);

  const srcDriver = new SqliteDbDriver({ host: ':memory:' });
  (srcDriver as any).db = memDb;

  const intro = srcDriver.getIntrospectionService();
  const ddl = await intro.getTableDDL('default', 'ddl_exports');
  
  console.log('--- SRC DDL (schemaTemplateSql snippet) ---');
  console.log(schemaTemplateSql.split('CREATE TABLE comparisons')[0]);
  
  console.log('--- DEST DDL (From Introspection) ---');
  console.log(ddl);

  const parser = new ParserService();
  const comparator = new ComparatorService(parser, {} as any, {
    getDomainNormalization: () => []
  } as any);

  const srcDdlStr = `CREATE TABLE ddl_exports (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL COLLATE NOCASE,
  database_name TEXT NOT NULL COLLATE NOCASE,
  database_type TEXT DEFAULT 'mysql',
  export_type TEXT NOT NULL COLLATE NOCASE,
  export_name TEXT NOT NULL COLLATE NOCASE,
  definer TEXT,
  schema_charset TEXT,
  schema_collation TEXT,
  ddl_charset TEXT,
  ddl_collation TEXT,
  ddl_content TEXT,
  checksum TEXT,
  file_path TEXT,
  exported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(environment, database_name, export_type, export_name, database_type)
);`;

  const diff = comparator.compareTables(srcDdlStr, ddl, 'sqlite', 'sqlite');
  console.log('Diff Operations:', JSON.stringify(diff.operations, null, 2));
}

run();
