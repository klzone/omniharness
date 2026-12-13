// 设置子页：schedule（从 SettingsPanel.tsx 按页拆出；通过共享状态视图 s 访问父组件状态，行为不变）。

import { WEEKDAY_CHOICES, CardHead } from "./settingsShared";
import type { SettingsPageState } from "./pagesProps";

export function SchedulePage({ s }: { s: SettingsPageState }) {
  const {
    availabilityDraft,
    availabilityBusy,
    availabilityNote,
    availabilityError,
    sched,
    schedError,
    schedBusy,
    schedNote,
    refreshAvailability,
    patchAvailabilityDraft,
    saveAvailability,
    patchScheduler,
    cfg,
    heartbeatStatus,
  } = s;
  return (
    <>
            <section className="pane">
              <CardHead
                title="工作时间配置（排期用）"
                status={availabilityDraft ? `${availabilityDraft.workdays.length} 个工作日` : "读取中…"}
              />
          <p className="hint">
            排期只使用这里配置的可用时间；从未保存过时按默认工作日的
            <span className="mono"> 09:00–12:00 / 14:00–18:00 </span>
            计算。改动只影响之后生成的建议，已确认的安排不会移动。
          </p>
          {availabilityDraft ? (
            <>
              <div className="field">
                <label className="field-label">工作日</label>
                <div className="actions">
                  {WEEKDAY_CHOICES.map((day) => {
                    const active = availabilityDraft.workdays.includes(day.value);
                    return (
                      <button
                        key={day.value}
                        type="button"
                        className={active ? "primary" : "ghost"}
                        aria-pressed={active}
                        disabled={availabilityBusy}
                        onClick={() =>
                          patchAvailabilityDraft((draft) => ({
                            ...draft,
                            workdays: active
                              ? draft.workdays.filter((value) => value !== day.value)
                              : [...draft.workdays, day.value].sort((a, b) => a - b),
                          }))
                        }
                      >
                        {day.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="field">
                <label className="field-label">每日工作时段</label>
                {availabilityDraft.daily_windows.map((window, index) => (
                  <div className="actions" key={"availability-window-" + String(index)}>
                    <input
                      className="text-input"
                      type="time"
                      style={{ width: "8rem" }}
                      value={window.start}
                      aria-label={"每日时段 " + String(index + 1) + " 开始"}
                      disabled={availabilityBusy}
                      onChange={(e) =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          daily_windows: draft.daily_windows.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, start: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <span>–</span>
                    <input
                      className="text-input"
                      type="time"
                      style={{ width: "8rem" }}
                      value={window.end}
                      aria-label={"每日时段 " + String(index + 1) + " 结束"}
                      disabled={availabilityBusy}
                      onChange={(e) =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          daily_windows: draft.daily_windows.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, end: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <button
                      className="ghost"
                      type="button"
                      disabled={availabilityBusy}
                      onClick={() =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          daily_windows: draft.daily_windows.filter(
                            (_item, itemIndex) => itemIndex !== index,
                          ),
                        }))
                      }
                    >
                      移除
                    </button>
                  </div>
                ))}
                <div className="actions">
                  <button
                    className="ghost"
                    type="button"
                    disabled={availabilityBusy}
                    onClick={() =>
                      patchAvailabilityDraft((draft) => ({
                        ...draft,
                        daily_windows: [...draft.daily_windows, { start: "09:00", end: "10:00" }],
                      }))
                    }
                  >
                    添加时段
                  </button>
                </div>
              </div>

              <div className="field">
                <label className="field-label">休息时段（可选）</label>
                {availabilityDraft.breaks.map((window, index) => (
                  <div className="actions" key={"availability-break-" + String(index)}>
                    <input
                      className="text-input"
                      type="time"
                      style={{ width: "8rem" }}
                      value={window.start}
                      aria-label={"休息时段 " + String(index + 1) + " 开始"}
                      disabled={availabilityBusy}
                      onChange={(e) =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          breaks: draft.breaks.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, start: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <span>–</span>
                    <input
                      className="text-input"
                      type="time"
                      style={{ width: "8rem" }}
                      value={window.end}
                      aria-label={"休息时段 " + String(index + 1) + " 结束"}
                      disabled={availabilityBusy}
                      onChange={(e) =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          breaks: draft.breaks.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, end: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <button
                      className="ghost"
                      type="button"
                      disabled={availabilityBusy}
                      onClick={() =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          breaks: draft.breaks.filter((_item, itemIndex) => itemIndex !== index),
                        }))
                      }
                    >
                      移除
                    </button>
                  </div>
                ))}
                <div className="actions">
                  <button
                    className="ghost"
                    type="button"
                    disabled={availabilityBusy}
                    onClick={() =>
                      patchAvailabilityDraft((draft) => ({
                        ...draft,
                        breaks: [...draft.breaks, { start: "12:00", end: "13:00" }],
                      }))
                    }
                  >
                    添加休息
                  </button>
                </div>
              </div>

              <div className="field">
                <label className="field-label">不可用日期</label>
                {availabilityDraft.unavailable.map((block, index) => (
                  <div className="actions" key={"availability-unavailable-" + String(index)}>
                    <input
                      className="text-input"
                      type="date"
                      style={{ width: "10rem" }}
                      value={block.date}
                      aria-label={"不可用日期 " + String(index + 1)}
                      disabled={availabilityBusy}
                      onChange={(e) =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          unavailable: draft.unavailable.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, date: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <input
                      className="text-input"
                      type="time"
                      style={{ width: "7rem" }}
                      value={block.start}
                      aria-label={"不可用时段 " + String(index + 1) + " 开始"}
                      disabled={availabilityBusy}
                      onChange={(e) =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          unavailable: draft.unavailable.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, start: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <span>–</span>
                    <input
                      className="text-input"
                      type="time"
                      style={{ width: "7rem" }}
                      value={block.end}
                      aria-label={"不可用时段 " + String(index + 1) + " 结束"}
                      disabled={availabilityBusy}
                      onChange={(e) =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          unavailable: draft.unavailable.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, end: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <input
                      className="text-input"
                      type="text"
                      style={{ width: "auto", flex: "1 1 12rem" }}
                      value={block.reason}
                      placeholder="原因（例如休假）"
                      aria-label={"不可用原因 " + String(index + 1)}
                      disabled={availabilityBusy}
                      onChange={(e) =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          unavailable: draft.unavailable.map((item, itemIndex) =>
                            itemIndex === index ? { ...item, reason: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <button
                      className="ghost"
                      type="button"
                      disabled={availabilityBusy}
                      onClick={() =>
                        patchAvailabilityDraft((draft) => ({
                          ...draft,
                          unavailable: draft.unavailable.filter(
                            (_item, itemIndex) => itemIndex !== index,
                          ),
                        }))
                      }
                    >
                      移除
                    </button>
                  </div>
                ))}
                <div className="actions">
                  <button
                    className="ghost"
                    type="button"
                    disabled={availabilityBusy}
                    onClick={() =>
                      patchAvailabilityDraft((draft) => ({
                        ...draft,
                        unavailable: [
                          ...draft.unavailable,
                          { date: "", start: "09:00", end: "18:00", reason: "" },
                        ],
                      }))
                    }
                  >
                    添加不可用日期
                  </button>
                </div>
              </div>

              <div className="field">
                <label className="field-label">每日容量（小时，最多 12）</label>
                <input
                  className="text-input"
                  type="number"
                  min={0.5}
                  max={12}
                  step={0.5}
                  value={availabilityDraft.daily_capacity_hours}
                  aria-label="每日容量小时"
                  disabled={availabilityBusy}
                  onChange={(e) => {
                    const hours = Number(e.target.value);
                    if (Number.isFinite(hours)) {
                      patchAvailabilityDraft((draft) => ({
                        ...draft,
                        daily_capacity_hours: hours,
                      }));
                    }
                  }}
                />
              </div>

              <div className="field">
                <label className="field-label">时区</label>
                <input
                  className="text-input"
                  value={availabilityDraft.timezone}
                  aria-label="时区名"
                  disabled={availabilityBusy}
                  onChange={(e) =>
                    patchAvailabilityDraft((draft) => ({ ...draft, timezone: e.target.value }))
                  }
                />
                <p className="hint">时段按本地时间解释；这里只保存系统时区名，不做换算。</p>
              </div>

              <div className="actions">
                <button
                  className="primary"
                  type="button"
                  onClick={() => void saveAvailability()}
                  disabled={availabilityBusy}
                >
                  {availabilityBusy ? "保存中…" : "保存工作时间"}
                </button>
                <button
                  className="ghost"
                  type="button"
                  onClick={() => void refreshAvailability()}
                  disabled={availabilityBusy}
                >
                  重新读取
                </button>
              </div>
            </>
          ) : (
            <p className="hint">读取中…</p>
          )}
          {availabilityNote ? (
            <p className="hint" role="status" aria-live="polite">
              {availabilityNote}
            </p>
          ) : null}
          {availabilityError ? <div className="alert">{availabilityError}</div> : null}

            </section>
      <section className="pane">
        <CardHead title="提醒" status={cfg ? `心跳 ${heartbeatStatus ?? "—"}` : "读取中…"} />
        <p className="hint">
          心跳只在应用运行期间触发，关掉应用就不会执行；改动会影响之后的运行行为。
        </p>

        <details className="tech" open>
          <summary>心跳与规则提醒</summary>
          <p className="hint">
            心跳只在<strong>应用运行期间</strong>触发：关掉应用就不会执行，错过的时间点会在下次打开时补跑一次。
            它只做本地规则扫描（逾期 / 超期）来刷新场景页的规则提醒，不调模型、不写文件、不花 token。
            OD-ARCH-092 起自动复盘已从界面移除：工作记录现在是「随手记直接落盘，明确说整理成周报才生成」，
            不再需要另一条定时调用模型的路径。
          </p>
          {schedError ? <div className="alert">无法读取调度配置：{schedError}</div> : null}
          {cfg ? (
            <>
              <label className="check">
                <input
                  type="checkbox"
                  checked={cfg.heartbeat_enabled}
                  disabled={schedBusy}
                  onChange={(e) =>
                    void patchScheduler({ heartbeat_enabled: e.target.checked })
                  }
                />
                <span>
                  <strong>启用心跳扫描</strong>
                  <br />
                  到点刷新公告栏的规则提醒（拖延 / 超期）。纯本地计算，不花 token、不写文件。
                </span>
              </label>

              <div className="field">
                <label className="field-label">心跳间隔（5–1440 分钟）</label>
                <input
                  className="text-input"
                  type="number"
                  min={5}
                  max={1440}
                  value={cfg.heartbeat_minutes}
                  disabled={schedBusy}
                  onChange={(e) => {
                    const minutes = Number(e.target.value);
                    if (Number.isInteger(minutes) && minutes >= 5 && minutes <= 1440) {
                      void patchScheduler({ heartbeat_minutes: minutes });
                    }
                  }}
                />
              </div>

              <div className="status-card">
                <div className="status-row">
                  <span className="k">心跳</span>
                  <span className="v mono">{heartbeatStatus ?? "—"}</span>
                </div>
                <div className="status-row">
                  <span className="k">下次判定</span>
                  <span className="v">{sched?.hint ?? "—"}</span>
                </div>
                <div className="status-row">
                  <span className="k">上次心跳</span>
                  <span className="v mono">
                    {cfg.last_heartbeat_at > 0
                      ? new Date(cfg.last_heartbeat_at * 1000).toLocaleString()
                      : "从未执行"}
                  </span>
                </div>
              </div>
            </>
          ) : null}
          {schedNote ? <p className="hint">{schedNote}</p> : null}
        </details>
      </section>

    </>
  );
}
