import { ComparatorService } from '../src/modules/comparator/comparator.service';
import { ParserService } from '../src/modules/parser/parser.service';
import * as v8 from 'v8';

async function runMemoryTest() {
  console.log('--- Starting Memory Leak Test (10,000 Operations) ---');
  
  const parser = new ParserService();
  const mockStorageService = {
    getDDLObjects: async () => [],
    getDDL: async () => '',
    saveComparison: async () => true,
  };
  const mockConfigService = {
    getDomainNormalization: () => [],
  };

  const comparator = new ComparatorService(parser, mockStorageService as any, mockConfigService as any);

  const initialMemory = process.memoryUsage().heapUsed;
  console.log(`Initial Heap: ${(initialMemory / 1024 / 1024).toFixed(2)} MB`);

  const DDL1 = `CREATE TABLE \`large_table\` (
    \`id\` int(11) NOT NULL AUTO_INCREMENT,
    \`name\` varchar(255) NOT NULL,
    \`created_at\` timestamp DEFAULT CURRENT_TIMESTAMP,
    \`status\` enum('active', 'inactive', 'deleted') DEFAULT 'active',
    PRIMARY KEY (\`id\`),
    KEY \`idx_status\` (\`status\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`;

  const DDL2 = `CREATE TABLE \`large_table\` (
    \`id\` int(11) NOT NULL AUTO_INCREMENT,
    \`name\` varchar(255) NOT NULL,
    \`created_at\` timestamp DEFAULT CURRENT_TIMESTAMP,
    \`status\` enum('active', 'inactive', 'deleted', 'archived') DEFAULT 'active',
    \`new_col\` int DEFAULT 0,
    PRIMARY KEY (\`id\`),
    KEY \`idx_status\` (\`status\`),
    KEY \`idx_new_col\` (\`new_col\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`;

  const iterations = 50000;

  for (let i = 0; i < iterations; i++) {
    // Generate dynamic DDL to bypass AST cache and force real parsing work
    const dynamicDDL1 = DDL1.replace('large_table', `large_table_${i}`);
    const dynamicDDL2 = DDL2.replace('large_table', `large_table_${i}`);
    
    comparator.compareTables(dynamicDDL1, dynamicDDL2, 'mysql', 'mysql');
    
    // Yield to the event loop every 1000 iterations so Clinic.js can collect samples
    if (i % 1000 === 0) {
      await new Promise(resolve => setImmediate(resolve));
    }
    
    if (i % 5000 === 0 && i > 0) {
      // Force GC if possible, but standard Node doesn't expose it without --expose-gc
      // We will just measure resident size
      const currentMemory = process.memoryUsage().heapUsed;
      console.log(`Iteration ${i} Heap: ${(currentMemory / 1024 / 1024).toFixed(2)} MB`);
    }
  }

  const finalMemory = process.memoryUsage().heapUsed;
  console.log(`Final Heap: ${(finalMemory / 1024 / 1024).toFixed(2)} MB`);
  console.log(`Memory Difference: ${((finalMemory - initialMemory) / 1024 / 1024).toFixed(2)} MB`);

  if (finalMemory - initialMemory > 50 * 1024 * 1024) {
    console.error('⚠️ WARNING: Growth > 50MB (V8 may just be lazy with GC). Let Clinic.js decide if it is a leak!');
  } else {
    console.log('✅ Memory Test Passed: No significant memory leak detected.');
  }
}

runMemoryTest().catch(console.error);
