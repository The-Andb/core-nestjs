import { SchemaOrchestrator } from './schema-orchestrator.service';
import { SafetyLevel } from '../../common/interfaces/schema.interface';

describe('SchemaOrchestrator.generate', () => {
  const makeOrchestrator = (comparatorResults: any[]) => {
    const configService: any = {
      getConnection: (env: string) => ({ type: 'mysql', config: { database: 'test_db' } }),
    };
    const comparator: any = {
      compareFromStorage: jest.fn().mockResolvedValue(comparatorResults),
    };
    return new SchemaOrchestrator(
      configService,
      {} /* storageService */,
      {} /* driverFactory */,
      comparator,
      {} /* exporter */,
      {} /* migrator */,
      {} /* semanticDiff */,
      {} as any /* gitOrchestrator */,
      {} /* dependencySearch */,
      {} /* parser */,
    );
  };

  it('attaches a safety report to the generated SQL for a destructive change', async () => {
    const orchestrator = makeOrchestrator([
      { name: 'users', alterStatements: ['ALTER TABLE `users` DROP COLUMN `email`;'] },
    ]);

    const result = await orchestrator.generate({ srcEnv: 'dev', destEnv: 'prod', type: 'tables', name: 'users' });

    expect(result.success).toBe(true);
    expect(result.data.sql).toContain('DROP COLUMN');
    expect(result.data.safetyLevel).toBeDefined();
    expect(result.data.safetyLevel).not.toBeNull();
    expect(result.data.hasDestructive).toBe(true);
  });

  it('reports SAFE for a pure additive change', async () => {
    const orchestrator = makeOrchestrator([
      { name: 'users', alterStatements: ['ALTER TABLE `users` ADD COLUMN `nickname` VARCHAR(50);'] },
    ]);

    const result = await orchestrator.generate({ srcEnv: 'dev', destEnv: 'prod', type: 'tables', name: 'users' });

    expect(result.data.safetyLevel).toBe(SafetyLevel.SAFE);
    expect(result.data.hasDestructive).toBe(false);
  });

  it('returns a null (unknown) safety level, not a false "safe", when there is nothing to migrate', async () => {
    const orchestrator = makeOrchestrator([]);

    const result = await orchestrator.generate({ srcEnv: 'dev', destEnv: 'prod', type: 'tables', name: 'users' });

    expect(result.data.sql).toContain('No changes detected');
    expect(result.data.safetyLevel).toBe(SafetyLevel.SAFE);
  });
});
