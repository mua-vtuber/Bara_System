/**
 * 대시보드 묶음 빌드 확인 — package.json 의 `build:dashboard` 가 묶는 진입점 전부가
 * 브라우저 대상(`--target browser`)으로 빌드되고, 그 묶음이 서버 전용 모듈(node:*, bun:*,
 * Node 기본 모듈)을 하나도 끌어들이지 않는지 실제 빌드로 확인한다.
 *
 * 진입점 목록은 package.json 의 스크립트를 그대로 읽는다(목록을 두 곳에 적지 않는다).
 * 결과물은 임시 폴더에 쓰고 지운다 — 저장소의 web/dashboard 에 아무것도 남기지 않는다.
 *
 * 이 시험이 막는 사고: 그래프 화면(graph-entry.ts)이 서버 라우트 파일에서 이름 하나를
 * 가져오는 바람에 그 파일이 가져오는 서버 모듈(node:url 을 쓰는 concept-type-vocabulary.ts)
 * 까지 브라우저 묶음에 끌려 들어가 build:dashboard 와 펫 package:runtime 이 깨졌다.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const memoryRoot = join(import.meta.dir, "..", "..");
const BUILD_SCRIPT_NAME = "build:dashboard";

interface BundleStep {
  entrypoints: string[];
  target: string | undefined;
  format: string | undefined;
}

/** `bun build a.ts b.ts --outdir x --target browser --format esm && bun build ...` 를 단계별로 나눈다. */
function parseBuildScript(script: string): BundleStep[] {
  return script.split("&&").map((segment) => {
    const words = segment.trim().split(/\s+/);
    if (words[0] !== "bun" || words[1] !== "build") {
      throw new Error(`${BUILD_SCRIPT_NAME} 의 단계가 'bun build' 로 시작하지 않는다: ${segment.trim()}`);
    }
    const args = words.slice(2);
    const flag = (name: string): string | undefined => {
      const at = args.indexOf(name);
      return at >= 0 ? args[at + 1] : undefined;
    };
    const firstFlag = args.findIndex((word) => word.startsWith("--"));
    const entrypoints = args.slice(0, firstFlag < 0 ? args.length : firstFlag);
    return { entrypoints, target: flag("--target"), format: flag("--format") };
  });
}

const NODE_BUILTINS = new Set(builtinModules);

/** 브라우저 묶음에 들어가면 안 되는 가져오기인지 — node:*, bun:*, 또는 Node 기본 모듈 이름. */
function isServerOnlyImport(specifier: string): boolean {
  if (specifier.startsWith("node:") || specifier.startsWith("bun:") || specifier === "bun") return true;
  return NODE_BUILTINS.has(specifier) || NODE_BUILTINS.has(specifier.split("/")[0]!);
}

const tempDirs: string[] = [];
afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

async function readSteps(): Promise<BundleStep[]> {
  const pkg = (await Bun.file(join(memoryRoot, "package.json")).json()) as { scripts?: Record<string, string> };
  const script = pkg.scripts?.[BUILD_SCRIPT_NAME];
  if (!script) throw new Error(`package.json 에 ${BUILD_SCRIPT_NAME} 스크립트가 없다`);
  return parseBuildScript(script);
}

test("build:dashboard 의 모든 단계가 브라우저 대상 ESM 으로 진입점을 묶는다", async () => {
  const steps = await readSteps();
  expect(steps.length).toBeGreaterThan(0);
  for (const step of steps) {
    expect(step.entrypoints.length).toBeGreaterThan(0);
    expect(step.target).toBe("browser");
    expect(step.format).toBe("esm");
  }
});

test("build:dashboard 의 진입점 전부가 브라우저 대상으로 빌드되고 서버 전용 모듈을 끌어들이지 않는다", async () => {
  const steps = await readSteps();
  for (const step of steps) {
    const outdir = await mkdtemp(join(tmpdir(), "bara-dashboard-bundle-test-"));
    tempDirs.push(outdir);
    const result = await Bun.build({
      entrypoints: step.entrypoints.map((entry) => join(memoryRoot, entry)),
      outdir,
      target: "browser",
      format: "esm",
      metafile: true,
      throw: false,
    });
    const errors = result.logs.filter((log) => log.level === "error").map((log) => String(log));
    expect({ entrypoints: step.entrypoints, errors }).toEqual({ entrypoints: step.entrypoints, errors: [] });
    expect(result.success).toBe(true);

    const metafile = result.metafile;
    if (!metafile) throw new Error(`Bun.build 가 metafile 을 돌려주지 않았다: ${step.entrypoints.join(", ")}`);
    const serverOnly = Object.entries(metafile.inputs).flatMap(([input, info]) =>
      info.imports
        .filter((imp) => isServerOnlyImport(imp.original ?? imp.path))
        .map((imp) => `${input} -> ${imp.original ?? imp.path}`),
    );
    expect(serverOnly).toEqual([]);
  }
}, 60_000);
