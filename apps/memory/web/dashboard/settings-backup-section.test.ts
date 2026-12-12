/**
 * settings-backup-section 단위 테스트 (P4 T6).
 *
 * 검증 정신 — Mock 클래스 0:
 *   renderBackupSection 은 주입형(deps)이다. fetchStatus / downloadBlob 두 함수를
 *   데이터 fixture 로 주입해 DOM 조립·상태 반영·다운로드 트리거만 검증한다. 인터페이스
 *   구현체(Mock 클래스)는 만들지 않는다 — 함수 교체는 데이터 주입이다. 실제 apiFetch
 *   호출은 default deps 가 감싸고 통합 검증 + 사용자 수동 sanity 가 맡는다.
 *
 * 검증 갈래:
 *   1) 이력 없음 상태 정직 표기 + 다운로드 버튼 존재 + 비밀값·자산 제외 안내.
 *   2) 상태 fetch 실패 = 에러 문구 노출 (silent 빈칸 금지).
 *   3) appVersion·schemaVersion 한 줄 노출 (spec D4-b).
 *   4) 마지막 백업 성공 결과 반영.
 *   5) 다운로드 버튼 클릭 → downloadBlob 호출 + <a download> 트리거.
 */

import "../../test-setup-dom";
import { describe, test, expect } from "bun:test";
import { renderBackupSection } from "./settings-backup-section.ts";
import { BACKUP_LABELS } from "./settings-backup-labels.ts";
import type { BackupStatusResponse } from "./settings-backup-section.ts";

/** 건강 칸의 기본값(정상) — 각 시험이 필요한 칸만 덮어쓴다. */
const STATUS_BASE: Pick<BackupStatusResponse, "enabled" | "health" | "healthWriteError" | "latestVerified" | "corruptAssets"> = {
  enabled: true,
  health: { consecutiveFailures: 0, lastFailure: null },
  healthWriteError: null,
  latestVerified: null,
  corruptAssets: null,
};

/** 다음 microtask + timer tick 까지 기다려 상태 fetch 반영을 보장한다. */
function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

describe("renderBackupSection — 상태 표시 + 다운로드", () => {
  test("복원 안내는 ZIP과 서버 회차를 구분하고 안전한 새 위치 명령을 선택해 복사할 수 있다", async () => {
    const el = renderBackupSection({
      fetchStatus: async () => ({ ...STATUS_BASE, lastResult: null, nextRunAt: null, appVersion: "0.1.0", schemaVersion: 39, rounds: [] }),
      downloadBlob: async () => new Blob([]),
    });
    const command = el.querySelector<HTMLTextAreaElement>("textarea[data-backup-restore-command]");
    expect(command).not.toBeNull();
    expect(command!.readOnly).toBe(true);
    expect(command!.value).toContain("restore-backup.ts");
    expect(command!.value).toContain('"bara-backup.zip" --data-dir "data-restored" --yes');
    expect(el.textContent).toContain("서버 회차");
    expect(el.textContent).toContain("문서 원본");
    expect(el.textContent).toContain("API 키");
    expect(el.textContent).toContain("비어 있는");
    const copy = Array.from(el.querySelectorAll("button")).find((button) => button.textContent === BACKUP_LABELS.restoreCopy)!;
    copy.click();
    await flush();
    expect(await navigator.clipboard.readText()).toBe(command!.value);
    expect(el.querySelector('[role="status"]')?.textContent).toBe(BACKUP_LABELS.restoreCopied);
  });
  test("이력 없음 상태 정직 표기 + 다운로드 버튼 존재 + 제외 안내", async () => {
    const el = renderBackupSection({
      fetchStatus: async () => ({
        ...STATUS_BASE,
        lastResult: null,
        nextRunAt: null,
        appVersion: "0.1.0",
        schemaVersion: 39,
        rounds: [],
      }),
      downloadBlob: async () => new Blob(["zip"]),
    });
    document.body.appendChild(el);
    await flush();

    expect(el.textContent).toContain(BACKUP_LABELS.noHistory);
    expect(el.querySelector("button")!.textContent).toBe(
      BACKUP_LABELS.downloadBtn,
    );
    expect(el.textContent).toContain(BACKUP_LABELS.downloadNote);
  });

  test("상태 fetch 실패 = 에러 문구 (silent 빈칸 금지)", async () => {
    const el = renderBackupSection({
      fetchStatus: async () => {
        throw new Error("HTTP 500");
      },
      downloadBlob: async () => new Blob([]),
    });
    document.body.appendChild(el);
    await flush();

    expect(el.textContent).toContain("HTTP 500");
    expect(el.textContent).toContain(BACKUP_LABELS.statusFailPrefix);
  });

  test("appVersion·schemaVersion 한 줄 노출 (spec D4-b)", async () => {
    const el = renderBackupSection({
      fetchStatus: async () => ({
        ...STATUS_BASE,
        lastResult: null,
        nextRunAt: null,
        appVersion: "0.1.0",
        schemaVersion: 39,
        rounds: [],
      }),
      downloadBlob: async () => new Blob(["zip"]),
    });
    document.body.appendChild(el);
    await flush();

    const text = el.textContent ?? "";
    expect(text).toContain(BACKUP_LABELS.appVersionPrefix);
    expect(text).toContain("0.1.0");
    expect(text).toContain("39");
  });

  test("마지막 백업 성공 결과 반영", async () => {
    const el = renderBackupSection({
      fetchStatus: async () => ({
        ...STATUS_BASE,
        lastResult: { ok: true, at: "2026-07-03T10:00:00Z", roundDir: "r-42" },
        nextRunAt: "2026-07-04T03:00:00Z",
        appVersion: "0.1.0",
        schemaVersion: 39,
        rounds: [
          {
            dir: "r-42",
            timestamp: "2026-07-03T10:00:00Z",
            files: 3,
            assets: 5,
            bytes: 1024,
            verified: true,
          },
        ],
      }),
      downloadBlob: async () => new Blob(["zip"]),
    });
    document.body.appendChild(el);
    await flush();

    const text = el.textContent ?? "";
    expect(text).toContain(BACKUP_LABELS.lastResultPrefix);
    // 회차 이력 1건이 반영돼 "이력 없음" 이 아님.
    expect(text).not.toContain(BACKUP_LABELS.noHistory);
  });

  test("건강 기록의 연속 실패·마지막 실패 원인·최신 검증 회차를 보인다(재시작 뒤에도 서버 기록 기준)", async () => {
    const el = renderBackupSection({
      fetchStatus: async () => ({
        ...STATUS_BASE,
        health: { consecutiveFailures: 2, lastFailure: { at: "2026-07-03T10:00:00Z", reason: "디스크 쓰기 실패", stage: "copy" } },
        latestVerified: { round: "round-20260702-030000", at: "2026-07-02T03:00:00Z" },
        lastResult: null,
        nextRunAt: null,
        appVersion: "0.1.0",
        schemaVersion: 39,
        rounds: [
          { dir: "round-20260702-030000", timestamp: "t", files: 1, assets: 0, bytes: 1, verified: true },
          { dir: "round-20260601-030000", timestamp: "t", files: 1, assets: 0, bytes: 1, verified: false },
        ],
      }),
      downloadBlob: async () => new Blob([]),
    });
    document.body.appendChild(el);
    await flush();
    const health = el.querySelector(".backup-section-health")!;
    expect(health.textContent).toContain(`${BACKUP_LABELS.consecutiveFailuresPrefix}: 2${BACKUP_LABELS.failureUnit}`);
    expect(health.textContent).toContain("디스크 쓰기 실패");
    expect(health.textContent).toContain("copy");
    expect(health.textContent).toContain(BACKUP_LABELS.latestVerifiedPrefix);
    expect(health.textContent).not.toContain(BACKUP_LABELS.noVerified);
    expect(health.classList.contains("error")).toBe(true);
    expect(el.textContent).toContain(`${BACKUP_LABELS.verifiedCountPrefix} 1건`);
  });

  test("마지막 백업 줄이 실패면 멈춘 단계와 이유를 함께 보인다(단계가 없으면 이유만)", async () => {
    const render = async (stage: string | undefined) => {
      const el = renderBackupSection({
        fetchStatus: async () => ({
          ...STATUS_BASE,
          lastResult: { ok: false, at: "2026-07-03T10:00:00Z", error: "디스크 쓰기 실패", stage },
          nextRunAt: null, appVersion: "0.1.0", schemaVersion: 39, rounds: [],
        }),
        downloadBlob: async () => new Blob([]),
      });
      document.body.appendChild(el);
      await flush();
      return el.querySelector(".backup-section-status")!.textContent ?? "";
    };
    const withStage = await render("copy");
    expect(withStage).toContain(`${BACKUP_LABELS.failureStagePrefix} copy`);
    expect(withStage).toContain("디스크 쓰기 실패");
    expect(await render(undefined)).not.toContain(BACKUP_LABELS.failureStagePrefix);
  });

  test("최신 검증 회차에서 상해 빠진 첨부가 있으면 건강 줄에 그 경고를 오류색으로 보이고, 마지막 백업 줄에 경고를 붙인다(판정 R113 Jx5-2)", async () => {
    const message = "첨부 1개가 상해 사본에서 빠졌다 — DB 백업은 남았다 (aaaa.png)";
    const el = renderBackupSection({
      fetchStatus: async () => ({
        ...STATUS_BASE,
        latestVerified: { round: "round-20261212-040000", at: "2026-12-11T19:00:00Z" },
        corruptAssets: { round: "round-20261212-040000", count: 1, names: ["aaaa.png"], message },
        lastResult: { ok: true, at: "2026-12-11T19:00:00Z", roundDir: "round-20261212-040000", warning: message },
        nextRunAt: null, appVersion: "0.1.0", schemaVersion: 39,
        rounds: [{ dir: "round-20261212-040000", timestamp: "t", files: 1, assets: 0, bytes: 1, verified: true }],
      }),
      downloadBlob: async () => new Blob([]),
    });
    document.body.appendChild(el);
    await flush();
    const health = el.querySelector(".backup-section-health")!;
    expect(health.textContent).toContain(`${BACKUP_LABELS.corruptAssetsPrefix}: ${message}`);
    expect(health.classList.contains("error")).toBe(true);
    const status = el.querySelector(".backup-section-status")!.textContent ?? "";
    expect(status).toContain(`${BACKUP_LABELS.warningPrefix}: ${message}`);
  });

  test("건강 기록 파일 오류·쓰기 실패·검증 회차 없음이 그대로 드러난다", async () => {
    const el = renderBackupSection({
      fetchStatus: async () => ({
        ...STATUS_BASE,
        health: { error: "backup-health.json 을 읽을 수 없다" },
        healthWriteError: "EACCES 쓰기 거부",
        lastResult: null,
        nextRunAt: null,
        appVersion: "0.1.0",
        schemaVersion: 39,
        rounds: [],
      }),
      downloadBlob: async () => new Blob([]),
    });
    document.body.appendChild(el);
    await flush();
    const health = el.querySelector(".backup-section-health")!;
    expect(health.textContent).toContain(BACKUP_LABELS.noVerified);
    expect(health.textContent).toContain(`${BACKUP_LABELS.healthErrorPrefix}: backup-health.json`);
    expect(health.textContent).toContain(`${BACKUP_LABELS.healthWriteErrorPrefix}: EACCES`);
    expect(health.classList.contains("error")).toBe(true);
  });

  test("백업이 꺼져 있으면 오류색 없이 꺼짐 문구만 보인다", async () => {
    const el = renderBackupSection({
      fetchStatus: async () => ({
        ...STATUS_BASE,
        enabled: false,
        lastResult: null,
        nextRunAt: null,
        appVersion: "0.1.0",
        schemaVersion: 39,
        rounds: [],
      }),
      downloadBlob: async () => new Blob([]),
    });
    document.body.appendChild(el);
    await flush();
    const health = el.querySelector(".backup-section-health")!;
    expect(health.textContent).toBe(BACKUP_LABELS.disabled);
    expect(health.classList.contains("error")).toBe(false);
  });

  test("다운로드 버튼 클릭 → downloadBlob 호출 + <a download> 트리거", async () => {
    let called = 0;
    // happy-dom 은 실제 다운로드를 못 하므로 anchor click 을 가로채 트리거만 확인.
    let anchorClicked = false;
    const origCreate = document.createElement.bind(document);
    (document as unknown as { createElement: typeof document.createElement }).createElement =
      ((tag: string) => {
        const node = origCreate(tag) as HTMLElement;
        if (tag === "a") {
          node.addEventListener("click", (e) => {
            e.preventDefault();
            anchorClicked = true;
          });
        }
        return node;
      }) as typeof document.createElement;

    try {
      const el = renderBackupSection({
        fetchStatus: async () => ({
        ...STATUS_BASE,
          lastResult: null,
          nextRunAt: null,
          appVersion: "0.1.0",
          schemaVersion: 39,
          rounds: [],
        }),
        downloadBlob: async () => {
          called += 1;
          return new Blob(["zip"]);
        },
      });
      document.body.appendChild(el);
      await flush();

      const btn = el.querySelector("button") as HTMLButtonElement;
      btn.click();
      await flush();

      expect(called).toBe(1);
      expect(anchorClicked).toBe(true);
    } finally {
      (document as unknown as { createElement: typeof document.createElement }).createElement =
        origCreate;
    }
  });
});
