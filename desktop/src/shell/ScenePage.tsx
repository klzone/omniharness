import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { shell } from "../api";
import { SCENES, sameScenario, type SceneKey } from "../scenes";
import {
  listThreadsByTag,
  requestNewThread,
  requestOpenThread,
  type SceneThread,
} from "../sceneThreads";
import type { OfflineArtifactEntry } from "../types";
import { AnnouncementBar } from "./AnnouncementBar";
import type { Scene } from "./Dock";
import { SourcePeekSheet } from "./SourcePeekSheet";
import { staleFiles } from "../writingStudio";

// 文案写作台按需加载：不进首屏主包。
const WritingDesk = lazy(() =>
  import("./WritingDesk").then((m) => ({ default: m.WritingDesk })),
);

// 四象限看板按需加载：只在进入项目跟踪场景时拉取。
const TaskQuadrantBoard = lazy(() =>
  import("./TaskManager").then((m) => ({ default: m.TaskQuadrantBoard })),
);

/** 每个场景独立的「是否含下级目录」偏好，仅写在本机浏览器缓存里。 */
const SUBDIRS_KEY_PREFIX = "omnidesk.scene.include-subdirs.";

function readSubdirsPref(scene: SceneKey, fallback = false): boolean {
  try {
    const stored = window.localStorage.getItem(SUBDIRS_KEY_PREFIX + scene);
    return stored === null ? fallback : stored === "1";
  } catch {
    return fallback;
  }
}

function writeSubdirsPref(scene: SceneKey, value: boolean) {
  try {
    window.localStorage.setItem(SUBDIRS_KEY_PREFIX + scene, value ? "1" : "0");
  } catch {
    // 缓存写不进去时只影响下次默认值，不影响本次结果。
  }
}

/**
 * 是否连子目录一起列：写作页固定包含，工作记录页恢复为可切换偏好；其它场景沿用本机偏好。
 */
function fixedSubdirs(scene: SceneKey): boolean {
  const byPreference = readSubdirsPref(scene, false);
  return scene === "writing" ? true : byPreference;
}

/**
 * 只保留本场景的成果；树状模式下由这些文件反推目录行，
 * 避免把「只装着别的场景成果」的目录也显示出来。
 */
function filterSceneArtifacts(
  items: OfflineArtifactEntry[],
  scenario: string,
  includeSubdirs: boolean,
): OfflineArtifactEntry[] {
  const files = items.filter((i) => !i.is_dir && sameScenario(i.scenario, scenario));
  if (!includeSubdirs) return files;
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.relative_path.split("/");
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
  }
  const base = files.length > 0 ? Math.min(...files.map((f) => f.depth)) : 0;
  const rows: OfflineArtifactEntry[] = [
    ...Array.from(dirs).map((relative) => ({
      relative_path: relative,
      file_name: relative.split("/").pop() ?? relative,
      bytes: 0,
      modified_at: 0,
      scenario: "",
      is_dir: true,
      depth: relative.split("/").length - 1 - base,
    })),
    ...files.map((f) => ({ ...f, depth: f.depth - base })),
  ];
  rows.sort((a, b) =>
    a.depth !== b.depth
      ? a.depth - b.depth
      : a.relative_path.localeCompare(b.relative_path, "zh-Hans-CN"),
  );
  return rows;
}

/**
 * 场景页：文案写作与项目跟踪两个场景共用的外壳。
 * 写作页固定包含下级目录；成果只列本场景自己保存的文件。
 */
export function ScenePage({
  scene,
  onNavigate,
}: {
  scene: SceneKey;
  onNavigate: (scene: Scene) => void;
}) {
  const def = SCENES[scene];
  const [threads, setThreads] = useState<SceneThread[]>(() => listThreadsByTag(scene));
  const [artifacts, setArtifacts] = useState<OfflineArtifactEntry[]>([]);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [artifactsLoaded, setArtifactsLoaded] = useState(false);
  const [opened, setOpened] = useState<{ name: string; body: string } | null>(null);
  const [includeSubdirs, setIncludeSubdirs] = useState<boolean>(() => fixedSubdirs(scene));
  const [, setPendingTick] = useState(0);
  const writingNow = useMemo(() => Math.floor(Date.now() / 1000), []);

  useEffect(() => {
    setThreads(listThreadsByTag(scene));
    setOpened(null);
    setIncludeSubdirs(fixedSubdirs(scene));
  }, [scene]);

  useEffect(() => {
    let alive = true;
    setArtifactsLoaded(false);
    shell
      .offlineArtifacts(includeSubdirs)
      .then((r) => {
        if (!alive) return;
        setArtifacts(filterSceneArtifacts(r.items, def.scenario, includeSubdirs));
        setArtifactsError(null);
        setArtifactsLoaded(true);
      })
      .catch((e) => {
        if (!alive) return;
        // 读不到就如实报错，不能显示成「零成果」。
        setArtifacts([]);
        setArtifactsError(e instanceof Error ? e.message : String(e));
        setArtifactsLoaded(false);
      });
    return () => {
      alive = false;
    };
  }, [def.scenario, includeSubdirs]);

  const openArtifact = useCallback(async (fileName: string) => {
    try {
      const content = await shell.readOfflineArtifact(fileName);
      setOpened({ name: fileName, body: content.content });
    } catch (e) {
      setOpened({ name: fileName, body: "读取失败：" + (e instanceof Error ? e.message : String(e)) });
    }
  }, []);

  /** 回首页继续这段对话。 */
  const openThread = useCallback(
    (id: string) => {
      requestOpenThread(id);
      onNavigate("home");
    },
    [onNavigate],
  );

  const toggleSubdirs = useCallback(
    (next: boolean) => {
      setIncludeSubdirs(next);
      writeSubdirsPref(scene, next);
    },
    [scene],
  );

  const bumpPending = useCallback(() => setPendingTick((n) => n + 1), []);

  const newWritingThread = useCallback(() => {
    requestNewThread("writing");
    onNavigate("home");
  }, [onNavigate]);

  const writingStalePaths = useMemo(() => {
    if (scene !== "writing") return undefined;
    return new Set(staleFiles(artifacts, writingNow).map((f) => f.relative_path));
  }, [scene, artifacts, writingNow]);

  return (
    <main className="flex-1 min-h-0 overflow-y-auto px-6 md:pl-28 md:pr-12 pb-6">
      {scene === "writing" ? null : <AnnouncementBar onPendingChanged={bumpPending} />}

      {scene === "writing" ? (
        <Suspense
          fallback={
            <div className="px-6 py-4">
              <p className="text-[12px] text-on-surface-variant">正在打开文案写作台…</p>
            </div>
          }
        >
          <WritingDesk
            artifacts={artifacts}
            artifactsLoaded={artifactsLoaded}
            artifactsError={artifactsError}
            threads={threads}
            nowSeconds={writingNow}
            includeSubdirs={includeSubdirs}
            onToggleSubdirs={toggleSubdirs}
            stalePaths={writingStalePaths}
            emptyHint={def.emptyHint}
            onOpenArtifact={(path) => void openArtifact(path)}
            onOpenThread={openThread}
            onNewThread={newWritingThread}
            onNavigateHome={() => onNavigate("home")}
            onOpenSettings={() => onNavigate("settings")}
          />
        </Suspense>
      ) : (
        <Suspense
          fallback={
            <div className="px-6 py-4">
              <p className="text-[12px] text-on-surface-variant">正在打开四象限看板…</p>
            </div>
          }
        >
          <TaskQuadrantBoard onNavigate={onNavigate} />
        </Suspense>
      )}

      <SourcePeekSheet
        open={opened !== null}
        title={opened?.name ?? ""}
        body={opened?.body ?? ""}
        onClose={() => setOpened(null)}
      />
    </main>
  );
}
