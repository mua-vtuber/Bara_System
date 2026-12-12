/**
 * memory-schema-groups-ai-records.ts — AI 가 쓴 기록의 분해 여부 설정 스키마 조각
 * (2026-12-08 단계 B 설계 2.4, 계획서 P1).
 *
 * memory-schema-groups-pipeline.ts 가 이미 800줄을 넘어 새 칸은 이 파일에 두고 그쪽 extractorGroup 은
 * 끼우기만 한다(재시도 칸 memory-schema-groups-backfill-retry.ts 와 같은 방식).
 * 판정 규칙(MCP 저장 또는 #AI기록 태그)은 memory/ai-authored.ts 한 곳이다.
 */

export const AI_RECORDS_REQUIRED = ["decompose"] as const;

export const aiRecordsProperties = {
  aiRecords: {
    type: "object",
    title: "AI 기록 분해",
    description: "AI 가 쓴 기록(MCP 저장·#AI기록 태그)을 정규식 조각·작은 모델 문장으로 나눌지 정한다.",
    properties: {
      decompose: {
        type: "boolean",
        title: "AI 기록도 조각내기",
        description:
          "켜면 AI 가 쓴 기록(MCP 로 저장됐거나 #AI기록 태그가 붙은 글)도 예전처럼 정규식 조각과 작은 모델 문장으로 나눈다. 기본은 꺼짐 — AI 가 이미 다듬어 넣은 기록을 다시 쪼개면 뜻이 깨지기 때문이다. 바꾼 값은 새로 저장하는 글과 다음 백필 주기부터 적용된다.",
        default: false,
      },
    },
    required: AI_RECORDS_REQUIRED,
  },
} as const;
