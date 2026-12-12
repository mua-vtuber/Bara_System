/**
 * eval/ops-like/report-markdown.ts — 실행 결과 JSON 을 사람이 읽는 표(markdown)로 바꾼다(순수).
 */

import { RECALL_KS, SCORE_QUANTILES } from "./constants.ts";
import type { AnsweredAggregate, UnansweredAggregate } from "./metrics.ts";
import type { OpsLikeEvalResult } from "./run.ts";
import { SEARCH_MODES } from "./query-phase.ts";
import type { ContextProbe } from "./observations.ts";

function num(v: number | null | undefined, digits = 3): string {
  return v === null || v === undefined ? "-" : v.toFixed(digits);
}

function answeredRow(name: string, a: AnsweredAggregate): string {
  return `| ${name} | ${a.questions} | ${RECALL_KS.map((k) => num(a.recallAt[k])).join(" | ")} | ${num(a.mrr)} | ${a.questionsHitViaDerived} |`;
}

function unansweredRow(name: string, u: UnansweredAggregate): string {
  return `| ${name} | ${u.questions} | ${num(u.emptyRatio)} | ${num(u.meanReturned, 2)} |`;
}

function probeLines(probe: ContextProbe): string[] {
  const fmt = (m: ContextProbe["recallContext"][number]): string =>
    `${m.keys.join("+") || `(출처 모름 id ${m.id})`}[${m.memoryType ?? "-"}${m.derivation && m.derivation !== "origin" ? `/${m.derivation}` : ""}, ${m.chars ?? "-"}자${m.facet ? `, ${m.facet}` : ""}]`;
  const total = (list: ContextProbe["recallContext"]): number => list.reduce((s, m) => s + (m.chars ?? 0), 0);
  return [
    `- 범위 ${probe.scope ?? "(없음 — 프로젝트 없는 기억)"}: recall_context ${probe.recallContext.length}건 ${total(probe.recallContext)}자, get_profile ${probe.profile.length}건 ${total(probe.profile)}자`,
    `  - recall_context: ${probe.recallContext.map(fmt).join(", ") || "(없음)"}`,
    `  - get_profile: ${probe.profile.map(fmt).join(", ") || "(없음)"}`,
  ];
}

/** 검색 방식별 답 있는·답 없는 문항 표(기존 문항과 확인 문항이 같은 모양을 쓴다). */
function modeSections(lines: string[], modes: OpsLikeEvalResult["modes"], prefix: string): void {
  for (const mode of SEARCH_MODES) {
    const m = modes[mode];
    lines.push(`## ${prefix}search_memory responseMode=${mode}`, "");
    lines.push(`| 답 있는 문항 | 수 | ${RECALL_KS.map((k) => `recall@${k}`).join(" | ")} | MRR | ${mode === "index" ? "파생 노드로 맞힌 문항(접힌 줄의 matchedVia 포함)" : "파생 노드로 맞힌 문항"} |`);
    lines.push(`|---|---|${RECALL_KS.map(() => "---").join("|")}|---|---|`);
    lines.push(answeredRow("전체", m.answered.overall));
    for (const [cat, agg] of Object.entries(m.answered.byCategory)) lines.push(answeredRow(cat, agg));
    lines.push("");
    lines.push(`- 프로젝트 범위 정밀도(돌려받은 글 중 맞는 프로젝트 비율): ${num(m.projectPrecision.mean)} (잰 문항 ${m.projectPrecision.measured}, 0건이라 못 잰 문항 ${m.projectPrecision.emptyResults})`);
    lines.push(`- 문항당 평균 조회 시간: ${num(m.meanQueryMs, 0)}ms`, "");
    lines.push(`| 답 없는 문항 | 수 | 빈 결과 비율 | ${mode === "index" ? "평균 반환 줄 수(접힌 줄)" : "평균 반환 건수"} |`, "|---|---|---|---|");
    lines.push(unansweredRow("전체", m.unanswered.overall));
    for (const [cat, agg] of Object.entries(m.unanswered.byCategory)) lines.push(unansweredRow(cat, agg));
    lines.push("");
  }
}

export function renderMarkdown(r: OpsLikeEvalResult): string {
  const lines: string[] = [];
  lines.push("# 운영형 합성 평가 결과", "");
  lines.push(`- 실행 시각: ${r.meta.generatedAt}`);
  lines.push(`- 자료: AI 기록 ${r.meta.counts.aiRecords}건, 사람 메모 ${r.meta.counts.memos}건, 답 있는 문항 ${r.meta.counts.answered}개, 답 없는 문항 ${r.meta.counts.unanswered}개`);
  lines.push(`- 설정: ${r.meta.settingsNote}`);
  lines.push(`- 결정성: ${r.meta.determinism.queryIsolation}, 묻는 순서 ${r.meta.determinism.questionOrder}`);
  lines.push(`- 걸린 시간: 서버 준비 ${num(r.meta.timings.bootMs / 1000, 1)}초, 저장 ${num(r.meta.timings.saveMs / 1000, 1)}초, 조회 ${num(r.meta.timings.queryMs / 1000, 1)}초, recall_context·get_profile ${num(r.meta.timings.contextMs / 1000, 1)}초, 답 구절 지표 ${num(r.meta.timings.answerCoverageMs / 1000, 1)}초`);
  if (!r.meta.tempDir.removed) {
    lines.push(`- 경고: 임시 데이터 폴더 ${r.meta.tempDir.path} 를 지우지 못함(${r.meta.tempDir.error}) — 직접 지워야 함`);
  }
  const v = r.meta.variant;
  if (v.embeddingInput !== "stored" || v.settingsOverride !== null) {
    const recomputed = v.recomputed
      ? ` (다시 계산 ${v.recomputed.nodes}건, 글이 달라진 기억 ${v.recomputed.textChanged}건, 옛 입력 기억 ${v.recomputed.legacyNodes}건)`
      : "";
    lines.push(`- 실험(단계 H2·H3): 임베딩 입력 ${v.embeddingInput}${recomputed}, 설정 덮어쓰기 ${v.settingsOverride === null ? "없음" : JSON.stringify(v.settingsOverride)}`);
  }
  lines.push("");
  modeSections(lines, r.modes, "");
  if (r.holdout !== null) {
    lines.push(`# 따로 둔 확인 문항(단계 H2) — 답 있는 ${r.holdout.counts.answered}개, 답 없는 ${r.holdout.counts.unanswered}개`, "");
    lines.push("기준값 고르기에 쓰지 않은 확인용 문항이다. 위 기존 문항 지표에는 섞이지 않았다.", "");
    modeSections(lines, r.holdout.modes, "확인 문항 ");
  }
  lines.push("## 점수 분포", "");
  lines.push(`| 출처 | 정답 여부 | 점수 | n | 칸 없음 | 최소 | ${SCORE_QUANTILES.map((q) => `p${q * 100}`).join(" | ")} | 최대 |`);
  lines.push(`|---|---|---|---|---|---|${SCORE_QUANTILES.map(() => "---").join("|")}|---|`);
  for (const row of r.scoreDistributions) {
    lines.push(`| ${row.source} | ${row.label} | ${row.metric} | ${row.dist.n} | ${row.missing} | ${num(row.dist.min)} | ${SCORE_QUANTILES.map((q) => num(row.dist.quantiles[String(q)])).join(" | ")} | ${num(row.dist.max)} |`);
  }
  lines.push("");
  const s = r.store;
  lines.push("## 저장 쪽 관찰값", "");
  lines.push(`- 노드 전체 ${s.totalNodes}개, 글에서 나온 노드 ${s.attributedNodes}개, 종류별: ${JSON.stringify(s.derivationCounts)}`);
  lines.push(`- 글과 이어지지 않은 노드(source_type 별): ${JSON.stringify(s.unattributedBySourceType)}`);
  lines.push(`- 공유 기억 상태: ${JSON.stringify(s.statusCounts)}`);
  lines.push(`- disputed 노드 ${s.disputed.length}개: ${s.disputed.map((d) => `${d.keys.join("+")}(${d.derivation}${d.groups.length ? `, ${d.groups.join("/")}` : ""})`).join(", ") || "없음"}`);
  lines.push(`- 종류(memoryType) 분포: ${JSON.stringify(s.memoryTypeByRole)}`);
  lines.push(`- preference 노드 ${s.preference.nodes}개 — 지속 선호 글에서 ${s.preference.fromStanding}, 가짜 선호 메모에서 ${s.preference.fromPseudo}, 그 밖 ${s.preference.fromOther} (지속 선호 비율 ${num(s.preference.standingRatio)})`);
  lines.push(`- 중복 거절 ${s.duplicates.rejected.length}건: ${s.duplicates.rejected.map((d) => `${d.key}→${d.existingKeys.join("+") || d.existingId}(${num(d.similarity)})`).join(", ") || "없음"}`);
  lines.push(`- 기존 노드 재사용(글자까지 같은 재저장) ${s.duplicates.reusedExisting.length}건: ${s.duplicates.reusedExisting.map((d) => `${d.key}=${d.sharedWith.join("+")}`).join(", ") || "없음"}`);
  lines.push(`- 거의 같은 글 쌍 ${s.duplicates.nearDupPairs}개 중 둘 다 따로 저장된(거절 안 된) 쌍 ${s.duplicates.nearDupPairsBothSaved.length}개: ${s.duplicates.nearDupPairsBothSaved.join(", ") || "없음"}`);
  lines.push("");
  const cov = r.recallContextAnswerCoverage;
  lines.push("## recall_context 답 구절 포함(recallContextAnswerCoverage)", "");
  lines.push(`- 전체: ${cov.overall.covered}/${cov.overall.questions} = ${num(cov.overall.ratio)}`);
  for (const [cat, agg] of Object.entries(cov.byCategory)) lines.push(`- ${cat}: ${agg.covered}/${agg.questions} = ${num(agg.ratio)}`);
  lines.push("");
  lines.push("## recall_context · get_profile 에 든 기억", "");
  for (const probe of r.contextProbes) lines.push(...probeLines(probe));
  lines.push("");
  return lines.join("\n");
}
