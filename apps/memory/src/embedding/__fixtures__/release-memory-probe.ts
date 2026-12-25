/**
 * bge-m3.release-memory.int.test.ts 가 별도 프로세스로 띄우는 측정 스크립트.
 *
 * 다른 시험이 모델을 올려 둔 프로세스에서는 줄어든 메모리를 가려낼 수 없어 새 프로세스에서 잰다.
 */
import { Bgem3Embedder } from "../bge-m3.ts";

const SHORT = "렌즈를 닦았다.";
/** 약 5,000토큰 — 메모리를 돌려주는 기준(RELEASE_MEMORY_ABOVE_TOKENS)을 넘는다. */
const LONG = "등대지기는 저녁마다 렌즈를 닦고 바람의 방향과 배의 수를 수첩에 적었다. ".repeat(220);

const embedder = new Bgem3Embedder();
await embedder.load();
const before = await embedder.embed(SHORT);
const loaded = process.memoryUsage.rss();
await embedder.embed(LONG);
// 다시 올리는 동안 들어온 호출 셋은 기다렸다가 같은 벡터를 받아야 한다.
const after = await Promise.all([embedder.embed(SHORT), embedder.embed(SHORT), embedder.embedBatch([SHORT])]);
const afterLong = process.memoryUsage.rss();
const same = [after[0], after[1], after[2][0]!].every((vector) => vector.every((x, i) => x === before[i]));
console.log(JSON.stringify({ loaded, afterLong, same }));
