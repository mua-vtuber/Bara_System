/**
 * test-utils/embed-token-samples.ts — 임베딩 토큰 상한 계수(embedTokenUpperBound) 시험용 지어낸 글 생성기.
 *
 * 단계 F 설계 2.5-1·판정 R71: 한글·영어·코드(여러 언어)·JSON·일본어·중국어·섞인 글·이모지 섞인 글·해시와
 * 식별자가 많은 글·한 글자 낱말이 많은 글을 1,000~12,000자로 만든다. 시드가 같으면 같은 글이 나온다.
 * 모든 글은 새로 지어낸 것이다(실제 사람·프로젝트 내용 없음). 계수를 정할 때(2026-12-10 F0 실측) 쓴 표본 종류와 같다.
 */

type Rand = () => number;

function rng(seed: number): Rand {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function pick<T>(r: Rand, items: readonly T[]): T {
  return items[Math.floor(r() * items.length)]!;
}

function fill(len: number, gen: () => string): string {
  let text = "";
  while (text.length < len) text += gen();
  return text.slice(0, len);
}

function fromSet(r: Rand, n: number, set: string): string {
  let s = "";
  for (let i = 0; i < n; i++) s += set[Math.floor(r() * set.length)];
  return s;
}

const HEX = "0123456789abcdef";
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const ALPHA = "abcdefghijklmnopqrstuvwxyz";

const hex = (r: Rand, n: number) => fromSet(r, n, HEX);
const uuid = (r: Rand) => `${hex(r, 8)}-${hex(r, 4)}-${hex(r, 4)}-${hex(r, 4)}-${hex(r, 12)}`;

function ident(r: Rand): string {
  const word = () => fromSet(r, 2 + Math.floor(r() * 6), ALPHA);
  const shape = Math.floor(r() * 3);
  if (shape === 0) return `${word()}_${word()}_${word()}`;
  if (shape === 1) return `${word()}${word()[0]!.toUpperCase()}${word()}${Math.floor(r() * 999)}`;
  return `${word().toUpperCase()}_${word().toUpperCase()}`;
}

const KO = [
  "결제 모듈의 재시도 정책을 다시 보았다.",
  "저녁 정산 시간에 카드사 응답이 늦어지는 일이 잦았다.",
  "오늘은 동네 도서관에서 빌린 소설을 반쯤 읽었다.",
  "회의에서 다음 분기 일정표를 새로 짜기로 했다.",
  "비가 와서 산책 대신 집에서 국수를 끓여 먹었다.",
  "새로 산 키보드는 소리가 조용해서 마음에 든다.",
  "배포 전에 설정 파일의 시간대 값을 한 번 더 확인한다.",
];
const EN = [
  "The retry policy for the payment gateway was revisited after repeated timeouts.",
  "We moved the nightly settlement job to a quieter window.",
  "A small library near the station keeps old maps of the river valley.",
  "Configuration drift between staging and production caused the outage.",
  "She prefers short meetings with a written agenda shared in advance.",
  "Integration tests now run against a real database instead of an in-memory stub.",
];
const JA = ["決済モジュールの再試行ポリシーを見直した。", "夕方の精算時間にカード会社の応答が遅れることが多かった。", "図書館で古い地図を借りて川の流れを調べた。", "次の四半期の予定表を作り直すことにした。"];
const ZH = ["我们重新检查了支付模块的重试策略。", "晚上结算时银行卡公司的响应经常延迟。", "周末在附近的公园散步，天气很好。", "下个季度的计划表需要重新安排。"];
const ZH2 = ["我们", "重新", "检查", "支付", "模块", "策略", "晚上", "结算", "公园", "散步"];
const JA2 = ["決済", "再試行", "見直し", "夕方", "精算", "図書館", "地図", "予定表"];
const CODE_TS = [
  "const retryDelayMs = computeBackoff(attempt, config.baseDelayMs);\n",
  "export async function loadSettings(path: string): Promise<Settings> {\n  const raw = await Bun.file(path).text();\n  return parseSettings(JSON.parse(raw));\n}\n",
  "if (!result.ok) throw new SettlementError(`batch ${batchId} failed: ${result.reason}`);\n",
  "for (let i = 0; i < rows.length; i++) { totals[rows[i]!.account] += rows[i]!.amount; }\n",
];
const CODE_PY = [
  "def compute_backoff(attempt: int, base: float = 0.5) -> float:\n    return min(base * 2 ** attempt, 30.0)\n",
  "for row in cursor.execute('SELECT id, amount FROM ledger WHERE day = ?', (day,)):\n    totals[row[0]] += row[1]\n",
  "class SettlementJob:\n    def __init__(self, queue, *, retries=3):\n        self._queue = queue\n",
];
const CODE_GO = [
  "func (s *Store) Get(ctx context.Context, id int64) (*Row, error) {\n\tif err := s.db.QueryRowContext(ctx, q, id).Scan(&r.ID); err != nil {\n\t\treturn nil, fmt.Errorf(\"get %d: %w\", id, err)\n\t}\n}\n",
];
const CODE_RS = [
  "impl Settlement for Ledger {\n    fn settle(&mut self, day: NaiveDate) -> Result<u64, LedgerError> {\n        let total: u64 = self.rows.iter().filter(|r| r.day == day).map(|r| r.amount).sum();\n        Ok(total)\n    }\n}\n",
];
const SQL_SH = [
  "SELECT n.id, n.content, COUNT(e.id) AS edges FROM nodes n LEFT JOIN edges e ON e.src = n.id WHERE n.status = 'active' GROUP BY n.id ORDER BY edges DESC LIMIT 50;\n",
  "find ./logs -name '*.log' -mtime +7 -exec gzip {} \\; && rsync -az ./logs/ backup:/srv/archive/logs/\n",
];
/** 이모지 표본 — 소스에 그림 문자를 직접 적지 않으려고 코드 포인트로 만든다(변이 선택자·ZWJ 이은 것 포함). */
const EMOJI = [
  [0x1f600], [0x1f389], [0x1f680], [0x2705], [0x1f525], [0x1f35c], [0x1f4cc], [0x1f41b], [0x1f44d],
  [0x1f327, 0xfe0f], [0x1f468, 0x200d, 0x1f4bb],
].map((cps) => String.fromCodePoint(...cps));
const KO1 = ["가", "나", "다", "물", "불", "산", "강", "책", "꽃", "밤", "빛", "길", "눈", "손", "발"];
const EN1 = ALPHA.split("");
const ZH1 = ["我", "你", "他", "山", "水", "火", "木", "金", "土", "日", "月"];
const JA1 = ["あ", "い", "う", "え", "お", "か", "き", "く", "ア", "イ", "ウ"];
const SYMBOLS = ["->", "=>", "::", "&&", "||", "!=", "<=", "{}", "[]", "()", "##", "**", "~~", "|", "@", "%", "^", "$"];

export type EmbedTokenSampleGenerator = (len: number, seed: number) => string;

/** 글 종류 → 생성기. 길이는 글자(UTF-16 단위) 수다. */
export const EMBED_TOKEN_SAMPLE_GENERATORS: Readonly<Record<string, EmbedTokenSampleGenerator>> = {
  ko: (l, s) => { const r = rng(s); return fill(l, () => pick(r, KO) + (r() < 0.2 ? "\n" : " ")); },
  en: (l, s) => { const r = rng(s); return fill(l, () => pick(r, EN) + (r() < 0.2 ? "\n\n" : " ")); },
  code_ts: (l, s) => { const r = rng(s); return fill(l, () => pick(r, CODE_TS)); },
  code_py: (l, s) => { const r = rng(s); return fill(l, () => pick(r, CODE_PY)); },
  code_go: (l, s) => { const r = rng(s); return fill(l, () => pick(r, CODE_GO)); },
  code_rs: (l, s) => { const r = rng(s); return fill(l, () => pick(r, CODE_RS)); },
  code_sql_sh: (l, s) => { const r = rng(s); return fill(l, () => pick(r, SQL_SH)); },
  json: (l, s) => {
    const r = rng(s);
    return fill(l, () => JSON.stringify({
      nodeId: Math.floor(r() * 99999), field: pick(r, ["place", "time", "title"]),
      value: pick(r, ["riverside", "north gate", "hall 3"]), evidence: [Math.floor(r() * 99), Math.floor(r() * 999)], ok: r() < 0.5,
    }) + "\n");
  },
  json_pretty: (l, s) => {
    const r = rng(s);
    return fill(l, () => JSON.stringify({
      id: uuid(r), tags: [ident(r), ident(r)], score: +r().toFixed(4),
      nested: { at: `2026-11-0${1 + Math.floor(r() * 9)}T10:2${Math.floor(r() * 9)}:00Z` },
    }, null, 2) + ",\n");
  },
  ja: (l, s) => { const r = rng(s); return fill(l, () => pick(r, JA)); },
  zh: (l, s) => { const r = rng(s); return fill(l, () => pick(r, ZH)); },
  zh_spaced: (l, s) => { const r = rng(s); return fill(l, () => pick(r, ZH2) + " "); },
  ja_spaced: (l, s) => { const r = rng(s); return fill(l, () => pick(r, JA2) + " "); },
  mixed: (l, s) => {
    const r = rng(s);
    return fill(l, () => pick(r, [pick(r, KO) + " ", pick(r, EN) + " ", pick(r, CODE_TS), `PR #${Math.floor(r() * 999)} 에서 ${ident(r)} 를 고쳤다. `]));
  },
  emoji_mixed: (l, s) => { const r = rng(s); return fill(l, () => pick(r, [pick(r, KO), pick(r, EN)]) + " " + pick(r, EMOJI) + pick(r, EMOJI) + " "); },
  emoji_dense: (l, s) => { const r = rng(s); return fill(l, () => pick(r, EMOJI) + (r() < 0.3 ? " " : "")); },
  hash_hex: (l, s) => { const r = rng(s); return fill(l, () => `commit ${hex(r, 40)} ${hex(r, 7)}\n`); },
  hash_hex_upper: (l, s) => { const r = rng(s); return fill(l, () => hex(r, 32).toUpperCase() + " "); },
  hash_uuid: (l, s) => { const r = rng(s); return fill(l, () => uuid(r) + (r() < 0.5 ? "\n" : " ")); },
  hash_b64: (l, s) => { const r = rng(s); return fill(l, () => fromSet(r, 44, B64) + "\n"); },
  hash_alpha: (l, s) => { const r = rng(s); return fill(l, () => fromSet(r, 6 + Math.floor(r() * 20), ALPHA) + " "); },
  ident_heavy: (l, s) => {
    const r = rng(s);
    return fill(l, () => `${ident(r)}.${ident(r)}(${ident(r)}, ${Math.floor(r() * 9999)}) /src/${ident(r)}/${ident(r)}.ts:${Math.floor(r() * 900)}\n`);
  },
  ident_ko_mixed: (l, s) => { const r = rng(s); return fill(l, () => `${ident(r)} 값을 ${hex(r, 12)} 로 바꿨다 (${uuid(r)}). `); },
  url_path: (l, s) => {
    const r = rng(s);
    return fill(l, () => `https://${fromSet(r, 6, ALPHA)}.example.org/${ident(r)}/${hex(r, 10)}?q=${fromSet(r, 8, B64.slice(0, 62))}&page=${Math.floor(r() * 99)}\n`);
  },
  digits: (l, s) => { const r = rng(s); return fill(l, () => String(Math.floor(r() * 1e9)) + pick(r, [" ", ", ", "\n", "."])); },
  single_ko: (l, s) => { const r = rng(s); return fill(l, () => pick(r, KO1) + " "); },
  single_en: (l, s) => { const r = rng(s); return fill(l, () => pick(r, EN1) + " "); },
  single_cjk: (l, s) => { const r = rng(s); return fill(l, () => pick(r, [...ZH1, ...JA1]) + " "); },
  single_mix: (l, s) => { const r = rng(s); return fill(l, () => pick(r, [pick(r, KO1), pick(r, EN1), String(Math.floor(r() * 10)), pick(r, ZH1)]) + " "); },
  ko_jamo: (l, s) => { const r = rng(s); return fill(l, () => pick(r, ["ㅋㅋㅋㅋ", "ㅎㅎ", "ㅠㅠ", "ㄱㄱ", "ㅇㅇ", "ㄷㄷ"]) + pick(r, [" ", "", " 진짜 ", "\n"])); },
  ko_chat: (l, s) => { const r = rng(s); return fill(l, () => pick(r, KO).slice(0, 8 + Math.floor(r() * 10)) + pick(r, ["ㅋㅋ", "ㅎㅎ", "!!", "?", "~~", "..."]) + " "); },
  symbols: (l, s) => { const r = rng(s); return fill(l, () => pick(r, SYMBOLS) + (r() < 0.5 ? " " : "")); },
};
