/**
 * memory/same-project.ts — 두 기억이 "같은 프로젝트"인가(2026-12-08 단계 F 설계 4.4, 판정 R60).
 *
 * 저장 쪽 묶음 규칙(projectGroupForWriteSync)을 그대로 쓴다: 프로젝트 번호(prj_…)와 그 프로젝트의 이름·별칭과 같은
 * 옛 글자값은 같은 프로젝트다. 쓰는 곳 셋이 이 함수 하나를 부른다 — 대체 검사(validateReplacement), 정리 제안 승인
 * 전 검사(server-internal/cleanup-apply), 중복 합치기 짝 찾기(단계 F 작업 F1b).
 */
import type { SqliteMemoryStore } from "../db/store.ts";
import { projectGroupForWriteSync } from "./project-scope-resolver.ts";

/**
 * 둘 다 null(프로젝트 없음)이면 참, 한쪽만 null 이면 거짓. 그 밖에는 a 의 묶음에 b 가 있고 b 의 묶음에 a 가 있을 때
 * 참(양쪽에서 확인해 한쪽 묶음만 넓은 경우를 막는다). 동기 DB 읽기뿐이라 동기 트랜잭션 안에서도 부를 수 있다.
 */
export function isSameProjectSync(store: SqliteMemoryStore, a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  if (a === b) return true;
  const groupA = projectGroupForWriteSync(store, { kind: "value", value: a });
  if (!groupA.projectIds.includes(b)) return false;
  return projectGroupForWriteSync(store, { kind: "value", value: b }).projectIds.includes(a);
}
