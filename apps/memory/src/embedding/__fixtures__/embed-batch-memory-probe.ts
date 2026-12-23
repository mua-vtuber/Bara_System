/**
 * bge-m3.batch-memory.int.test.ts 가 별도 프로세스로 띄우는 측정 스크립트.
 *
 * 최대 메모리(maxRSS)는 프로세스가 끝날 때까지 줄지 않는 값이라, 다른 시험이 이미 큰 글을 임베딩한 프로세스 안에서는
 * 늘어난 양을 잴 수 없다. 그래서 새 프로세스에서 긴 글 하나 → 긴 글과 짧은 글 묶음 순서로 돌리고 단계마다 값을 적는다.
 */
import { Bgem3Embedder } from "../bge-m3.ts";

const LONG = "등대지기는 저녁마다 렌즈를 닦고 바람의 방향과 배의 수를 수첩에 적었다. ".repeat(80);
const SHORTS = ["렌즈를 닦았다.", "바람은 북쪽에서 불었다.", "배가 세 척 지나갔다.", "수첩을 새로 샀다.", "기름을 채웠다."];

const embedder = new Bgem3Embedder();
await embedder.load();
await embedder.embed(SHORTS[0]!);
const loaded = process.resourceUsage().maxRSS;
await embedder.embed(LONG);
const longAlone = process.resourceUsage().maxRSS;
await embedder.embedBatch([LONG, ...SHORTS]);
const longWithShorts = process.resourceUsage().maxRSS;
console.log(JSON.stringify({ loaded, longAlone, longWithShorts }));
