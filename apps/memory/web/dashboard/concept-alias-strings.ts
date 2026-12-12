/**
 * concept-alias-strings.ts — 설정 화면 "비슷한 개념 후보" 패널(concept-alias-panel.ts)의 문구.
 * i18n 을 붙일 때 이 한 곳만 바꾸면 되도록 모은다.
 */
export const CONCEPT_ALIAS_STRINGS = {
  title: "비슷한 개념 후보 — 합칠까요?",
  intro:
    "메모리가 의미가 거의 같은 두 개념을 찾았습니다. 한 개념으로 합칠지 직접 결정하세요(자동으로 합치지 않습니다).",
  similarity: "유사도",
  mergeArrow: "←",
  mergeBtn: "합치기",
  rejectBtn: "거절",
  empty: "합칠지 결정할 후보가 없습니다.",
  loadFailed: "후보 목록을 불러오지 못했습니다",
  mergedToast: "두 개념을 합쳤습니다.",
  rejectedToast: "후보를 거절했습니다.",
  resolveFailed: "처리에 실패했습니다",
  mergedTitle: "합친 기록",
  mergedIntro: "합친 두 개념을 합치기 전으로 되돌릴 수 있습니다. 합친 뒤 개념이나 연결이 바뀌었으면 되돌리지 않습니다.",
  mergedEmpty: "되돌릴 합친 기록이 없습니다.",
  mergedLoadFailed: "합친 기록을 불러오지 못했습니다",
  mergedAt: (at: string) => `합친 때 ${at}`,
  undoBtn: "되돌리기",
  undoing: "되돌리는 중...",
  undoneToast: (source: string, target: string) => `'${target}'에 합쳤던 '${source}'을(를) 되돌렸습니다.`,
  undoFailed: "되돌리지 못했습니다",
  notUndoable: "되돌릴 수 없음(이 기능 전에 합침)",
};
