import { useEffect } from "react";
import { observer } from "mobx-react-lite";
import { AppViewState, BackgroundTask } from "@/views/AppViewState";
import { pamet } from "@/app/facade";
import { appActions } from "@/actions/app";
import "@/views/NotificationsPopover.css";

interface NotificationsPopoverProps {
  state: AppViewState;
  anchor: { right: number; top: number };
  onClose: () => void;
}

function formatProgress(task: BackgroundTask): string | null {
  if (!task.progress || task.progress.total <= 0) return null;
  const pct = Math.min(100, Math.round((task.progress.done / task.progress.total) * 100));
  return `${task.progress.done.toLocaleString()} / ${task.progress.total.toLocaleString()} (${pct}%)`;
}

export const NotificationsPopover = observer(function NotificationsPopover({
  state,
  anchor,
  onClose,
}: NotificationsPopoverProps) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const tasks = state.backgroundTasks;
  const errors = state.storageErrors;
  const degraded = state.storageState.service.degraded;
  const projectId = state.storageState.service.activeProjectId;

  function cancelTask(task: BackgroundTask) {
    if (task.id === "history-diagnostic" && projectId) {
      void pamet.storageService.sendToAddon(projectId, "HistoryAddon", {
        type: "cancelDiagnostic",
      });
    }
  }

  return (
    <>
      <div className="menu-backdrop" onClick={onClose} />
      <div
        className="notifications-popover"
        style={{ top: anchor.top, right: anchor.right }}
        role="dialog"
        aria-label="Notifications and background activity"
      >
        {tasks.length > 0 && (
          <div className="notifications-section notifications-processes">
            <div className="notifications-section-title">Running</div>
            {tasks.map((task) => {
              const progressText = formatProgress(task);
              const pct =
                task.progress && task.progress.total > 0
                  ? Math.min(100, (task.progress.done / task.progress.total) * 100)
                  : null;
              return (
                <div key={task.id} className="notifications-task">
                  <div className="notifications-task-header">
                    <span className="notifications-task-label">{task.label}</span>
                    {progressText && (
                      <span className="notifications-task-count">{progressText}</span>
                    )}
                    {task.cancellable && (
                      <button
                        type="button"
                        className="notifications-link-btn"
                        onClick={() => cancelTask(task)}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                  <div className="notifications-progress-track">
                    <div
                      className={
                        pct === null
                          ? "notifications-progress-bar indeterminate"
                          : "notifications-progress-bar"
                      }
                      style={pct !== null ? { width: `${pct}%` } : undefined}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="notifications-section notifications-list">
          <div className="notifications-section-title">Notifications</div>
          {degraded && (
            <div className="notifications-item notifications-item-warn">
              Degraded mode: {state.storageState.service.degradedReason ?? "running in main thread"}
            </div>
          )}
          {errors.map((message, index) => (
            <div key={index} className="notifications-item notifications-item-error">
              {message}
            </div>
          ))}
          {!degraded && errors.length === 0 && (
            <div className="notifications-empty">No notifications</div>
          )}
          {(state.storageState.saveError || errors.length > 0) && (
            <div className="notifications-footer">
              {state.storageState.saveError && (
                <button
                  type="button"
                  className="notifications-link-btn"
                  onClick={() => pamet.projectSyncService.retrySave()}
                >
                  Retry Save
                </button>
              )}
              <button
                type="button"
                className="notifications-link-btn"
                onClick={() => {
                  onClose();
                  appActions.openStorageStatusDialog(state);
                }}
              >
                Storage Status
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );
});
