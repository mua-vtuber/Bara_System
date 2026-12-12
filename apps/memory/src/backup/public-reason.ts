/**
 * public-reason.ts — 바깥으로 내보내는 백업 실패 이유를 "알려진 재료"로 짓는다(단계 G 설계 0장 원칙 5, 판정 R105).
 *
 * 예전에는 오류 원문(message)에서 절대 경로를 정규식으로 지웠다. 글 모양으로 경로를 가려내는 방식은 고칠 때마다
 * 다른 구멍(공백 든 폴더, 작은따옴표 든 이름, 주소 바로 뒤에 붙은 경로, `C://` 꼴)이 생겼다. 이제 바깥 이유에는
 * 오류 원문을 아예 넣지 않고 아래 재료로만 글을 짓는다.
 *   - 우리 코드가 던지는 이름 붙은 오류(`PublicFailureError` 를 잇는 오류)의 바깥용 문장 `publicMessage`.
 *     던지는 자리에서 고정 글로 적는다. 경로나 다른 오류의 원문을 넣지 않는다.
 *   - 오류 코드: errno(`ENOENT`)·SQLite(`SQLITE_BUSY`)·Node(`ERR_…`) 같은 대문자 코드. 원인 사슬(`cause`)에서 찾는다.
 *   - 오류가 가리키는 파일의 이름(경로의 마지막 조각). 오류의 `path` 칸이나 던지는 자리가 넘긴 경로에서 뗀다.
 * 단계(stage)는 이유 글과 따로 나간다(이벤트 payload·건강 기록의 `stage` 칸, doctor·봇 DM 이 함께 보인다).
 * 우리 오류가 아닌 오류는 "예상 밖 오류(오류 종류 이름)"와 코드·파일 이름만 나간다.
 * 오류 원문은 서버 로그에만 남긴다 — 이 함수를 부르는 쪽이 로그에 원문을 적는다.
 *
 * 이 파일은 아무것도 가져오지 않는다(일꾼·대시보드 시험 묶음 어디서 불러도 서버 모듈을 끌어들이지 않게).
 */

/** 우리 오류가 아닐 때 바깥 이유의 머리 글. */
export const UNEXPECTED_FAILURE_TEXT = "예상 밖 오류";

/** 원인 사슬을 따라가는 최대 깊이. 고리(cause 가 자기 자신을 가리킴)에서 멈추기 위한 상한. */
const MAX_CAUSE_DEPTH = 8;

/** 바깥으로 내보내도 되는 오류 코드 모양: 대문자로 시작하는 대문자·숫자·밑줄(ENOENT, SQLITE_BUSY, ERR_INVALID_ARG_TYPE). */
const SAFE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

/** 바깥으로 내보내도 되는 오류 종류 이름 모양(TypeError, SQLiteError). */
const SAFE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

/** 이름 붙은 오류를 만들 때 넘기는 바깥용 재료. */
export interface PublicFailureDetail {
  /** 바깥용 고정 문장. 경로·다른 오류의 원문을 넣지 않는다. 우리가 정한 값(단계·표 이름·숫자)만 넣는다. */
  publicMessage: string;
  /** 원인 오류. 코드·파일 경로를 여기서(원인 사슬 전체에서) 찾는다. 서버 로그용 원문도 이 오류에 남는다. */
  cause?: unknown;
  /** 문제가 된 파일 경로. 이름(마지막 조각)만 바깥으로 나간다. 주면 원인 오류의 경로보다 앞선다. */
  path?: string;
  /** 이미 정해진 오류 코드(일꾼이 보낸 답 등). 주면 원인 오류의 코드보다 앞선다. 모양이 맞지 않으면 버린다. */
  code?: string;
}

/** 바깥 이유를 짓는 재료. */
export interface PublicFailure {
  readonly publicMessage: string;
  readonly code: string | undefined;
  readonly fileName: string | undefined;
}

/**
 * 우리 코드가 던지는 이름 붙은 오류의 바탕. 서버 로그용 원문(message)과 바깥용 재료(publicMessage·code·fileName)를
 * 따로 지닌다. 원인 오류는 표준 `cause` 칸에 남는다.
 */
export class PublicFailureError extends Error implements PublicFailure {
  readonly publicMessage: string;
  readonly code: string | undefined;
  readonly fileName: string | undefined;

  constructor(message: string, detail: PublicFailureDetail) {
    super(message, detail.cause === undefined ? undefined : { cause: detail.cause });
    const resolved = resolvePublicFailure(detail);
    this.publicMessage = resolved.publicMessage;
    this.code = resolved.code;
    this.fileName = resolved.fileName;
  }
}

/** 경로의 마지막 이름 조각(Windows·POSIX 구분 기호 모두). 조각이 없으면 undefined. 제어 문자는 `?` 로 바꾼다. */
export function fileNameOf(path: string): string | undefined {
  const parts = path.split(/[\\/]+/).filter((p) => p.length > 0);
  const last = parts.at(-1);
  return last === undefined ? undefined : last.replace(/[\u0000-\u001f\u007f]/g, "?");
}

function safeCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_CODE_PATTERN.test(value) ? value : undefined;
}

/** 원인 사슬(오류 → cause → …)에서 처음 나오는 코드와 파일 이름. 우리 오류는 이미 지은 재료를 쓴다. */
export function failureMaterial(err: unknown): { code: string | undefined; fileName: string | undefined } {
  let code: string | undefined;
  let fileName: string | undefined;
  const seen = new Set<unknown>();
  let node: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof node === "object" && node !== null && !seen.has(node); depth++) {
    seen.add(node);
    if (node instanceof PublicFailureError) {
      code ??= node.code;
      fileName ??= node.fileName;
    } else {
      const record = node as { code?: unknown; path?: unknown };
      code ??= safeCode(record.code);
      if (fileName === undefined && typeof record.path === "string") fileName = fileNameOf(record.path);
    }
    if (code !== undefined && fileName !== undefined) break;
    node = (node as { cause?: unknown }).cause;
  }
  return { code, fileName };
}

/** 넘긴 재료를 정리한다: 직접 준 코드·경로가 앞서고, 없으면 원인 사슬에서 찾는다. */
export function resolvePublicFailure(detail: PublicFailureDetail): PublicFailure {
  const found = failureMaterial(detail.cause);
  return {
    publicMessage: detail.publicMessage,
    code: safeCode(detail.code) ?? found.code,
    fileName: (detail.path === undefined ? undefined : fileNameOf(detail.path)) ?? found.fileName,
  };
}

/**
 * 바깥으로 내보낼 실패 이유와 단계. 이유 = 바깥용 문장 + (코드, 파일 이름). 오류 원문은 넣지 않는다.
 *   - 우리 오류(`PublicFailureError`): `publicMessage (코드 X, 파일 Y)`
 *   - 그 밖의 오류: `예상 밖 오류(오류 종류 이름) (코드 X, 파일 Y)` — 코드·파일은 원인 사슬에서 찾는다
 *   - 오류가 아닌 값: `예상 밖 오류`
 * 단계는 오류의 `stage`(BackupError·SnapshotJobError)를 쓰고, 없으면 "unknown".
 */
export function publicBackupReason(err: unknown): { reason: string; stage: string } {
  const stageValue = typeof err === "object" && err !== null ? (err as { stage?: unknown }).stage : undefined;
  const stage = typeof stageValue === "string" && stageValue.length > 0 ? stageValue : "unknown";

  let head: string;
  if (err instanceof PublicFailureError) {
    head = err.publicMessage;
  } else if (err instanceof Error) {
    head = SAFE_NAME_PATTERN.test(err.name) ? `${UNEXPECTED_FAILURE_TEXT}(${err.name})` : UNEXPECTED_FAILURE_TEXT;
  } else {
    head = UNEXPECTED_FAILURE_TEXT;
  }
  const { code, fileName } = failureMaterial(err);
  const parts: string[] = [];
  if (code !== undefined) parts.push(`코드 ${code}`);
  if (fileName !== undefined) parts.push(`파일 ${fileName}`);
  return { reason: parts.length === 0 ? head : `${head} (${parts.join(", ")})`, stage };
}
