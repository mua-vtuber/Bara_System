import type { OffsiteErrorCode } from "../shared/contracts.ts";
import { OFFSITE_INTERVAL_DAYS, OFFSITE_KEEP_COUNT } from "../shared/offsite-policy.ts";
import { causeOrEmpty } from "./messages-service-core.ts";

/** Texts of the remote server's copies this PC keeps (`src/service/offsite/`), shown in the settings screen's backup
 * section (`settings-helpers.ts` `offsiteStatusLines`). `messages.ts` re-exports this section as `messages.offsite`.
 * A failure's `detail` holds names and causes only (a server code, a file or round name, a cause sentence), so each
 * text writes it after a label. */
export const offsiteMessages = {
  offsite: {
    heading: "원격 서버 백업 사본",
    notApplicable: `원격 서버에 연결하면 그 서버의 최신 백업을 ${OFFSITE_INTERVAL_DAYS}일마다 이 PC의 문서 폴더에 받아 두고, 서로 다른 회차 ${OFFSITE_KEEP_COUNT}개를 남겨요.`,
    none: "아직 이 PC에 받은 서버 백업 사본이 없어요.",
    /** `at` is the local date and time the copy arrived, `round` the server's round name. */
    lastReceived: (at: string, round: string) => `서버 백업 사본을 마지막으로 받은 때: ${at}, 서버 회차 ${round}`,
    nextDue: (at: string) => `다음 사본을 받을 때: ${at} 이후 첫 확인`,
    running: "서버 백업 사본을 받는 중이에요…",
    noNewRound: "받을 때가 됐지만 서버에 이 PC가 갖지 않은 새 백업 회차가 없어 받지 않았어요. 서버에 새 회차가 생기면 받아요.",
    serverLatest: (at: string) => `서버의 마지막 검증 백업: ${at}`,
    /** `stage` is the server's name of the step it stopped at (null when it gave none), shown before the cause. */
    serverFailure: (count: number, at: string, reason: string, stage: string | null) =>
      `서버 백업이 ${count}번 연달아 실패했어요. 마지막 실패: ${at}${stage ? `, 멈춘 단계: ${stage}` : ""}, 원인: ${causeOrEmpty(reason)}`,
    serverHealthUnreadable: (reason: string) => `서버가 자기 백업 기록을 읽지 못했어요. 원인: ${causeOrEmpty(reason)}`,
    /** `at` is the local date and time of the failure, `text` the code's own text below. */
    lastFailure: (at: string, text: string) => `마지막 실패 ${at}: ${text}`,
    errors: {
      OFFSITE_NO_OWNER_TOKEN: () => "이 PC에 원격 서버의 관리자 연결 정보가 없어 서버 백업 사본을 받지 못했어요. 연결과 설정에서 원격 서버를 다시 연결해 주세요.",
      OFFSITE_SERVER_TOO_OLD: () => "원격 서버가 백업 사본 내려주기를 모르는 옛 버전이에요. 펫 새 버전을 설치하면 서버도 같은 버전으로 올라가요.",
      OFFSITE_NO_VERIFIED_ROUND: (detail: string) => detail === "enabled=false"
        ? "원격 서버에 검증을 마친 백업이 없어요. 서버의 백업이 꺼져 있어요. 서버 대시보드에서 백업을 켜 주세요."
        : "원격 서버에 검증을 마친 백업이 아직 없어요. 서버가 첫 백업을 마치면 다음 확인 때 받아요.",
      OFFSITE_BACKUP_FOLDER_UNAVAILABLE: () => "Windows에서 문서 폴더 위치를 확인하지 못해 서버 백업 사본을 받지 않았어요. 바라를 다시 실행해 주세요.",
      OFFSITE_DISK_LOW: (detail: string) =>
        `저장 공간이 부족해 서버 백업 사본을 받지 않았어요. 더 필요한 공간 / 여유 공간: ${detail}. 공간을 비우면 다음 확인 때 받아요.`,
      OFFSITE_HASH_MISMATCH: (detail: string) =>
        `받은 내용이 서버 목록과 달라 이번 사본은 버렸어요. 전에 받은 사본은 그대로예요. 다른 파일: ${detail}`,
      OFFSITE_DB_CHECK_FAILED: (detail: string) =>
        `받은 데이터베이스의 검사가 실패해 이번 사본은 버렸어요. 전에 받은 사본은 그대로예요. 검사 결과: ${causeOrEmpty(detail)}`,
      OFFSITE_CONTENT_RETRY_EXHAUSTED: (detail: string) =>
        `같은 서버 회차를 정해진 횟수만큼 다시 받아도 내용 확인을 통과하지 못해, 서버에 새 회차가 생길 때까지 받지 않아요. 회차와 원인: ${detail}`,
      OFFSITE_NETWORK: (detail: string) => `원격 서버에 닿지 못해 서버 백업 사본을 확인하지 못했어요. 다음 확인 때 다시 해요. 원인: ${causeOrEmpty(detail)}`,
      OFFSITE_SERVER_ERROR: (detail: string) =>
        `원격 서버가 백업 사본 요청에 오류로 답했어요. 이미 받은 사본은 그대로 쓸 수 있고, 다음 확인 때 다시 해요. 서버 답: ${detail}`,
      OFFSITE_WRITE_FAILED: (detail: string) => `서버 백업 사본을 이 PC에 쓰지 못했어요. 전에 받은 사본은 그대로예요. 원인: ${causeOrEmpty(detail)}`,
      OFFSITE_STATE_UNREADABLE: (detail: string) =>
        `서버 백업 사본의 기록을 읽지 못해 받기를 멈췄어요. 펫 데이터 폴더나 문서 폴더의 해당 파일을 확인해 주세요. 문제가 된 곳: ${detail}`,
      OFFSITE_SETTINGS_UNREADABLE: (detail: string) =>
        `펫의 설정이나 연결 정보 금고를 읽지 못해 서버 백업 사본을 확인하지 못했어요. 다음 확인 때 다시 해요. 원인: ${causeOrEmpty(detail)}`,
    } satisfies Record<OffsiteErrorCode, (detail: string) => string>,
  },
};
