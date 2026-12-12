/** 시험 자료 도우미: 지금 프로그램이 쓴 2판 묶음을 옛 프로그램이 쓰던 1판 묶음 모양으로 바꾼다(운영 인터페이스 구현 아님).
 * 1판 계약(collections.ts PORTABLE_FORMATS[1])에 없는 모음 파일·manifest 칸·할당기를 지우고, 제외 목록을 1판 것으로 바꾼다.
 * 남는 모음 파일의 바이트는 그대로라 해시도 그대로다. */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CURRENT_PORTABLE_FORMAT, PORTABLE_FORMATS, exclusionEntriesFor } from '../collections.ts';

export async function rewriteAsV1Archive(directory: string): Promise<void> {
  const v1 = PORTABLE_FORMATS[1];
  const path = join(directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  if (manifest.version !== CURRENT_PORTABLE_FORMAT.version) throw new Error('rewriteAsV1Archive 는 지금 판 묶음만 바꾼다: ' + manifest.version);
  for (const d of CURRENT_PORTABLE_FORMAT.collections) {
    if (v1.collections.some(old => old.name === d.name)) continue;
    await rm(join(directory, manifest.collections[d.name].file));
    delete manifest.collections[d.name];
  }
  for (const name of Object.keys(manifest.allocators)) if (!(name in v1.allocators)) delete manifest.allocators[name];
  const nonTable = manifest.exclusions.filter((e: { name: string }) => !(e.name in CURRENT_PORTABLE_FORMAT.excluded));
  manifest.exclusions = [...exclusionEntriesFor(v1, manifest.source.schemaVersion), ...nonTable];
  manifest.version = 1;
  await writeFile(path, JSON.stringify(manifest, null, 2));
}
