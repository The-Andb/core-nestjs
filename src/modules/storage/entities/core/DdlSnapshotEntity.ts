import { Entity, PrimaryColumn, Column, CreateDateColumn, Index } from 'typeorm';

@Entity('ddl_snapshots')
@Index(['project_id', 'environment', 'database_name', 'ddl_type', 'ddl_name'])
export class DdlSnapshotEntity {
  @PrimaryColumn('text') id!: string;
  @Column('text', { nullable: true, default: '' }) project_id!: string;
  @Column('text') environment!: string;
  @Column('text') database_name!: string;
  @Column('text', { default: 'mysql' }) database_type!: string;
  @Column('text') ddl_type!: string;
  @Column('text') ddl_name!: string;
  @Column('text', { nullable: true }) file_path!: string;
  @Column('text', { nullable: true }) ddl_content!: string;
  @Column('text') hash!: string;
  @CreateDateColumn({ type: 'datetime' }) created_at!: Date;
}
