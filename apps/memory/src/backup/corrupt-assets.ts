/**
 * corrupt-assets.ts — 상해서 백업 회차 사본에서 뺀 첨부(판정 R113 Jx5-2).
 *
 * 첨부 파일 이름은 `{내용 sha256}.{확장자}` 다. 회차가 첨부를 미러로 새로 복사할 때 복사본의 sha256 이 이름과 다르면
 * (원본 첨부가 상했다) 그 첨부는 사본에 넣지 않고, 회차의 DB 스냅샷은 그대로 남긴다 — 상한 첨부 하나 때문에 DB 백업까지
 * 통째로 잃지 않게 하기 위해서다. 빠진 첨부의 파일 이름은 manifest 의 `corruptAssets` 에 싣고, 회차는 백업 실패 이벤트
 * (단계 assets)·건강 기록·`/backup/status`·doctor·복원 결과로 이 사실을 알린다(조용한 성공 금지).
 *
 * 바깥으로 나가는 글은 이 파일의 `corruptAssetsReason` 하나가 짓는다. 싣는 재료는 첨부 파일 이름(경로 아님)과 개수뿐이다.
 */
import type { BackupManifest } from "./backup-manifest.ts";

/** 빠진 첨부를 알리는 실패 이벤트·건강 기록의 단계 이름(backup-runner.ts BackupStage 의 "assets"). */
export const CORRUPT_ASSETS_STAGE = "assets";

/** 바깥용 문장에 이름을 다 적는 최대 개수. 넘는 것은 "외 N개" 로 센다(전체 목록은 manifest 에 있다). */
export const CORRUPT_ASSET_NAMES_SHOWN = 10;

/** manifest 의 빠진 첨부 이름 목록. 칸이 없는 옛 회차는 빈 목록이다(그때는 상한 첨부를 빼는 규칙이 없었다). */
export function corruptAssetsOf(manifest: BackupManifest): string[] {
  return manifest.corruptAssets ?? [];
}

/** 빠진 첨부 목록 칸이 올바른 모양(문자열 배열)인가. 칸이 없으면 올바르다. */
export function isCorruptAssetList(value: unknown): value is string[] | undefined {
  return value === undefined || (Array.isArray(value) && value.every((name) => typeof name === "string"));
}

/** 바깥용 문장 — 개수, DB 백업은 남았다는 사실, 파일 이름(최대 CORRUPT_ASSET_NAMES_SHOWN 개). 빈 목록이면 오류. */
export function corruptAssetsReason(names: readonly string[]): string {
  if (names.length === 0) throw new Error("corruptAssetsReason: 빠진 첨부가 없는데 문장을 지으려 했다");
  const shown = names.slice(0, CORRUPT_ASSET_NAMES_SHOWN).join(", ");
  const rest = names.length > CORRUPT_ASSET_NAMES_SHOWN ? ` 외 ${names.length - CORRUPT_ASSET_NAMES_SHOWN}개` : "";
  return `첨부 ${names.length}개가 상해 사본에서 빠졌다 — DB 백업은 남았다 (${shown}${rest})`;
}
