import { ComparatorService } from '../src/modules/comparator/comparator.service';
import { ParserService } from '../src/modules/parser/parser.service';

const parser = new ParserService();
const comparator = new ComparatorService(parser, {} as any, {
  getDomainNormalization: () => []
} as any);

const srcDDL = `CREATE TABLE \`ddl_exports\` (
  \`id\` varchar(36) NOT NULL,
  \`database_type\` varchar(50) NOT NULL,
  \`exported_at\` datetime NOT NULL,
  \`updated_at\` datetime NOT NULL,
  PRIMARY KEY (\`id\`)
)`;

const destDDL = `CREATE TABLE "ddl_exports" (
  "id" varchar(36) NOT NULL,
  "database_type" varchar(50) NOT NULL,
  "exported_at" datetime NOT NULL,
  "updated_at" datetime NOT NULL,
  PRIMARY KEY ("id")
)`;

// 1. Without cache
const srcParsed = parser.parseTableDetailed(srcDDL, 'sqlite');
const destParsed = parser.parseTableDetailed(destDDL, 'sqlite');

console.log('srcParsed id:', srcParsed?.columns.find(c => c.name === 'id'));
console.log('destParsed id:', destParsed?.columns.find(c => c.name === 'id'));

const diff = comparator.compareTables(srcDDL, destDDL, 'sqlite', 'sqlite');
console.log('Diff Operations:', diff.operations);
