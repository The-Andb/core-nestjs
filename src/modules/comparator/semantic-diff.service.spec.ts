import { SemanticDiffService } from './semantic-diff.service';

describe('SemanticDiffService', () => {
  const service = new SemanticDiffService();

  it('diffs a single-table DDL pair (existing behavior)', async () => {
    const source = `CREATE TABLE users (id INT, name VARCHAR(50));`;
    const target = `CREATE TABLE users (id INT, name VARCHAR(100));`;

    const report = await service.compare(source, target);

    expect(Object.keys(report.tables)).toEqual(['users']);
    expect(report.tables.users.changes.some(c => c.type === 'DATATYPE_CHANGE')).toBe(true);
  });

  it('diffs every table in a multi-table DDL dump, not just the first one', async () => {
    const source = `
      CREATE TABLE users (id INT, name VARCHAR(50));
      CREATE TABLE orders (id INT, total INT);
    `;
    const target = `
      CREATE TABLE users (id INT, name VARCHAR(50));
      CREATE TABLE orders (id INT, total DECIMAL(10,2));
    `;

    const report = await service.compare(source, target);

    // Only 'orders' changed; 'users' is identical so it should not appear.
    expect(Object.keys(report.tables)).toEqual(['orders']);
    expect(report.tables.orders.changes.some(c => c.type === 'DATATYPE_CHANGE')).toBe(true);
  });

  it('reports tables added or dropped between multi-table DDL dumps', async () => {
    const source = `
      CREATE TABLE users (id INT);
      CREATE TABLE legacy_logs (id INT);
    `;
    const target = `
      CREATE TABLE users (id INT);
      CREATE TABLE audit_logs (id INT);
    `;

    const report = await service.compare(source, target);

    expect(report.summary.some(s => s.includes("'legacy_logs'") && s.includes('CREATED'))).toBe(true);
    expect(report.summary.some(s => s.includes("'audit_logs'") && s.includes('DROPPED'))).toBe(true);
  });
});
