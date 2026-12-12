/**
 * backup-constants.ts — 백업 회차·내려받기 스냅샷이 함께 쓰는 값 한 곳(단계 G 설계 2.4).
 *
 * 스냅샷·검증·해시는 본 서버와 따로 도는 일꾼(snapshot-worker.ts)에서 한다. 아래 값은 그
 * 일꾼과 일꾼을 띄우는 쪽(snapshot-job.ts), 회차 실행(backup-runner.ts), 내려받기 라우트가
 * 같은 숫자를 두 번 적지 않도록 여기서만 정한다.
 */
import { DB_BUSY_TIMEOUT_MS } from "../db/connection-pragmas.ts";

/**
 * 일꾼 한 번(스냅샷 + 검증 + 해시 또는 ZIP)의 시간 한도(밀리초). 100배 규모 DB 를 A1 에서
 * 뜰 때의 추정 15~25초(설계 13장)보다 20배 이상 넉넉하다. 넘으면 일꾼을 끝내고
 * `SnapshotJobError("timeout")`.
 */
export const SNAPSHOT_JOB_TIMEOUT_MS = 600_000;

/**
 * 일꾼이 원본 DB 를 읽기 전용으로 열 때 거는 busy_timeout. 서버 연결과 같은 값을 쓴다
 * (같은 값을 두 번 적지 않는다 — db/connection-pragmas.ts 가 단일 출처).
 */
export const SNAPSHOT_BUSY_TIMEOUT_MS = DB_BUSY_TIMEOUT_MS;

/**
 * 비교 표 행 수가 "스냅샷 전·후 원본 수 사이"를 벗어났을 때 스냅샷을 지우고 다시 뜨는
 * 횟수. 넣기와 지우기가 같은 몇 초에 섞이는 드문 경우라 한 번이면 된다. 또 벗어나면
 * `SnapshotJobError("count-mismatch")`.
 */
export const SNAPSHOT_COUNT_RETRY = 1;

/**
 * 원본과 스냅샷의 행 수를 범위 비교하는 표 — 기억·보관 기억·관계·벡터·첨부 기록.
 * 같음 비교가 아닌 이유: `VACUUM INTO` 는 트랜잭션 안에서 거절돼 스냅샷과 같은 순간의
 * 원본 행 수를 셀 수 없다(설계 1장 실험, 12장 11).
 */
export const BACKUP_COMPARED_TABLES: readonly string[] = [
  "knowledge_nodes",
  "knowledge_nodes_archive",
  "knowledge_edges",
  "vec_nodes",
  "asset_files",
];

/**
 * 대시보드 ZIP 내려받기가 스냅샷·ZIP 을 만드는 임시 폴더 이름(백업 폴더 바로 아래).
 * 응답이 끝나거나 끊기면 그 요청의 하위 폴더를 지우고, 프로세스가 죽어 남은 것은
 * 시작 때 `cleanupDownloadTemp` 가 지운다.
 */
export const DOWNLOAD_TEMP_DIR = "download-tmp";

/**
 * 서버가 켜질 때 놓친 회차를 보충하기까지 기다리는 시간(밀리초, 단계 G 설계 3.3·Q4). 켜진 직후의
 * 모델 적재·첫 요청과 겹치지 않게 5분 뒤에 한 번 돈다. 최신 검증 회차가 직전 예정 시각보다
 * 오래됐을 때만 예약한다.
 */
export const BACKUP_CATCHUP_DELAY_MS = 300_000;
