/**
 * offsite-receipts.ts — 서버 밖 사본 "받음" 영수증(단계 G 설계 6.1·6.2).
 *
 * 원격 펫이 최신 검증 회차를 다 받아 확인한 뒤 `POST /backup/offsite/received` 로 알려 오면,
 * 서버는 그 사실을 `<backupDir>/offsite-receipts.json` 에 마지막 한 건으로 남긴다. 파일은
 * 임시 파일에 쓰고 디스크까지 내린(fsync) 뒤 이름을 바꿔 넣는다 — 정전 뒤 반쪽 영수증이 남지 않게.
 *
 * 읽기: 파일이 없으면 null(아직 받은 적 없음). 있는데 읽기·해석·모양 검사에 실패하면
 * `OffsiteReceiptReadError` — 깨진 파일을 "받은 적 없음"으로 바꿔 돌려주지 않는다.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fsyncDir } from "./backup-health.ts";
import { PublicFailureError, type PublicFailureDetail } from "./public-reason.ts";

export const OFFSITE_RECEIPTS_FILE = "offsite-receipts.json";

/** 받음 보고의 `client` 칸 최대 글자 수. 펫 식별 글 한 줄이면 충분하다. */
export const OFFSITE_CLIENT_MAX_CHARS = 200;

export interface OffsiteReceipt {
  version: 1;
  /** 받은 회차 폴더 이름(`round-YYYYMMDD-HHMMSS`). */
  round: string;
  /** 펫이 받기를 마친 시각(ISO, 펫이 보낸 값). */
  receivedAt: string;
  /** 보낸 쪽 이름(펫이 보낸 값). */
  client: string;
  /** 서버가 영수증을 적은 시각(ISO). */
  recordedAt: string;
}

/** 영수증 파일이 있는데 읽을 수 없거나 모양이 맞지 않다. `message` 는 서버 로그용 원문, `detail` 은 바깥용 재료(public-reason.ts). */
export class OffsiteReceiptReadError extends PublicFailureError {
  constructor(message: string, detail: PublicFailureDetail) {
    super(message, detail);
    this.name = "OffsiteReceiptReadError";
  }
}

function isOffsiteReceipt(v: unknown): v is OffsiteReceipt {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    r["version"] === 1 &&
    typeof r["round"] === "string" &&
    typeof r["receivedAt"] === "string" &&
    typeof r["client"] === "string" &&
    typeof r["recordedAt"] === "string"
  );
}

/** 마지막 영수증. 없으면 null, 깨졌으면 `OffsiteReceiptReadError`. */
export function readOffsiteReceipt(backupDir: string): OffsiteReceipt | null {
  const path = join(backupDir, OFFSITE_RECEIPTS_FILE);
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (e) {
    throw new OffsiteReceiptReadError(`${OFFSITE_RECEIPTS_FILE} 를 읽을 수 없다: ${(e as Error).message}`, {
      publicMessage: `${OFFSITE_RECEIPTS_FILE} 를 읽을 수 없다`, path, cause: e,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    // JSON 해석 오류의 원문은 파일 내용 조각을 담을 수 있어 바깥 문장에 넣지 않는다.
    throw new OffsiteReceiptReadError(`${OFFSITE_RECEIPTS_FILE} 가 JSON 이 아니다: ${(e as Error).message}`, {
      publicMessage: `${OFFSITE_RECEIPTS_FILE} 가 JSON 이 아니다`, cause: e,
    });
  }
  if (!isOffsiteReceipt(parsed)) {
    const text = `${OFFSITE_RECEIPTS_FILE} 의 모양이 서버 밖 사본 영수증 1판과 다르다`;
    throw new OffsiteReceiptReadError(text, { publicMessage: text });
  }
  return parsed;
}

/**
 * 영수증을 원자적으로 쓴다: 임시 파일에 쓰기 → fsync → 이름 바꾸기 → 폴더 fsync(Windows 제외,
 * backup-health.ts `fsyncDir`). 백업 폴더가 없으면 만든다. 실패는 그대로 던진다.
 */
export function writeOffsiteReceipt(backupDir: string, r: OffsiteReceipt): void {
  // 절대 경로로 바꿔 쓴다: Bun 1.3.6 / Windows 는 `..` 가 든 상대 경로의 recursive mkdir 이 EEXIST 를 던진다.
  const dir = resolve(backupDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const finalPath = join(dir, OFFSITE_RECEIPTS_FILE);
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  try {
    const fd = openSync(tmpPath, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(r, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, finalPath);
  } catch (e) {
    rmSync(tmpPath, { force: true });
    throw e;
  }
  fsyncDir(dir);
}
