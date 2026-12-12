/**
 * 글 형식 2판 — 항목 자동 등록 기록·무시 기록 두 표의 왕복과 1판 묶음 읽기(단계 G 설계 9.2·9.3).
 * 실제 SQLite 스키마와 실제 내보내기·복원을 쓴다. 기억 행이 없어 임베딩 모델은 올리지 않는다.
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryDatabase } from '../db/migrations.ts';
import { exportPortableArchive } from './export.ts';
import { restorePortableArchive } from './restore.ts';
import { validatePortableArchive } from './validate.ts';
import { PORTABLE_FORMATS } from './collections.ts';
import { insertV2RegisterRows, V2_REGISTER_SEQUENCE } from './test-fixtures/restore-fixture.ts';
import { rewriteAsV1Archive } from './test-fixtures/v1-archive.ts';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const RECORD_SQL = 'SELECT id, source_node_id, item_kind, target_type, target_id, proposal_id, status, detail_json, reverted_at FROM entity_register_records ORDER BY id';
const IGNORE_SQL = 'SELECT source_node_id, kind, name_key, reason, created_at FROM entity_register_ignores ORDER BY source_node_id, kind, name_key';
const SEQUENCE_SQL = "SELECT seq FROM sqlite_sequence WHERE name = 'entity_register_records'";

async function registerSource() {
  const root = await mkdtemp(join(tmpdir(), 'bara-portable-v2-'));
  roots.push(root);
  const dbPath = join(root, 'source.sqlite');
  const assetDir = join(root, 'assets');
  await mkdir(join(assetDir, 'content'), { recursive: true });
  const db = openMemoryDatabase(dbPath);
  try {
    insertV2RegisterRows(db);
    const source = { records: db.query(RECORD_SQL).all(), ignores: db.query(IGNORE_SQL).all(), sequence: db.query(SEQUENCE_SQL).get() };
    return { root, dbPath, assetDir, archive: join(root, 'archive'), destination: join(root, 'target'), source };
  } finally {
    db.close();
  }
}

function readTarget(dbPath: string) {
  const db = openMemoryDatabase(dbPath);
  try {
    return { records: db.query(RECORD_SQL).all(), ignores: db.query(IGNORE_SQL).all(), sequence: db.query(SEQUENCE_SQL).get() };
  } finally {
    db.close();
  }
}

test('2판 export carries both register tables and the record allocator; restore keeps the same ids, source_node_id and sqlite_sequence', async () => {
  const f = await registerSource();
  expect(f.source.records).toHaveLength(2);
  expect(f.source.sequence).toEqual({ seq: V2_REGISTER_SEQUENCE });
  const manifest = await exportPortableArchive({ dbPath: f.dbPath, assetDir: f.assetDir, destination: f.archive });
  expect(manifest.version).toBe(2);
  expect(manifest.collections.entityRegisterRecords!.count).toBe(2);
  expect(manifest.collections.entityRegisterIgnores!.count).toBe(2);
  expect(manifest.allocators.entityRegisterRecords).toBe(String(V2_REGISTER_SEQUENCE));
  const exclusions = manifest.exclusions.map(e => e.name);
  expect(exclusions).not.toContain('entity_register_records');
  expect(exclusions).not.toContain('entity_register_ignores');

  const report = await restorePortableArchive({ archive: f.archive, destination: f.destination });
  expect(report.notices).toEqual([]);
  expect(report.counts.entityRegisterRecords).toBe(2);
  expect(report.counts.entityRegisterIgnores).toBe(2);
  const target = readTarget(report.dbPath);
  expect(target.records).toEqual(f.source.records);
  expect(target.ignores).toEqual(f.source.ignores);
  expect(target.sequence).toEqual(f.source.sequence);
});

test('a 1판 archive still validates and restores: the two register tables stay empty and the report carries one notice', async () => {
  const f = await registerSource();
  await exportPortableArchive({ dbPath: f.dbPath, assetDir: f.assetDir, destination: f.archive });
  await rewriteAsV1Archive(f.archive);
  const archive = await validatePortableArchive(f.archive);
  expect(archive.manifest.version).toBe(1);
  expect(Object.keys(archive.collections).sort()).toEqual(PORTABLE_FORMATS[1].collections.map(d => d.name).sort());

  const report = await restorePortableArchive({ archive: f.archive, destination: f.destination });
  expect(report.notices).toEqual(PORTABLE_FORMATS[1].restoreNotices);
  expect(report.notices).toHaveLength(1);
  expect(report.counts.entityRegisterRecords).toBeUndefined();
  const target = readTarget(report.dbPath);
  expect(target.records).toEqual([]);
  expect(target.ignores).toEqual([]);
  // 번호 할당기도 새 DB 와 같은 상태(1판에는 이 표의 할당기가 없다).
  const fresh = openMemoryDatabase(':memory:');
  try {
    expect(target.sequence).toEqual(fresh.query(SEQUENCE_SQL).get());
  } finally {
    fresh.close();
  }
});

test('a manifest is checked against its own version: 1판 with the 2판 collections, 2판 without them, and an unknown version are rejected', async () => {
  const f = await registerSource();
  await exportPortableArchive({ dbPath: f.dbPath, assetDir: f.assetDir, destination: f.archive });
  const path = join(f.archive, 'manifest.json');
  const original = JSON.parse(await readFile(path, 'utf8'));
  const mutations: Array<(m: any) => void> = [
    m => { m.version = 1; },
    m => { delete m.collections.entityRegisterIgnores; },
    m => { delete m.allocators.entityRegisterRecords; },
    m => { m.version = 3; },
  ];
  for (const mutate of mutations) {
    const m = structuredClone(original);
    mutate(m);
    await writeFile(path, JSON.stringify(m));
    await expect(validatePortableArchive(f.archive)).rejects.toThrow();
  }
  await writeFile(path, JSON.stringify({ ...original, version: 3 }));
  await expect(validatePortableArchive(f.archive)).rejects.toThrow('Unsupported archive format/version');
});

test('a register record whose source node was purged is carried as-is (no reference rule on the two tables)', async () => {
  const f = await registerSource();
  await exportPortableArchive({ dbPath: f.dbPath, assetDir: f.assetDir, destination: f.archive });
  const archive = await validatePortableArchive(f.archive);
  expect(archive.collections.memories).toEqual([]);
  expect(archive.collections.entityRegisterRecords!.map(r => r.sourceNodeId)).toContain(424242);
});
