/**
 * 글 형식 "빠진 것 없음" 검사(단계 G 설계 9.3) — 표 목록은 지금 프로그램이 만드는 실제 스키마(sqlite_master)에서 읽는다.
 * 모음 수 같은 고정 숫자는 단언하지 않는다. 이행이 표를 더하거나 칸을 바꾸면서 collections.ts 판별 목록을 고치지 않으면
 * 여기서 실패한다.
 */
import { expect, test } from 'bun:test';
import { CURRENT_SCHEMA_VERSION, openMemoryDatabase } from '../db/migrations.ts';
import {
  CURRENT_PORTABLE_FORMAT, PORTABLE_FORMATS, SUPPORTED_SOURCE_SCHEMA_VERSIONS, assertSourceSchema,
  excludedTablesFor, isPortableIndexTable, readPortableCollections,
} from './collections.ts';

test('every schema scan and row read finalizes before strict SQLite close', () => {
  const db = openMemoryDatabase(':memory:');
  const version = assertSourceSchema(db);
  expect(Object.keys(readPortableCollections(db, CURRENT_PORTABLE_FORMAT, version)).sort())
    .toEqual(CURRENT_PORTABLE_FORMAT.collections.map(d => d.name).sort());
  expect(() => db.close(true)).not.toThrow();
});

test('every sqlite_master table is exactly one of: current-format collection, exclusion or search index', () => {
  const db = openMemoryDatabase(':memory:');
  try {
    const kinds = new Map((db.query('PRAGMA table_list').all() as Array<{ name: string; type: string; schema: string }>)
      .filter(t => t.schema === 'main').map(t => [t.name, t.type]));
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'").all() as Array<{ name: string }>)
      .map(r => r.name);
    expect(tables.length).toBeGreaterThan(0);
    const collectionTables = new Set(CURRENT_PORTABLE_FORMAT.collections.map(d => d.table));
    const excludedTables = new Set(Object.keys(excludedTablesFor(CURRENT_PORTABLE_FORMAT, CURRENT_SCHEMA_VERSION)));
    const unplaced: string[] = [];
    for (const name of tables) {
      const type = kinds.get(name);
      if (type === undefined) throw new Error('PRAGMA table_list 에 없는 표: ' + name);
      const homes = [collectionTables.has(name), excludedTables.has(name), isPortableIndexTable({ name, type })].filter(Boolean).length;
      if (homes !== 1) unplaced.push(`${name}(${homes})`);
    }
    expect(unplaced).toEqual([]);
    // 거꾸로: 판별 목록의 모든 표가 실제 스키마에 있다(지운 표가 목록에 남지 않는다).
    for (const name of [...collectionTables, ...excludedTables]) expect(tables).toContain(name);
  } finally {
    db.close();
  }
});

test('every format lists its collections, allocators and exclusions without overlap', () => {
  for (const format of Object.values(PORTABLE_FORMATS)) {
    const tables = format.collections.map(d => d.table);
    expect(new Set(tables).size).toBe(tables.length);
    const excluded = Object.keys(excludedTablesFor(format, CURRENT_SCHEMA_VERSION));
    expect(excluded.filter(name => tables.includes(name))).toEqual([]);
    for (const [name, table] of Object.entries(format.allocators)) {
      const descriptor = format.collections.find(d => d.name === name);
      expect(descriptor?.table).toBe(table);
    }
  }
});

test('2판 adds the auto-register record and ignore tables that 1판 excludes, and allocates the AUTOINCREMENT one', () => {
  const v1 = PORTABLE_FORMATS[1];
  const v2 = PORTABLE_FORMATS[2];
  expect(CURRENT_PORTABLE_FORMAT).toBe(v2);
  const v1Excluded = Object.keys(excludedTablesFor(v1, CURRENT_SCHEMA_VERSION));
  for (const table of ['entity_register_records', 'entity_register_ignores']) {
    expect(v1Excluded).toContain(table);
    expect(v1.collections.some(d => d.table === table)).toBe(false);
    const descriptor = v2.collections.find(d => d.table === table);
    expect(descriptor).toBeDefined();
    expect(descriptor!.references).toEqual([]);
  }
  expect(v2.allocators.entityRegisterRecords).toBe('entity_register_records');
  expect(v1.restoreNotices.join('\n')).toContain('entity_register_records');
  expect(v2.restoreNotices).toEqual([]);
  // 2판의 AUTOINCREMENT 표는 모두 할당기 목록에 있다(실제 스키마의 sqlite_sequence 대상에서 읽음).
  const db = openMemoryDatabase(':memory:');
  try {
    const autoincrement = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%AUTOINCREMENT%'").all() as Array<{ name: string }>)
      .map(r => r.name).filter(name => v2.collections.some(d => d.table === name));
    expect(autoincrement.sort()).toEqual(Object.values(v2.allocators).sort());
  } finally {
    db.close();
  }
});

test('supported source schema range ends at the current schema version', () => {
  expect(SUPPORTED_SOURCE_SCHEMA_VERSIONS.at(-1)).toBe(CURRENT_SCHEMA_VERSION);
  expect(SUPPORTED_SOURCE_SCHEMA_VERSIONS).toContain(47);
});
