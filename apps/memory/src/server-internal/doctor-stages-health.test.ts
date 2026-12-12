/**
 * server-internal/doctor-stages-health.test.ts — doctor 의 정리·백업·디스크 판정과 상태 건수 (단계 G 설계 10.3·10.4, G4).
 *
 * 실제 bun:sqlite(+ sqlite-vec)와 실제 파일 시스템(임시 폴더)으로 검증한다. 시각은 판정 함수에 인자로 넘겨 시계를 고정한다.
 * 백업 회차는 실제 writeManifest 로 쓴 자료 fixture 다(test-utils/backup-round-fixture.ts). 글·이름은 전부 지어낸 것이다.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { EMBEDDING_DIMENSIONS } from "../embedding/factory.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import { cleanupTempDir, makeWalTempDir } from "../db/wal-test-helpers.ts";
import { formatInZone } from "../db/store-internal/helpers.ts";
import { BACKUP_HEALTH_FILE, initialBackupHealth, writeBackupHealth } from "../backup/backup-health.ts";
import { writeOffsiteReceipt } from "../backup/offsite-receipts.ts";
import { publicBackupReason } from "../backup/public-reason.ts";
import { writeUnverifiedRoundFixture, writeVerifiedRoundFixture } from "../test-utils/backup-round-fixture.ts";
import type { DoctorNotice } from "./doctor.ts";
import type { CleanupScheduleView } from "./types.ts";
import {
  availableBytes,
  BACKUP_EXPECTED_INTERVAL_MS,
  BACKUP_GRACE_MS,
  CLEANUP_FAILED_STREAK,
  CLEANUP_GRACE_MS,
  collectStateCounts,
  countConsecutiveFailedCleanupRuns,
  countOriginsWithoutInputKind,
  DOCTOR_NOTICE_CODES,
  evaluateBackupStage,
  evaluateCleanupStage,
  evaluateDiskStage,
  OFFSITE_EXPECTED_INTERVAL_MS,
  OFFSITE_GRACE_MS,
  repairNeededNotice,
} from "./doctor-stages-health.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: EMBEDDING_DIMENSIONS["bge-m3"] });
  store = new SqliteMemoryStore(db, embedder);
});
const tempDirs: string[] = [];
afterEach(() => {
  db.close();
  while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

function tempBackupDir(): string {
  const { dir } = makeWalTempDir("bara-doctor-health-");
  tempDirs.push(dir);
  return join(dir, "backups");
}

// ── 정리 단계 ─────────────────────────────────────────────────────────────

const ON: CleanupScheduleView = { state: "on", reason: null, intervalDays: 1 };

function insertRun(
  id: string,
  status: "running" | "completed" | "cancelled" | "failed",
  startedAtMs: number,
  extra: { options?: Record<string, unknown>; stopReason?: string } = {},
): void {
  db.run(
    `INSERT INTO cleanup_runs (run_id, trigger, status, started_at, finished_at, options_json, aggregates_json)
     VALUES (?, 'scheduled', ?, ?, ?, ?, ?)`,
    [
      id,
      status,
      formatInZone(new Date(startedAtMs)),
      status === "running" ? null : formatInZone(new Date(startedAtMs)),
      JSON.stringify(extra.options ?? {}),
      JSON.stringify(extra.stopReason === undefined ? {} : { stopReason: extra.stopReason }),
    ],
  );
}

describe("정리 단계(cleanup)", () => {
  test("일정 꺼짐은 정상이고 꺼진 이유가 알림 CLEANUP_OFF 에 실린다", () => {
    const notices: DoctorNotice[] = [];
    const now = Date.now();
    const off: CleanupScheduleView = { state: "off", reason: "llm.cleanup.enabled=false", intervalDays: 7 };
    // 실행 기록이 전혀 없고 서버를 켠 지 한 달이 지났어도 꺼진 일정은 비정상이 아니다.
    const stage = evaluateCleanupStage(db, off, now, now - 30 * DAY, notices);
    expect(stage.healthy).toBe(true);
    expect(notices).toEqual([
      { code: DOCTOR_NOTICE_CODES.CLEANUP_OFF, message: expect.stringContaining("llm.cleanup.enabled=false") },
    ]);
  });

  test("켜졌는데 서버를 켠 뒤 이틀 동안 전체 실행이 없으면 비정상(1일 주기), 반나절이면 정상", () => {
    const now = Date.now();
    const notices: DoctorNotice[] = [];
    const late = evaluateCleanupStage(db, ON, now, now - 2 * DAY, notices);
    expect(late.healthy).toBe(false);
    expect(late.detail).toContain("정기 정리가 예정보다 오래 안 돎");
    expect(late.detail).toContain("전체 실행이 한 번도 없음");
    expect(evaluateCleanupStage(db, ON, now, now - 12 * HOUR, notices).healthy).toBe(true);
    expect(notices).toEqual([]);
  });

  test("허용 시간은 ceil(주기)일 + 유예다 — 1.5일 주기는 2일 + 유예까지 기다린다", () => {
    const now = Date.now();
    const schedule: CleanupScheduleView = { state: "on", reason: null, intervalDays: 1.5 };
    insertRun("run-last-full", "completed", now - (2 * DAY + CLEANUP_GRACE_MS - HOUR));
    expect(evaluateCleanupStage(db, schedule, now, now - 10 * DAY, []).healthy).toBe(true);
    db.run("DELETE FROM cleanup_runs");
    insertRun("run-last-full", "completed", now - (2 * DAY + CLEANUP_GRACE_MS + HOUR));
    expect(evaluateCleanupStage(db, schedule, now, now - 10 * DAY, []).healthy).toBe(false);
  });

  test("마지막 전체 실행이 오래되면 비정상이고, 일부 단계만 돈 최근 실행은 전체 실행으로 세지 않는다", () => {
    const now = Date.now();
    insertRun("run-old-full", "completed", now - 3 * DAY);
    insertRun("run-recent-partial", "completed", now - HOUR, { options: { nodeIds: [1] } });
    const stage = evaluateCleanupStage(db, ON, now, now - 10 * DAY, []);
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain("마지막 전체 실행");
    insertRun("run-recent-full", "completed", now - 2 * HOUR);
    expect(evaluateCleanupStage(db, ON, now, now - 10 * DAY, []).healthy).toBe(true);
  });

  test(`전체 실행이 ${CLEANUP_FAILED_STREAK}번 연속 실패하면 비정상이고 마지막 원인이 실린다`, () => {
    const now = Date.now();
    insertRun("run-ok", "completed", now - 5 * HOUR);
    insertRun("run-fail-1", "failed", now - 3 * HOUR, { stopReason: "첫째 실패 원인" });
    expect(evaluateCleanupStage(db, ON, now, now - 10 * DAY, []).healthy).toBe(true);
    insertRun("run-fail-2", "failed", now - HOUR, { stopReason: "둘째 실패 원인" });
    const stage = evaluateCleanupStage(db, ON, now, now - 10 * DAY, []);
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain("정리 전체 실행 연속 실패 2회");
    expect(stage.detail).toContain("둘째 실패 원인");
    expect(stage.detail).not.toContain("첫째 실패 원인");
  });

  test("연속 실패는 취소·완료가 끼면 끊기고, 일부 실행·진행 중 실행은 세지 않는다", () => {
    const now = Date.now();
    insertRun("a", "failed", now - 6 * HOUR);
    insertRun("b", "failed", now - 5 * HOUR);
    insertRun("c", "cancelled", now - 4 * HOUR);
    insertRun("d", "failed", now - 3 * HOUR);
    insertRun("e", "failed", now - 2 * HOUR, { options: { stages: ["regex"] } });
    insertRun("f", "running", now - HOUR / 4);
    expect(countConsecutiveFailedCleanupRuns(db)).toEqual({ count: 1, lastReason: "원인 기록 없음" });
  });

  test("정체된 run(1시간 넘게 running)은 일정이 꺼져 있어도 비정상이다", () => {
    const now = Date.now();
    insertRun("run-stuck", "running", now - 2 * HOUR);
    const stage = evaluateCleanupStage(
      db,
      { state: "off", reason: "꺼짐", intervalDays: 7 },
      now,
      now,
      [],
    );
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain("정체된 run");
  });

  test("정체와 연속 실패가 겹치면 문제를 모두 detail 에 이어 붙인다", () => {
    const now = Date.now();
    insertRun("run-stuck", "running", now - 2 * HOUR);
    insertRun("f1", "failed", now - 5 * HOUR);
    insertRun("f2", "failed", now - 4 * HOUR);
    const stage = evaluateCleanupStage(db, ON, now, now - 10 * DAY, []);
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain("정체된 run");
    expect(stage.detail).toContain("연속 실패");
  });
});

// ── 백업 단계 ─────────────────────────────────────────────────────────────

function backupWiring(backupDir: string, enabled: boolean) {
  return {
    backupDir,
    enabled,
    minKeepCount: 3,
    cronTime: "04:00",
    dbPath: join(backupDir, "..", "bara.sqlite"),
    settingsFilePath: join(backupDir, "..", "settings.json"),
    appVersion: "0.0.0-test",
    schemaVersion: 1,
  };
}

describe("백업 단계(backup)", () => {
  test("백업이 꺼져 있으면 회차가 0개여도 정상이고 알림 BACKUP_OFF 만 더한다", () => {
    const notices: DoctorNotice[] = [];
    const stage = evaluateBackupStage(backupWiring(tempBackupDir(), false), Date.now(), null, notices);
    expect(stage.healthy).toBe(true);
    expect(notices.map((n) => n.code)).toEqual([DOCTOR_NOTICE_CODES.BACKUP_OFF]);
  });

  test("켜졌는데 검증 기록 없는 옛 회차만 있으면 비정상이고 옛 회차 수가 함께 나온다", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeUnverifiedRoundFixture(backupDir, now - HOUR);
    writeUnverifiedRoundFixture(backupDir, now - 2 * HOUR);
    const stage = evaluateBackupStage(backupWiring(backupDir, true), now, null, []);
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain("검증된 백업 회차 없음");
    expect(stage.detail).toContain("옛 회차 2개");
  });

  test("최신 검증 회차가 25시간 전이면 정상(다음 회차 직전 깜빡임 없음), 27시간 전이면 비정상", () => {
    const backupDir = tempBackupDir();
    const latest = Date.now() - 100 * DAY;
    writeVerifiedRoundFixture(backupDir, latest);
    expect(BACKUP_EXPECTED_INTERVAL_MS + BACKUP_GRACE_MS).toBe(26 * HOUR);
    const at25 = evaluateBackupStage(backupWiring(backupDir, true), latest + 25 * HOUR, null, []);
    expect(at25.healthy).toBe(true);
    const at27 = evaluateBackupStage(backupWiring(backupDir, true), latest + 27 * HOUR, null, []);
    expect(at27.healthy).toBe(false);
    expect(at27.detail).toContain("검증된 마지막 백업이 오래됨");
  });

  test("검증 회차가 최신이고 건강 기록의 연속 실패가 1 이상이면 비정상 + 마지막 실패 원인", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeVerifiedRoundFixture(backupDir, now - HOUR);
    writeBackupHealth(backupDir, {
      ...initialBackupHealth(),
      lastAttemptAt: new Date(now).toISOString(),
      consecutiveFailures: 1,
      lastFailure: { at: new Date(now).toISOString(), reason: "원본 DB 를 열 수 없다: bara.sqlite", stage: "setup" },
    });
    const stage = evaluateBackupStage(backupWiring(backupDir, true), now, null, []);
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain("백업 연속 실패 1회");
    expect(stage.detail).toContain("단계 setup");
    expect(stage.detail).toContain("원본 DB 를 열 수 없다");
  });

  test("연속 실패 0 인 건강 기록은 정상이다(성공해도 지난 실패는 남아 있다)", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeVerifiedRoundFixture(backupDir, now - HOUR);
    writeBackupHealth(backupDir, {
      ...initialBackupHealth(),
      consecutiveFailures: 0,
      lastFailure: { at: new Date(now - DAY).toISOString(), reason: "어제 실패", stage: "copy" },
    });
    expect(evaluateBackupStage(backupWiring(backupDir, true), now, null, []).healthy).toBe(true);
  });

  test("건강 기록 파일이 깨졌으면 비정상이고 원인이 나온다(처음 상태로 보지 않는다)", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeVerifiedRoundFixture(backupDir, now - HOUR);
    writeFileSync(join(backupDir, BACKUP_HEALTH_FILE), "{ 깨진 파일");
    const stage = evaluateBackupStage(backupWiring(backupDir, true), now, null, []);
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain("백업 건강 기록 오류");
    expect(stage.detail).toContain(BACKUP_HEALTH_FILE);
  });

  test("건강 기록을 쓰지 못했다는 메모리 오류도 비정상으로 드러난다(글은 backup-cron 이 바깥 이유로 지어 둔 것)", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeVerifiedRoundFixture(backupDir, now - HOUR);
    // 운영에서 healthWriteError 를 쓰는 유일한 곳(backup-cron)과 같은 방식으로 짓는다: 실제 파일 시스템 오류 → 바깥 이유.
    let fsError: unknown;
    try {
      readFileSync(join(backupDir, "no such dir", `${BACKUP_HEALTH_FILE}.tmp-1`));
    } catch (e) {
      fsError = e;
    }
    const written = `백업 건강 기록을 쓰지 못했다: ${publicBackupReason(fsError).reason}`;
    const stage = evaluateBackupStage(backupWiring(backupDir, true), now, written, []);
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain(`건강 기록 쓰기 실패: ${written}`);
    expect(stage.detail).toContain(`코드 ENOENT, 파일 ${BACKUP_HEALTH_FILE}.tmp-1`);
    expect(stage.detail).not.toContain(backupDir);
  });

  test("최신 검증 회차에서 상해 빠진 첨부가 있으면 알림 BACKUP_ASSETS_MISSING 에 그 수와 파일 이름이 나온다(판정 R113 Jx5-2)", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    const names = [`${"c".repeat(64)}.png`, `${"d".repeat(64)}.jpg`];
    writeVerifiedRoundFixture(backupDir, now - HOUR, { corruptAssets: names });
    const notices: DoctorNotice[] = [];
    evaluateBackupStage(backupWiring(backupDir, true), now, null, notices);
    const missing = notices.filter((n) => n.code === DOCTOR_NOTICE_CODES.BACKUP_ASSETS_MISSING);
    expect(missing).toHaveLength(1);
    expect(missing[0]!.message).toContain("첨부 2개가 상해 사본에서 빠졌다");
    expect(missing[0]!.message).toContain(names[0]!);
    expect(missing[0]!.message).toContain(names[1]!);
    expect(missing[0]!.message).not.toContain(backupDir);
  });

  test("더 새 검증 회차에 빠진 첨부가 없으면 옛 회차의 빠진 첨부로 알리지 않는다", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeVerifiedRoundFixture(backupDir, now - 2 * HOUR, { corruptAssets: [`${"c".repeat(64)}.png`] });
    writeVerifiedRoundFixture(backupDir, now - HOUR);
    const notices: DoctorNotice[] = [];
    evaluateBackupStage(backupWiring(backupDir, true), now, null, notices);
    expect(notices.map((n) => n.code)).not.toContain(DOCTOR_NOTICE_CODES.BACKUP_ASSETS_MISSING);
  });

  test("서버 밖 사본 영수증이 없으면 정상 + 알림 OFFSITE_STALE", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeVerifiedRoundFixture(backupDir, now - HOUR);
    const notices: DoctorNotice[] = [];
    expect(evaluateBackupStage(backupWiring(backupDir, true), now, null, notices).healthy).toBe(true);
    expect(notices.map((n) => n.code)).toEqual([DOCTOR_NOTICE_CODES.OFFSITE_STALE]);
  });

  test("영수증이 8일 전이면 알림, 7일 + 유예 안이면 알림 없음", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeVerifiedRoundFixture(backupDir, now - HOUR);
    const receipt = (ageMs: number) =>
      writeOffsiteReceipt(backupDir, {
        version: 1,
        round: "round-20260101-010101",
        receivedAt: new Date(now - ageMs).toISOString(),
        client: "시험 펫",
        recordedAt: new Date(now - ageMs).toISOString(),
      });
    expect(OFFSITE_EXPECTED_INTERVAL_MS + OFFSITE_GRACE_MS).toBe(8 * DAY);
    receipt(7 * DAY + 23 * HOUR);
    const fresh: DoctorNotice[] = [];
    evaluateBackupStage(backupWiring(backupDir, true), now, null, fresh);
    expect(fresh).toEqual([]);
    receipt(8 * DAY + HOUR);
    const stale: DoctorNotice[] = [];
    evaluateBackupStage(backupWiring(backupDir, true), now, null, stale);
    expect(stale.map((n) => n.code)).toEqual([DOCTOR_NOTICE_CODES.OFFSITE_STALE]);
    expect(stale[0]!.message).toContain("8일");
  });

  test("영수증 파일이 깨졌으면 단계는 정상으로 두고 별도 알림으로 드러낸다", () => {
    const backupDir = tempBackupDir();
    const now = Date.now();
    writeVerifiedRoundFixture(backupDir, now - HOUR);
    writeFileSync(join(backupDir, "offsite-receipts.json"), "깨짐");
    const notices: DoctorNotice[] = [];
    expect(evaluateBackupStage(backupWiring(backupDir, true), now, null, notices).healthy).toBe(true);
    expect(notices.map((n) => n.code)).toEqual([DOCTOR_NOTICE_CODES.OFFSITE_RECEIPT_UNREADABLE]);
  });
});

// ── 디스크 단계 ───────────────────────────────────────────────────────────

describe("디스크 단계(disk)", () => {
  test("여유 공간은 루트 예약분을 뺀 bavail × bsize 로 센다", () => {
    expect(availableBytes({ bavail: 1000, bsize: 4096 })).toBe(4_096_000);
    // bfree 가 더 커도(루트 예약분 포함) 쓰는 값은 bavail 이다.
    expect(availableBytes({ bavail: 10, bsize: 4096, bfree: 999_999 } as { bavail: number; bsize: number })).toBe(40_960);
  });

  test("백업 폴더가 아직 없어도(첫 회차 전) 가장 가까운 위쪽 폴더로 재서 정상이다", () => {
    const backupDir = tempBackupDir();
    const wiring = backupWiring(backupDir, true);
    mkdirSync(join(backupDir, ".."), { recursive: true });
    const stage = evaluateDiskStage(wiring);
    expect(stage.healthy).toBe(true);
    expect(stage.detail).toContain("GB");
  });

  test("같은 장치의 두 폴더는 한 번만 센다 — 문구에 폴더 이름이 둘로 갈리지 않는다", () => {
    const backupDir = tempBackupDir();
    mkdirSync(backupDir, { recursive: true });
    const stage = evaluateDiskStage(backupWiring(backupDir, true));
    expect(stage.healthy).toBe(true);
    expect(stage.detail).not.toContain("백업 폴더");
  });

  test("서버 절대 경로를 문구에 넣지 않는다 — 쓰기 불가 원인에서도 이름만 남는다", () => {
    const backupDir = tempBackupDir();
    const wiring = { ...backupWiring(backupDir, true), dbPath: join(backupDir, "없는폴더", "없는하위", "bara.sqlite") };
    const stage = evaluateDiskStage(wiring);
    expect(stage.healthy).toBe(false);
    expect(stage.detail).toContain("쓰기 불가");
    expect(stage.detail).not.toContain(backupDir);
  });

  test(":memory: DB 는 점검 대상이 아니다", () => {
    expect(evaluateDiskStage({ ...backupWiring(tempBackupDir(), true), dbPath: ":memory:" }).healthy).toBe(true);
    expect(evaluateDiskStage(undefined).healthy).toBe(true);
  });
});

// ── 상태 건수 ─────────────────────────────────────────────────────────────

describe("상태 건수(stateCounts)", () => {
  test("종류 기록 없는 원본 두 개 → 2, 종류가 있는 원본과 종류 없는 파생물은 세지 않는다", async () => {
    await store.addNode({ content: "가상 원본 하나: 종류 기록이 없다." });
    await store.addNode({ content: "가상 원본 둘: 종류 기록이 없다." });
    const withKind = await store.addNode({ content: "가상 원본 셋: 종류 기록이 있다.", metadata: { inputKind: "memo" } });
    await store.addNode({
      content: "가상 파생 문장: 종류 기록이 없어도 파생물이라 세지 않는다.",
      sourceType: "llm_extract",
      provenance: { kind: "derived", parentId: withKind, relation: "merged_into", edgeProvenance: "system", extractionOriginId: withKind },
    });
    expect(countOriginsWithoutInputKind(db)).toBe(2);
    const { counts, failures } = collectStateCounts(db);
    expect(failures).toEqual([]);
    expect(counts.originsWithoutInputKind).toBe(2);
    expect(counts.derivedProjectMismatch).toBe(0);
  });

  test("원본과 프로젝트가 다른 파생물 1개 → 1, 일곱 칸이 모두 숫자다", async () => {
    const origin = await store.addNode({ content: "가상 원본: 창고 열쇠는 관리실에 둔다.", project_id: "가상알파", metadata: { inputKind: "memo" } });
    await store.addNode({
      content: "창고 열쇠는 관리실에 있다.",
      sourceType: "llm_extract",
      project_id: "가상베타",
      metadata: { inputKind: "memo" },
      provenance: { kind: "derived", parentId: origin, relation: "merged_into", edgeProvenance: "system", extractionOriginId: origin },
    });
    const { counts, failures } = collectStateCounts(db);
    expect(failures).toEqual([]);
    expect(counts.derivedProjectMismatch).toBe(1);
    expect(counts.originsWithoutInputKind).toBe(0);
    for (const value of Object.values(counts)) expect(typeof value).toBe("number");
    expect(counts.hiddenPendingProposals).toBe(0);
    expect(counts.pendingProposals).toBe(0);
    expect(counts.openConflicts).toBe(0);
    expect(counts.consecutiveFailedCleanupRuns).toBe(0);
  });

  test("대기 제안은 정리 대상 거름을 통과한 것과 숨은 것으로 나눠 센다", async () => {
    const live = await store.addNode({ content: "가상 정리 대상 기억" });
    const proposal = (id: string, nodeId: number) =>
      db.run(
        `INSERT INTO cleanup_proposals (id, kind, status, payload_json) VALUES (?, 'entity_register', 'pending', ?)`,
        [id, JSON.stringify({ nodeId })],
      );
    // 숨은 제안 = 프로젝트에 AI 가 저장한 기억(정리 대상 제외 규칙)을 가리키는 제안.
    const aiNote = await store.addNode({ content: "가상 AI 프로젝트 기억", project_id: "가상알파", platform: "mcp", metadata: { tags: ["ai기록"] } });
    proposal("cp_visible", live);
    proposal("cp_hidden", aiNote);
    const { counts } = collectStateCounts(db);
    expect(counts.pendingProposals).toBe(1);
    expect(counts.hiddenPendingProposals).toBe(1);
  });

  test("한 건수의 조회가 실패하면 그 건수만 null 이고 원인이 실패 목록에 실린다", () => {
    db.run("DROP TABLE cleanup_proposals");
    const { counts, failures } = collectStateCounts(db);
    expect(counts.pendingProposals).toBeNull();
    expect(counts.hiddenPendingProposals).toBeNull();
    expect(counts.originsWithoutInputKind).toBe(0);
    expect(failures.map((f) => f.name).sort()).toEqual(["hiddenPendingProposals", "pendingProposals"]);
  });

  test("수리 알림 REPAIR_NEEDED 는 두 수리 신호 중 하나라도 1 이상일 때만 생긴다", () => {
    const zero = collectStateCounts(db).counts;
    expect(repairNeededNotice(zero)).toBeNull();
    const notice = repairNeededNotice({ ...zero, originsWithoutInputKind: 2, derivedProjectMismatch: 0 });
    expect(notice?.code).toBe(DOCTOR_NOTICE_CODES.REPAIR_NEEDED);
    expect(notice?.message).toContain("2건");
    expect(repairNeededNotice({ ...zero, derivedProjectMismatch: 1 })?.code).toBe("REPAIR_NEEDED");
    // 조회가 실패해 null 인 칸은 0 으로 보고 알림을 만들지 않는다(실패 자체는 warnings 에 따로 있다).
    expect(repairNeededNotice({ ...zero, originsWithoutInputKind: null, derivedProjectMismatch: null })).toBeNull();
  });
});
