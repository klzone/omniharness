// 写作导出面板（OD-WT-900 W3 补充）。
// 只调用既有 writing_export；格式与落盘位置由宿主决定，前端不自行渲染文件。

import { useState } from "react";

import { shell } from "../api";
import type { WritingExportFormat, WritingTaskStatus } from "../types";

const FORMATS: Array<{ key: WritingExportFormat; label: string }> = [
  { key: "md", label: "Markdown" },
  { key: "docx", label: "Word" },
  { key: "pdf", label: "PDF" },
  { key: "html", label: "公众号 HTML" },
];

function errText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

export function WritingExportPanel({
  writingId,
  status,
  onExported,
}: {
  writingId: string;
  status: WritingTaskStatus;
  onExported?: (path: string) => void;
}) {
  const [busy, setBusy] = useState<WritingExportFormat | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ format: string; path: string; notes: string[] } | null>(
    null,
  );
  const ready = status === "已定稿" || status === "已归档";

  async function exportFormat(format: WritingExportFormat) {
    if (busy || !ready) return;
    setBusy(format);
    setError(null);
    try {
      const outcome = await shell.writingExport({
        writing_id: writingId,
        format,
        mode: format === "md" ? "formal" : undefined,
      });
      setResult({ format: outcome.format, path: outcome.path, notes: outcome.notes });
      onExported?.(outcome.path);
    } catch (caught) {
      setError(errText(caught));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="wd-export" data-writing-export-panel="">
      <div className="wd-export-head">
        <strong>导出</strong>
        <span>{ready ? "选择格式" : "定稿后可导出"}</span>
      </div>
      <div className="wd-export-formats">
        {FORMATS.map((item) => (
          <button
            key={item.key}
            type="button"
            className="wr-ghost-button"
            disabled={!ready || Boolean(busy)}
            onClick={() => void exportFormat(item.key)}
            data-writing-export-format={item.key}
          >
            {busy === item.key ? "导出中…" : item.label}
          </button>
        ))}
      </div>
      {error ? (
        <p className="wd-export-error" role="alert" data-writing-export-error="">
          {error}
        </p>
      ) : null}
      {result ? (
        <div className="wd-export-result flex flex-wrap items-center gap-2" data-writing-export-result={result.format}>
          <span className="min-w-0 flex-1 break-all">
            已导出 {result.format}：{result.path}
            {result.notes.length > 0 ? " · " + result.notes.join("；") : ""}
          </span>
          <button
            type="button"
            className="wr-text-button shrink-0"
            onClick={() => void shell.openLocalFile(result.path).catch((e) => setError(errText(e)))}
            data-writing-export-open=""
          >
            打开文件
          </button>
        </div>
      ) : null}
    </section>
  );
}
