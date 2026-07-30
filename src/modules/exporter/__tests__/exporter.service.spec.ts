import { ExporterService } from '../exporter.service';
import { DriverFactoryService } from '../../driver/driver-factory.service';
import { ProjectConfigService } from '../../config/project-config.service';
import { ConnectionType } from '../../../common/interfaces/connection.interface';
import * as fs from 'fs';

jest.mock('fs');

describe('ExporterService', () => {
  let service: ExporterService;
  let driverFactory: jest.Mocked<DriverFactoryService>;
  let configService: jest.Mocked<ProjectConfigService>;
  let storageService: any;
  let mockIntrospection: any;
  let mockDriver: any;

  beforeEach(() => {
    mockIntrospection = {
      listTables: jest.fn().mockResolvedValue(['users']),
      listViews: jest.fn().mockResolvedValue([]),
      listProcedures: jest.fn().mockResolvedValue([]),
      listFunctions: jest.fn().mockResolvedValue([]),
      listTriggers: jest.fn().mockResolvedValue([]),
      listEvents: jest.fn().mockResolvedValue([]),
      getTableDDL: jest.fn().mockResolvedValue('CREATE TABLE `users` (`id` int);'),
      getViewDDL: jest.fn().mockResolvedValue(''),
      getProcedureDDL: jest.fn().mockResolvedValue(''),
      getFunctionDDL: jest.fn().mockResolvedValue(''),
      getTriggerDDL: jest.fn().mockResolvedValue(''),
      getEventDDL: jest.fn().mockResolvedValue(''),
    };

    mockDriver = {
      connect: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      getIntrospectionService: jest.fn().mockReturnValue(mockIntrospection),
    };

    driverFactory = {
      create: jest.fn().mockResolvedValue(mockDriver),
    } as any;

    configService = {
      getConnection: jest.fn().mockReturnValue({
        type: ConnectionType.MYSQL,
        config: { database: 'test_db' },
      }),
      getCurrentProject: jest.fn().mockReturnValue({
        name: 'test_project'
      }),
    } as any;

    storageService = {
      saveDDL: jest.fn().mockResolvedValue(undefined),
    };

    const mockParserService = {
      uppercaseKeywords: jest.fn().mockImplementation((s) => s),
    };

    (fs.existsSync as jest.Mock).mockReturnValue(true);
    (fs.mkdirSync as jest.Mock).mockReturnValue(undefined);
    (fs.writeFileSync as jest.Mock).mockReturnValue(undefined);
    (fs.renameSync as jest.Mock).mockReturnValue(undefined);

    service = new ExporterService(driverFactory, configService, mockParserService as any, storageService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('exportSchema', () => {
    it('should export tables and return summary', async () => {
      const summary = await service.exportSchema('dev');

      expect(driverFactory.create).toHaveBeenCalled();
      expect(mockDriver.connect).toHaveBeenCalled();
      expect(mockDriver.disconnect).toHaveBeenCalled();
      expect(summary.TABLES).toBe(1);
      expect(storageService.saveDDL).toHaveBeenCalledWith(
        'dev', 'test_db', 'TABLES', 'users',
        expect.stringContaining('CREATE TABLE'),
        'mysql',
        undefined,
        '',
        '',
        null,
        null
      );
    });

    it('should throw if connection not found', async () => {
      configService.getConnection.mockReturnValue(undefined as any);
      await expect(service.exportSchema('unknown')).rejects.toThrow('Connection not found');
    });

    it('should disconnect even if export fails', async () => {
      mockIntrospection.listTables.mockRejectedValue(new Error('Query failed'));
      await expect(service.exportSchema('dev')).rejects.toThrow('Query failed');
      expect(mockDriver.disconnect).toHaveBeenCalled();
    });

    it('should export with a specific name filter', async () => {
      const summary = await service.exportSchema('dev', 'users');
      // When specificName is provided, it's used directly instead of listing
      expect(summary.TABLES).toBe(1);
    });

    it('should export views, procedures, triggers etc.', async () => {
      mockIntrospection.listViews.mockResolvedValue(['v_report']);
      mockIntrospection.getViewDDL.mockResolvedValue('CREATE VIEW v_report AS SELECT 1;');
      mockIntrospection.listTriggers.mockResolvedValue(['trg_audit']);
      mockIntrospection.getTriggerDDL.mockResolvedValue('CREATE TRIGGER trg_audit AFTER INSERT ON users FOR EACH ROW BEGIN END;');

      const summary = await service.exportSchema('dev');
      expect(summary.VIEWS).toBe(1);
      expect(summary.TRIGGERS).toBe(1);
    });

    it('should return savedCount, errorCount and errors alongside the type summary (E2)', async () => {
      const summary: any = await service.exportSchema('dev');
      expect(summary.savedCount).toBe(1);
      expect(summary.errorCount).toBe(0);
      expect(summary.errors).toEqual([]);
    });

    it('should surface per-object failures in errors[] instead of only logging (E2)', async () => {
      mockIntrospection.listTables.mockResolvedValue(['users', 'broken']);
      mockIntrospection.getTableDDL.mockImplementation((_db: string, name: string) => {
        if (name === 'broken') return Promise.reject(new Error('boom'));
        return Promise.resolve('CREATE TABLE `users` (`id` int);');
      });

      const summary: any = await service.exportSchema('dev');
      expect(summary.savedCount).toBe(1);
      expect(summary.errorCount).toBe(1);
      expect(summary.errors).toEqual([
        { type: 'TABLES', name: 'broken', message: 'boom' },
      ]);
    });

    it('should serialize concurrent exportSchema calls for the same env without dropping either result (E3)', async () => {
      let inFlight = 0;
      let maxConcurrent = 0;
      let resolveFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { resolveFirst = resolve; });
      let firstCallSeen = false;

      mockIntrospection.listTables.mockImplementation(async () => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        if (!firstCallSeen) {
          firstCallSeen = true;
          await firstGate;
        }
        inFlight--;
        return ['users'];
      });

      const first = service.exportSchema('dev');
      const second = service.exportSchema('dev');

      await Promise.resolve();
      await Promise.resolve();
      resolveFirst();

      const [firstResult, secondResult]: any = await Promise.all([first, second]);
      // The lock must serialize the two calls: the second call's work
      // should never overlap with the first's gated section.
      expect(maxConcurrent).toBe(1);
      expect(firstResult.TABLES).toBe(1);
      expect(secondResult.TABLES).toBe(1);
    });
  });

  describe('exportTableData', () => {
    beforeEach(() => {
      mockDriver.query = jest.fn().mockResolvedValue([
        { id: 1, name: 'Alice', created_at: new Date('2026-01-01') },
        { id: 2, name: 'Bob', created_at: new Date('2026-02-01') },
      ]);
    });

    it('should export data as JSON', async () => {
      const result = await service.exportTableData('dev', 'users', 'json', '/tmp/users.json');
      expect(result.count).toBe(2);
      expect(fs.writeFileSync).toHaveBeenCalledWith('/tmp/users.json.tmp', expect.stringContaining('"Alice"'));
      expect(fs.renameSync).toHaveBeenCalledWith('/tmp/users.json.tmp', '/tmp/users.json');
    });

    it('should export data as CSV', async () => {
      const result = await service.exportTableData('dev', 'users', 'csv', '/tmp/users.csv');
      expect(result.count).toBe(2);
      expect(fs.writeFileSync).toHaveBeenCalledWith('/tmp/users.csv.tmp', expect.stringContaining('id,name,created_at'));
      expect(fs.writeFileSync).toHaveBeenCalledWith('/tmp/users.csv.tmp', expect.stringContaining('1,"Alice"'));
      expect(fs.renameSync).toHaveBeenCalledWith('/tmp/users.csv.tmp', '/tmp/users.csv');
    });

    it('should handle empty data', async () => {
      mockDriver.query.mockResolvedValue([]);
      const result = await service.exportTableData('dev', 'users', 'csv', '/tmp/empty.csv');
      expect(result.count).toBe(0);
      expect(fs.writeFileSync).toHaveBeenCalledWith('/tmp/empty.csv.tmp', '');
      expect(fs.renameSync).toHaveBeenCalledWith('/tmp/empty.csv.tmp', '/tmp/empty.csv');
    });

    it('should write atomically via a tmp file even when write fails (E1)', async () => {
      (fs.writeFileSync as jest.Mock).mockImplementationOnce(() => { throw new Error('disk full'); });
      await expect(service.exportTableData('dev', 'users', 'json', '/tmp/users.json')).rejects.toThrow('disk full');
      // renameSync must never be called if the tmp write failed, so no
      // half-written file is ever promoted to the final path.
      expect(fs.renameSync).not.toHaveBeenCalled();
    });

    it('should flag truncated=true when row count hits the safety limit (E4)', async () => {
      const rows = Array.from({ length: 10000 }, (_, i) => ({ id: i }));
      mockDriver.query.mockResolvedValue(rows);
      const result: any = await service.exportTableData('dev', 'users', 'json', '/tmp/users.json');
      expect(result.truncated).toBe(true);
    });

    it('should flag truncated=false when row count is under the safety limit', async () => {
      const result: any = await service.exportTableData('dev', 'users', 'json', '/tmp/users.json');
      expect(result.truncated).toBe(false);
    });
  });
});
