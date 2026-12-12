/**
 * eval/ops-like/fixture-loader.ts — 운영형 합성 자료(YAML)를 읽어 OpsFixture 로 바꾼다.
 *
 * 모양 검사만 한다(칸이 있는지, 값의 형이 맞는지, 허용값 안인지). 개수·길이·정답 key 존재 같은
 * 내용 규칙은 fixture-integrity.ts 가 따로 본다. 모양이 틀리면 어느 파일의 어느 항목·칸인지
 * 이름 붙인 OpsFixtureShapeError 로 멈춘다 — 빠진 칸을 기본값으로 채우지 않는다.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import {
  ANSWERED_CATEGORIES,
  MEMO_SAVE_ENTRY,
  MEMO_TRAITS,
  OPS_LIKE_FILES,
  RECORD_GROUP_KINDS,
  SAVE_TOOLS,
  UNANSWERED_CATEGORIES,
} from "./constants.ts";
import type {
  AiRecordDoc,
  AnsweredQuestion,
  DetailRef,
  GroupRef,
  MemoDoc,
  OpsFixture,
  ProjectInfo,
  UnansweredQuestion,
} from "./fixture-types.ts";

export class OpsFixtureShapeError extends Error {
  constructor(file: string, where: string, problem: string) {
    super(`운영형 평가 자료 모양 오류 — 파일 ${file}, ${where}: ${problem}`);
    this.name = "OpsFixtureShapeError";
  }
}

type Rec = Record<string, unknown>;

function asRecord(value: unknown, file: string, where: string): Rec {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new OpsFixtureShapeError(file, where, "객체여야 함");
  }
  return value as Rec;
}

function str(rec: Rec, field: string, file: string, where: string): string {
  const v = rec[field];
  if (typeof v !== "string" || v.trim().length === 0) {
    throw new OpsFixtureShapeError(file, where, `'${field}' 칸이 비어 있지 않은 글자여야 함`);
  }
  return v;
}

function optStr(rec: Rec, field: string, file: string, where: string): string | null {
  if (rec[field] === undefined || rec[field] === null) return null;
  return str(rec, field, file, where);
}

function nonNegInt(rec: Rec, field: string, file: string, where: string): number {
  const v = rec[field];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new OpsFixtureShapeError(file, where, `'${field}' 칸이 0 이상의 정수여야 함`);
  }
  return v;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], file: string, where: string, field: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new OpsFixtureShapeError(file, where, `'${field}' 값 ${JSON.stringify(value)} 는 허용값(${allowed.join(", ")}) 밖`);
  }
  return value as T;
}

function list(rec: Rec, field: string, file: string, where: string): unknown[] {
  const v = rec[field];
  if (!Array.isArray(v)) throw new OpsFixtureShapeError(file, where, `'${field}' 칸이 목록이어야 함`);
  return v;
}

function readYaml(dir: string, file: string): Rec {
  const text = readFileSync(join(dir, file), "utf8");
  return asRecord(parse(text), file, "문서 최상위");
}

function parseGroup(raw: unknown, file: string, where: string): GroupRef {
  if (typeof raw !== "string" || !raw.includes(":")) {
    throw new OpsFixtureShapeError(file, where, `묶음 표시 ${JSON.stringify(raw)} 는 '<종류>:<id>' 모양이어야 함`);
  }
  const at = raw.indexOf(":");
  const kind = oneOf(raw.slice(0, at), RECORD_GROUP_KINDS, file, where, "groups");
  const id = raw.slice(at + 1).trim();
  if (id.length === 0) throw new OpsFixtureShapeError(file, where, `묶음 표시 ${raw} 의 id 가 비어 있음`);
  return { kind, id };
}

function loadRecordFile(dir: string, file: string): { project: ProjectInfo; records: AiRecordDoc[] } {
  const top = readYaml(dir, file);
  const project: ProjectInfo = {
    name: str(top, "project", file, "머리"),
    category: str(top, "category", file, "머리"),
    file,
  };
  const records = list(top, "records", file, "머리").map((raw, i): AiRecordDoc => {
    const where = `records[${i}]`;
    const rec = asRecord(raw, file, where);
    const key = str(rec, "key", file, where);
    const at = `${where} (${key})`;
    return {
      docKind: "ai_record",
      key,
      tool: oneOf(rec.tool, SAVE_TOOLS, file, at, "tool"),
      project: project.name,
      groups: rec.groups === undefined ? [] : list(rec, "groups", file, at).map((g) => parseGroup(g, file, at)),
      daysAgo: nonNegInt(rec, "daysAgo", file, at),
      content: str(rec, "content", file, at),
      sourceFile: file,
    };
  });
  return { project, records };
}

function loadMemos(dir: string): MemoDoc[] {
  const file = OPS_LIKE_FILES.memos;
  const top = readYaml(dir, file);
  return list(top, "memos", file, "머리").map((raw, i): MemoDoc => {
    const where = `memos[${i}]`;
    const rec = asRecord(raw, file, where);
    const key = str(rec, "key", file, where);
    const at = `${where} (${key})`;
    return {
      docKind: "memo",
      key,
      tool: MEMO_SAVE_ENTRY,
      project: null,
      traits: rec.traits === undefined ? [] : list(rec, "traits", file, at).map((t) => oneOf(t, MEMO_TRAITS, file, at, "traits")),
      daysAgo: nonNegInt(rec, "daysAgo", file, at),
      content: str(rec, "content", file, at),
      sourceFile: file,
    };
  });
}

/** detail·tail 칸({ key, phrase }) — 둘은 같은 모양이다. */
function parsePhraseRef(raw: unknown, file: string, where: string, field: "detail" | "tail"): DetailRef | null {
  if (raw === undefined || raw === null) return null;
  const rec = asRecord(raw, file, `${where}.${field}`);
  return { key: str(rec, "key", file, `${where}.${field}`), phrase: str(rec, "phrase", file, `${where}.${field}`) };
}

function parseAnswers(rec: Rec, file: string, where: string): string[][] {
  return list(rec, "answers", file, where).map((group, gi) => {
    if (!Array.isArray(group) || group.length === 0) {
      throw new OpsFixtureShapeError(file, `${where}.answers[${gi}]`, "정답 묶음은 key 가 하나 이상인 목록이어야 함");
    }
    return group.map((key) => {
      if (typeof key !== "string" || key.length === 0) {
        throw new OpsFixtureShapeError(file, `${where}.answers[${gi}]`, `정답 key ${JSON.stringify(key)} 가 글자가 아님`);
      }
      return key;
    });
  });
}

function loadAnswered(dir: string, file: string): AnsweredQuestion[] {
  const top = readYaml(dir, file);
  return list(top, "questions", file, "머리").map((raw, i): AnsweredQuestion => {
    const where = `questions[${i}]`;
    const rec = asRecord(raw, file, where);
    const id = str(rec, "id", file, where);
    const at = `${where} (${id})`;
    if (typeof rec.paraphrased !== "boolean") {
      throw new OpsFixtureShapeError(file, at, "'paraphrased' 칸이 true/false 여야 함");
    }
    return {
      id,
      query: str(rec, "query", file, at),
      categories: list(rec, "categories", file, at).map((c) => oneOf(c, ANSWERED_CATEGORIES, file, at, "categories")),
      scope: optStr(rec, "scope", file, at),
      pair: optStr(rec, "pair", file, at),
      paraphrased: rec.paraphrased,
      detail: parsePhraseRef(rec.detail, file, at, "detail"),
      tail: parsePhraseRef(rec.tail, file, at, "tail"),
      answerPhrase: optStr(rec, "answerPhrase", file, at),
      answers: parseAnswers(rec, file, at),
      why: str(rec, "why", file, at),
    };
  });
}

function loadUnanswered(dir: string, file: string): UnansweredQuestion[] {
  const top = readYaml(dir, file);
  return list(top, "questions", file, "머리").map((raw, i): UnansweredQuestion => {
    const where = `questions[${i}]`;
    const rec = asRecord(raw, file, where);
    const id = str(rec, "id", file, where);
    const at = `${where} (${id})`;
    if (rec.answers !== undefined && !(Array.isArray(rec.answers) && rec.answers.length === 0)) {
      throw new OpsFixtureShapeError(file, at, "답 없는 문항의 'answers' 는 비어 있어야 함");
    }
    return {
      id,
      query: str(rec, "query", file, at),
      category: oneOf(rec.category, UNANSWERED_CATEGORIES, file, at, "category"),
      scope: optStr(rec, "scope", file, at),
      why: str(rec, "why", file, at),
    };
  });
}

/** 자료 폴더 하나를 읽는다. 프로젝트 기록 파일이 하나도 없으면 오류. */
export function loadOpsFixture(dir: string): OpsFixture {
  const recordFiles = readdirSync(dir)
    .filter((name) => name.startsWith(OPS_LIKE_FILES.recordsPrefix) && name.endsWith(OPS_LIKE_FILES.recordsSuffix))
    .sort();
  if (recordFiles.length === 0) {
    throw new OpsFixtureShapeError(dir, "폴더", `'${OPS_LIKE_FILES.recordsPrefix}*${OPS_LIKE_FILES.recordsSuffix}' 파일이 없음`);
  }
  const projects: ProjectInfo[] = [];
  const records: AiRecordDoc[] = [];
  for (const file of recordFiles) {
    const loaded = loadRecordFile(dir, file);
    projects.push(loaded.project);
    records.push(...loaded.records);
  }
  return {
    dir,
    projects,
    records,
    memos: loadMemos(dir),
    answered: loadAnswered(dir, OPS_LIKE_FILES.answered),
    unanswered: loadUnanswered(dir, OPS_LIKE_FILES.unanswered),
    // 확인 문항 파일은 자료 폴더에 따라 없을 수 있다(소규모 종단 자료). 없으면 확인 문항 0개로 읽고,
    // 전체 자료에서는 자료 검사의 개수 규칙(OPS_LIKE_MINIMUMS.holdout)이 빠진 파일을 위반으로 알린다.
    holdoutAnswered: existsSync(join(dir, OPS_LIKE_FILES.holdoutAnswered)) ? loadAnswered(dir, OPS_LIKE_FILES.holdoutAnswered) : [],
    holdoutUnanswered: existsSync(join(dir, OPS_LIKE_FILES.holdoutUnanswered)) ? loadUnanswered(dir, OPS_LIKE_FILES.holdoutUnanswered) : [],
  };
}
