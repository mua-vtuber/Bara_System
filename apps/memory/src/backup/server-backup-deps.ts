/**
 * 서버 백업 cron 한 회차의 입력 조립 — index.ts 에서 떼어 냈다(index.ts 는 import 하는 순간 서버를 띄워 테스트할 수 없다).
 *
 * 백업은 설정·비밀값 파일 경로를 스스로 고르지 않는다. 부팅이 resolveSettingsFilePaths 로 정해 설정 읽기·/settings
 * 라우트에 넘긴 바로 그 한 쌍(settingsFiles)을 받는다. 옛 백업은 비밀값 경로를 env BARA_SECRETS_PATH → data/secrets.json
 * 으로 따로 골라, .env.example 처럼 settings 가 data/ 밖에 있으면 서버가 키를 쓰는 settings 옆 secrets.json 을 빠뜨렸다.
 * 백업 라우트·실행 전 백업이 쓰는 묶음(serverBackupRouteDeps)도 여기서 만든다 — createMemoryApi 가 부른다.
 */
import { CURRENT_SCHEMA_VERSION } from "../db/migrations.ts";
import type { MemorySettings, SettingsFilePaths } from "../settings/memory-settings.ts";
import { APP_VERSION } from "../version.ts";
import type { BackupRunOutcome } from "./backup-cron.ts";
import type { BackupRunDeps } from "./backup-runner.ts";

export interface ServerBackupSources {
  /** 스냅샷 원본 DB 파일 — 일꾼이 자기 연결로 읽기 전용으로 연다(서버 연결은 넘기지 않는다). */
  dbPath: string;
  backupDir: string;
  assetDir: string;
  /** 부팅이 정한 settings·비밀값 한 쌍 — 서버가 설정을 읽고 /settings 가 키를 쓰는 그 파일들. */
  settingsFiles: SettingsFilePaths;
  sseTokenFilePath: string;
}

/** 부팅 값 그대로 BackupRunDeps 를 만든다. 경로를 새로 계산하지 않는다. */
export function serverBackupRunDeps(sources: ServerBackupSources): BackupRunDeps {
  return {
    dbPath: sources.dbPath,
    backupDir: sources.backupDir,
    assetDir: sources.assetDir,
    settingsFilePath: sources.settingsFiles.settingsPath,
    secretsFilePath: sources.settingsFiles.secretsPath,
    sseTokenFilePath: sources.sseTokenFilePath,
    appVersion: APP_VERSION,
    schemaVersion: CURRENT_SCHEMA_VERSION,
  };
}

/**
 * 백업 라우트(/backup/status·/backup/download·/backup/offsite)와 실행 전 백업(pre-write-backup.ts)이 쓰는 묶음
 * (MemoryApiDeps.backup). 미주입이면 그 라우트들은 503.
 */
export interface ServerBackupRouteDeps {
  backupDir: string;
  /** 설정 backup.enabled — 살아 있는 값이다(백업 스케줄러의 enabled 와 같은 출처). GET /backup/status 가 그대로 보인다. */
  readonly enabled: boolean;
  /** 설정 backup.minKeepCount — 나이와 상관없이 남기는 검증 회차 수. */
  minKeepCount: number;
  /** 설정 backup.cronTime("HH:MM", 설정 시간대). */
  cronTime: string;
  dbPath: string;
  settingsFilePath: string;
  appVersion: string;
  schemaVersion: number;
  /** 정기 백업 회차 하나를 지금 돌린다(backupCron.tickNow). 운영 데이터 수리·파생물 다시 만들기 실행 전 백업이 쓴다. 스케줄러가 없는 부팅이면 비어 있다. */
  runRoundNow?: () => Promise<BackupRunOutcome>;
}

/**
 * 라우트용 백업 묶음을 만든다. enabled 는 부를 때마다 liveSettings() 를 읽는다 — 대시보드에서 백업을 끄거나 켜면
 * 스케줄러(index.ts 의 `() => settings.backup.enabled`)와 상태 라우트·실행 전 백업이 같은 값을 본다(판정 R111 Jx3-2).
 * 폴더·보관 개수·시각은 부팅 값 그대로다(바꾸면 재시작해야 적용된다).
 */
export function serverBackupRouteDeps(
  liveSettings: () => MemorySettings,
  files: { dbPath: string; settingsFilePath: string },
): ServerBackupRouteDeps {
  const boot = liveSettings().backup;
  return {
    backupDir: boot.dir,
    get enabled() {
      return liveSettings().backup.enabled;
    },
    minKeepCount: boot.minKeepCount,
    cronTime: boot.cronTime,
    dbPath: files.dbPath,
    settingsFilePath: files.settingsFilePath,
    appVersion: APP_VERSION,
    schemaVersion: CURRENT_SCHEMA_VERSION,
  };
}
