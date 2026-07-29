import { SemanticMapper } from '../src/modules/comparator/utils/semantic-mapper';
import { ParserService } from '../src/modules/parser/parser.service';

const parser = new ParserService();

const srcDDL = `CREATE TABLE ddl_exports (
  id TEXT PRIMARY KEY,
  database_type TEXT DEFAULT 'mysql',
  exported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);`;

// Simulate SQLite introspection output
const destDDL = `CREATE TABLE "ddl_exports" (
  "id" TEXT,
  "database_type" TEXT DEFAULT 'mysql',
  "exported_at" DATETIME DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY("id")
);`;

const srcParsed = parser.parseTableDetailed(srcDDL, 'sqlite');
const destParsed = parser.parseTableDetailed(destDDL, 'sqlite');

const srcCols = srcParsed?.columns || [];
const destCols = destParsed?.columns || [];

for (const colName of ['id', 'database_type', 'exported_at', 'updated_at']) {
  const srcCol = srcCols.find(c => c.name === colName);
  const destCol = destCols.find(c => c.name === colName);
  
  console.log(`\n--- Comparing ${colName} ---`);
  console.log('SRC:', srcCol);
  console.log('DEST:', destCol);
  
  if (srcCol && destCol) {
    const properties = ['type', 'notNull', 'default', 'comment', 'collate', 'autoIncrement', 'pk'];
    for (const prop of properties) {
      if (SemanticMapper.shouldIgnoreProperty(prop, 'sqlite', 'sqlite')) continue;
      const isEqual = SemanticMapper.arePropertiesEqual(prop, srcCol[prop], destCol[prop], 'sqlite', 'sqlite');
      if (!isEqual) {
        console.log(`DIFF DETECTED in property '${prop}': src='${srcCol[prop]}', dest='${destCol[prop]}'`);
      }
    }
  }
}
