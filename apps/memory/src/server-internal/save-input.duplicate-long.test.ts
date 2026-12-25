/**
 * save-input.duplicate-long.test.ts — 청크 토큰 한도를 넘는 긴 글의 유사-중복 검사
 * (2026-12-08 단계 B 설계 3.5·3.7, 진행 기록 판정 R10·R31).
 *
 * 긴 글의 경계는 글자 수가 아니라 청크 토큰 한도다(exceedsChunkTokenCap, 기본 설정 tokenCap). 그래서 각
 * 테스트의 첫 단언은 입력이 정말 긴 글인지 확인한다. 비교는 원본 전체 글의 임베딩이다.
 *
 * 실제 bun:sqlite + Bgem3Embedder 통합 검증이다(Mock 객체 금지). 회의록은 전부 새로 지어낸 글이다.
 * 실측 유사도(bge-m3, 2026-12-08): 틀만 같은 두 회의록 0.79, 끝 한 문장만 바꾼 쌍 0.98.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Bgem3Embedder } from "../embedding/bge-m3.ts";
import { openMemoryDatabase } from "../db/migrations.ts";
import { SqliteMemoryStore } from "../db/store.ts";
import {
  DEFAULT_EMBEDDER_MODEL, embeddingInferenceWindowTokensOf, storeDuplicateThresholdForText,
} from "../embedding/factory.ts";
import type { EmbedTokenizer } from "../memory/token-counter.ts";
import { exceedsChunkTokenCap } from "../memory/origin-chunks.ts";
import { MEMORY_DEFAULTS } from "../settings/memory-defaults.ts";
import { saveTextInput } from "./save-input.ts";
import { DuplicateMemoryError } from "./write-guard/duplicate-check.ts";

let embedder: Bgem3Embedder;
beforeAll(async () => {
  embedder = new Bgem3Embedder();
  await embedder.load();
});

let db: Database;
let store: SqliteMemoryStore;
beforeEach(() => {
  db = openMemoryDatabase(":memory:", { embeddingDim: 1024 });
  store = new SqliteMemoryStore(db, embedder);
});
afterEach(() => db.close());

/** 운영 기본 청크 설정 — 긴 글 판정과 저장이 같은 한도를 쓴다. */
const CHUNKING = {
  tokenCap: MEMORY_DEFAULTS.chunking.tokenCap,
  minChunkTokens: MEMORY_DEFAULTS.chunking.minChunkTokens,
};
const PROJECT = "가상연구소";

const HEAD = "가상 연구소 주간 회의록\n\n작성 양식: 참석자, 지난주 진행, 이번 주 논의, 결정 사항, 위험 요소, 기타 의견, 다음 할 일 순서로 적는다. 결정 사항은 번호 없이 문장으로 쓰고, 다음 할 일에는 맡은 사람을 적는다.\n";

/** 같은 틀(머리말·소제목)의 회의록 — 냉각 장치 도입. */
const MINUTES_COOLING = [
  HEAD,
  "1. 참석자\n장비 담당 두 명, 실험 담당 세 명, 시설 관리 한 명이 참석했다. 회계 담당은 다른 일정 때문에 서면으로 의견을 보냈다. 회의는 세 번째 실험실 옆 작은 회의실에서 한 시간 동안 열렸고, 장비 담당 한 명이 기록을 맡았다. 지난 회의록은 모두 읽고 시작했다.",
  "2. 지난주 진행\n세 번째 실험실의 냉각 장치가 오후마다 온도를 지키지 못해 시료 두 묶음을 버렸다. 시설 관리 쪽에서 배관을 점검했지만 새는 곳은 찾지 못했고, 압축기의 소음이 평소보다 크다는 기록만 남았다. 제조사에 문의한 결과 같은 모델은 칠 년이 지나면 효율이 크게 떨어진다는 답을 받았다.",
  "3. 이번 주 논의\n냉각 장치를 고쳐 쓸지 새로 들일지를 두고 이야기했다. 수리는 부품이 석 달 뒤에야 들어온다고 하고, 그동안 실험을 멈출 수는 없다. 새 장치는 값이 비싸지만 전기 요금이 줄어 사 년 안에 차액을 메운다는 계산이 나왔다. 회계 담당은 올해 남은 장비 예산으로 충분하다는 의견을 보냈다. 실험 담당들은 설치 기간 동안 시료를 옆 실험실 냉장고로 옮기자고 했다.",
  "4. 결정 사항\n새 냉각 장치를 들이기로 했다. 설치는 다음 달 첫 주에 하고, 그 주에는 세 번째 실험실을 비운다. 옛 장치는 제조사가 수거한다. 시료 이동 목록은 실험 담당이 만든다.",
  "5. 위험 요소\n설치 주에 외부 의뢰 실험이 하나 잡혀 있어 일정이 겹칠 수 있다. 새 장치의 무게가 바닥 하중 기준에 가까워 시설 관리가 도면을 다시 봐야 한다. 견적서의 배송 기간이 업체마다 달라 설치일이 밀릴 수도 있다. 옆 실험실 냉장고는 칸이 좁아 시료를 모두 옮기지 못할 가능성이 있다.",
  "6. 기타 의견\n실험 담당 한 명은 냉각 장치 온도 기록을 자동으로 남기는 장비를 함께 들이자고 했다. 장비 담당은 그 기능이 새 모델에 이미 들어 있다고 답했다. 회계 담당은 서면 의견에서 유지 보수 계약을 따로 맺을지 검토해 달라고 했다. 시설 관리는 압축기 소음 때문에 옆 사무실에서 불편을 말한 적이 있다고 전했다.",
  "참고 기록\n세 번째 실험실의 지난 한 달 온도 기록을 보면 오후 두 시부터 다섯 시 사이에 기준보다 사 도가 높았다. 아침과 밤에는 기준을 지켰다. 같은 기간 바깥 기온은 평년보다 조금 높았지만 다른 실험실은 문제가 없었다. 압축기가 멈췄다가 다시 도는 간격도 처음 설치했을 때보다 짧아졌다. 버린 시료 두 묶음은 다시 만드는 데 두 주가 걸린다. 제조사 기술자는 다음 주 수요일에 와서 옛 장치를 마지막으로 살펴보기로 했고, 수거 날짜는 그때 정한다. 설치 업체가 정해지면 실험실 열쇠를 시설 관리가 하루 맡는다.",
  "7. 다음 할 일\n장비 담당은 견적서 두 곳을 더 받아 비교표를 만든다. 시설 관리는 설치 날 전기 공사가 필요한지 확인한다. 실험 담당은 옮길 시료의 보관 온도를 정리한다. 다음 회의에서 최종 업체를 고른다.",
].join("\n\n");

/** 같은 틀, 다른 내용의 회의록 — 자료실 정리. */
const MINUTES_LIBRARY = [
  HEAD,
  "1. 참석자\n자료실 담당 한 명, 연구원 네 명, 행정 담당 한 명이 참석했다. 외부 자문 위원은 화상으로 잠깐 들어와 의견을 말하고 나갔다. 회의는 자료실 안쪽 열람 책상에서 한 시간 반 동안 열렸고, 행정 담당이 기록을 맡았다. 지난 회의록의 남은 일부터 확인했다.",
  "2. 지난주 진행\n자료실 서가의 절반을 새 분류 번호로 옮겼다. 옛 학회 논문집은 상자에 담아 지하 창고로 보냈고, 빌려 간 책 가운데 반납 기한이 지난 열두 권의 목록을 뽑았다. 대출 기록을 종이 장부에서 표 계산 파일로 옮기는 일도 시작했지만 손글씨를 읽기 어려운 쪽이 많았다.",
  "3. 이번 주 논의\n남은 서가를 어떻게 옮길지와 대출 규칙을 바꿀지를 이야기했다. 연구원들은 주말에도 자료실을 쓰고 싶다고 했고, 행정 담당은 출입 카드 기록이 남으면 열어 둘 수 있다고 했다. 자문 위원은 오래된 지도와 도면은 습기에 약하니 따로 보관함을 마련하라고 권했다. 반납이 늦은 책은 연락을 두 번 보내고도 돌아오지 않으면 새로 사기로 했다.",
  "4. 결정 사항\n주말 개방을 시범으로 한 달 해 보기로 했다. 남은 서가는 이번 주 금요일까지 옮긴다. 지도와 도면용 보관함 하나를 산다. 대출 기한은 이 주에서 삼 주로 늘린다. 반납함은 자료실 문 바로 옆으로 옮긴다.",
  "5. 위험 요소\n주말 개방 동안 자료실을 지킬 사람이 없어 책이 사라질 수 있다. 지하 창고는 비가 많이 오면 물이 스며든 적이 있어 상자를 선반 위로 올려야 한다. 표 계산 파일로 옮긴 대출 기록이 종이 장부와 어긋나는 쪽이 생길 수 있다. 보관함 값이 생각보다 비싸면 다음 분기로 미뤄야 한다.",
  "6. 기타 의견\n연구원 한 명은 자주 찾는 학회 논문집을 지하로 보내지 말고 한 칸만 남겨 두자고 했다. 자료실 담당은 그 목록을 받아 다시 꺼내 오기로 했다. 행정 담당은 출입 카드 기록을 석 달만 보관한다고 알렸다. 자문 위원은 서가 사이 통로가 좁아 사다리를 하나 더 두라고 했다.",
  "참고 기록\n지난 한 달 동안 자료실을 찾은 사람은 하루 평균 일곱 명이었고, 금요일 오후가 가장 붐볐다. 가장 많이 빌려 간 책은 측정 장비 안내서와 통계 입문서였다. 반납이 늦은 열두 권 가운데 다섯 권은 이미 퇴직한 사람이 빌린 것이라 연락처를 다시 찾아야 한다. 지하 창고로 보낸 상자는 모두 스물세 개이고 상자마다 번호를 붙였다. 종이 장부는 표 계산 파일로 다 옮긴 뒤에도 일 년 동안 보관한다. 새 분류 번호 표는 자문 위원이 보내 준 예시를 바탕으로 자료실 담당이 다시 다듬었다.",
  "7. 다음 할 일\n자료실 담당은 새 분류 번호 안내문을 서가마다 붙인다. 행정 담당은 출입 카드 기록을 자료실 문에도 연결한다. 연구원들은 각자 빌린 책을 확인해 돌려준다. 다음 회의에서 시범 개방 결과를 본다.",
].join("\n\n");

/** 끝 한 문장만 바꾼 사본. */
const MINUTES_COOLING_LAST_CHANGED = MINUTES_COOLING.replace(
  "다음 회의에서 최종 업체를 고른다.",
  "최종 업체는 다음 주 화요일까지 메일로 정한다.",
);

/** 냉각 장치 회의록에 이어 붙여 원문을 추론 구간보다 길게 만드는 뒷글. */
const MINUTES_COOLING_FOLLOW_UP = [
  "설치 뒤 확인 기록\n새 냉각 장치는 예정보다 이틀 늦게 들어왔다. 바닥 하중은 받침판을 깔아 해결했고, 전기 공사는 하루 만에 끝났다. 첫날 밤에는 문이 덜 닫혀 경보가 한 번 울렸지만 온도는 기준 안에 있었다. 실험 담당은 옮겨 둔 시료를 사흘에 걸쳐 되돌려 놓았고 상한 것은 없었다.",
  "운영 규칙\n장치 문은 한 번에 일 분 넘게 열어 두지 않는다. 온도 기록은 매주 월요일에 내려받아 보관한다. 필터는 석 달마다 닦고, 닦은 사람이 날짜와 이름을 적는다. 경보가 울리면 시설 관리에 먼저 알리고, 삼십 분 안에 돌아오지 않으면 시료를 옆 실험실 냉장고로 옮긴다.",
  "비용 정리\n장치 값과 설치비를 더한 금액은 예산보다 조금 적었다. 남은 돈은 예비 필터와 온도 감지기를 사는 데 쓴다. 전기 요금은 한 달 뒤 옛 장치를 쓰던 때와 견주어 보기로 했다. 유지 보수 계약은 일 년 단위로 맺었고 다음 점검은 봄에 한다.",
].join("\n\n");

function save(content: string, force = false) {
  return saveTextInput(store, { aiRecordsDecompose: false, content, source: "dashboard:manual", projectId: PROJECT, chunking: CHUNKING, force });
}

async function rejection(promise: Promise<unknown>): Promise<DuplicateMemoryError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof DuplicateMemoryError) return e;
    throw e;
  }
  throw new Error("DuplicateMemoryError 를 기대했는데 저장됐다");
}

describe("긴 글 유사-중복 (설계 3.5, 판정 R10·R31)", () => {
  test("청크 한도를 넘는 글도 유사 중복 검사 — 끝 한 문장만 바꾼 글은 거절된다", async () => {
    expect(exceedsChunkTokenCap(MINUTES_COOLING, CHUNKING)).toBe(true);
    expect(exceedsChunkTokenCap(MINUTES_COOLING_LAST_CHANGED, CHUNKING)).toBe(true);
    const first = await save(MINUTES_COOLING);
    expect(first.chunkNodeIds.length).toBeGreaterThan(0);
    const nodesBefore = (db.query("SELECT COUNT(*) AS c FROM knowledge_nodes").get() as { c: number }).c;

    const error = await rejection(save(MINUTES_COOLING_LAST_CHANGED));
    // 원본(전체 글)과 비교한다 — 청크가 아니다.
    expect(error.existingId).toBe(first.originNodeId!);
    expect(error.similarity).toBeGreaterThanOrEqual(storeDuplicateThresholdForText(DEFAULT_EMBEDDER_MODEL, MINUTES_COOLING_LAST_CHANGED));
    expect((db.query("SELECT COUNT(*) AS c FROM knowledge_nodes").get() as { c: number }).c).toBe(nodesBefore);
  });

  test("긴 글 force 는 저장한다", async () => {
    expect(exceedsChunkTokenCap(MINUTES_COOLING_LAST_CHANGED, CHUNKING)).toBe(true);
    const first = await save(MINUTES_COOLING);
    const forced = await save(MINUTES_COOLING_LAST_CHANGED, true);
    expect(forced.originNodeId).not.toBeNull();
    expect(forced.originNodeId).not.toBe(first.originNodeId);
    expect(forced.chunkNodeIds.length).toBeGreaterThan(0);
  });

  test("틀이 같고 내용이 다른 긴 글은 거절되지 않는다", async () => {
    expect(exceedsChunkTokenCap(MINUTES_COOLING, CHUNKING)).toBe(true);
    expect(exceedsChunkTokenCap(MINUTES_LIBRARY, CHUNKING)).toBe(true);
    const first = await save(MINUTES_COOLING);
    const second = await save(MINUTES_LIBRARY);
    expect(second.originNodeId).not.toBeNull();
    expect(second.originNodeId).not.toBe(first.originNodeId);
    expect(second.cacheHit).toBe(false);
  });

  test("구간으로 나눠 추론하는 글: 앞 절반만 같은 글은 저장되고, 끝 한 문장만 바꾼 글은 거절된다", async () => {
    const tokenizer = (embedder as unknown as { pipe: { tokenizer: EmbedTokenizer } }).pipe.tokenizer;
    const window = embeddingInferenceWindowTokensOf(DEFAULT_EMBEDDER_MODEL);
    const original = `${MINUTES_COOLING}\n\n${MINUTES_COOLING_FOLLOW_UP}`;
    const halfSame = `${MINUTES_COOLING}\n\n${MINUTES_LIBRARY}`;
    for (const text of [original, halfSame]) {
      expect(tokenizer.encode(text, { add_special_tokens: false }).length).toBeGreaterThan(window);
    }
    const first = await save(original);
    const other = await save(halfSame);
    expect(other.cacheHit).toBe(false);
    expect(other.originNodeId).not.toBe(first.originNodeId);

    const error = await rejection(save(original.replace("다음 점검은 봄에 한다.", "다음 점검은 여름으로 미룬다.")));
    expect(error.existingId).toBe(first.originNodeId!);
  });

  test("같은 긴 글을 다시 저장하면 흡수된다(청크를 다시 만들지 않는다)", async () => {
    expect(exceedsChunkTokenCap(MINUTES_COOLING, CHUNKING)).toBe(true);
    const first = await save(MINUTES_COOLING);
    const nodesBefore = (db.query("SELECT COUNT(*) AS c FROM knowledge_nodes").get() as { c: number }).c;
    const again = await save(MINUTES_COOLING);
    expect(again.cacheHit).toBe(true);
    expect(again.originNodeId).toBe(first.originNodeId);
    expect((db.query("SELECT COUNT(*) AS c FROM knowledge_nodes").get() as { c: number }).c).toBe(nodesBefore);
  });
});
