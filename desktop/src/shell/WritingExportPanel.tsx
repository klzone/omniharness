// 写作导出面板（OD-WT-900 W3 补充）。
// 只调用既有 writing_export；格式与落盘位置由宿主决定，前端不自行渲染文件。

import { useEffect, useState } from "react";

import { shell } from "../api";
import type {
  WritingExportFormat,
  WritingExportTemplateInfo,
  WritingTaskStatus,
} from "../types";

const FORMATS: Array<{ key: WritingExportFormat; label: string }> = [
  { key: "md", label: "Markdown" },
  { key: "docx", label: "Word" },
  { key: "pdf", label: "PDF" },
  { key: "html", label: "公众号 HTML" },
];

const FALLBACK_TEMPLATES: WritingExportTemplateInfo[] = [
  {
    id: "magazine-ailaiiqu",
    label: "杂志卡片（默认）",
    description: "圆角章节条、留白边距，适合手机与电脑阅读",
    builtin: true,
    path: null,
  },
  {
    id: "minimal-reading",
    label: "极简阅读",
    description: "白底黑字、清晰层次，适合长文精读",
    builtin: true,
    path: null,
  },
  {
    id: "formal-doc",
    label: "正式公文",
    description: "红线眉题、宋体首行缩进，适合正式材料",
    builtin: true,
    path: null,
  },
];

const FONT_SIZE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 13, label: "标准 13pt" },
  { value: 14.5, label: "舒适 14.5pt" },
  { value: 15.5, label: "手机大字 15.5pt" },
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
  const [templates, setTemplates] = useState<WritingExportTemplateInfo[]>(FALLBACK_TEMPLATES);
  const [selectedTemplate, setSelectedTemplate] = useState<string>("magazine-ailaiiqu");
  const [fontSizePt, setFontSizePt] = useState<number>(14.5);
  const [result, setResult] = useState<{ format: string; path: string; notes: string[] } | null>(
    null,
  );
  const ready = status === "已定稿" || status === "已归档";

  useEffect(() => {
    let active = true;
    void shell
      .writingExportTemplatesList()
      .then((catalog) => {
        if (!active || !catalog.items || catalog.items.length === 0) return;
        setTemplates(catalog.items);
      })
      .catch(() => {
        // 回退到内置列表即可，不阻断导出
      });
    return () => {
      active = false;
    };
  }, []);

  async function refreshTemplates() {
    try {
      const catalog = await shell.writingExportTemplatesList();
      if (catalog.items && catalog.items.length > 0) {
        setTemplates(catalog.items);
      }
    } catch {
      // 忽略刷新异常
    }
  }

  async function openTemplatesDir() {
    setError(null);
    try {
      await shell.writingExportTemplatesOpen();
      void refreshTemplates();
    } catch (caught) {
      setError(errText(caught));
    }
  }

  async function exportFormat(format: WritingExportFormat) {
    if (busy || !ready) return;
    setBusy(format);
    setError(null);
    try {
      const styled = format === "pdf" || format === "html";
      const outcome = await shell.writingExport({
        writing_id: writingId,
        format,
        mode: format === "md" ? "formal" : undefined,
        template: styled ? selectedTemplate : undefined,
        font_size_pt: format === "pdf" ? fontSizePt : undefined,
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
        <span>{ready ? "选择排版模板与格式" : "定稿后可导出"}</span>
      </div>
      <div className="wd-export-options flex flex-wrap items-center gap-2 text-xs">
        <label className="flex items-center gap-1.5">
          <span className="text-[var(--ink-muted)]">模板</span>
          <select
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-raised)] px-2 py-1 text-xs text-[var(--ink)]"
            value={selectedTemplate}
            onChange={(e) => setSelectedTemplate(e.target.value)}
            disabled={Boolean(busy)}
            aria-label="导出排版模板"
            data-writing-export-template=""
          >
            {templates.map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {tpl.label}
                {tpl.builtin ? "" : "（自定义）"}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-[var(--ink-muted)]">PDF 字号</span>
          <select
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-raised)] px-2 py-1 text-xs text-[var(--ink)]"
            value={fontSizePt}
            onChange={(e) => setFontSizePt(Number(e.target.value))}
            disabled={Boolean(busy)}
            aria-label="PDF 正文字号"
            data-writing-export-fontsize=""
          >
            {FONT_SIZE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="wr-text-button"
          onClick={() => void openTemplatesDir()}
          title="在本地目录中新增或编辑自定义 HTML 导出模板"
          data-writing-export-templates-open=""
        >
          自定义模板目录
        </button>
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
