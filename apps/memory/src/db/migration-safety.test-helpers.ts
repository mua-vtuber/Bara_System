/**
 * migration-safety.test-helpers.ts — 마이그레이션 안전 테스트 공용 정리 헬퍼.
 *
 * 런타임 코드가 아니다(production 경로 어디도 import 하지 않는다 — `.test-helpers.ts`
 * 규약). 여러 테스트 파일이 임시 파일 DB 를
 * 만들고 지우므로 정리 로직을 한곳에 둔다.
 */
export { removeTempDir } from "../test-utils/remove-temp-dir.ts";
