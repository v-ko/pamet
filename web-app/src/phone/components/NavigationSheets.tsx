/**
 * Mobile bottom sheets for navigating Projects, Pages (with Create Page),
 * and full-text Search across pages and notes.
 */

import React, { useMemo, useState } from "react";
import { observer } from "mobx-react-lite";
import { runInAction } from "mobx";
import type { MobileSyncController } from "../mobileSync";
import {
  createNewPage,
  searchAllNotesAndPages,
  selectNote,
} from "../mobileActions";

interface NavigationSheetsProps {
  sync: MobileSyncController;
}

export const PagesAndProjectsSheet: React.FC<NavigationSheetsProps> = observer(
  ({ sync }) => {
    const state = sync.state;
    const [tab, setTab] = useState<"pages" | "projects">("pages");
    const [newPageName, setNewPageName] = useState("");
    const [showCreatePage, setShowCreatePage] = useState(false);

    if (state.activeSheet !== "pages" && state.activeSheet !== "projects") {
      return null;
    }

    const activeTab = state.activeSheet === "projects" ? "projects" : tab;

    const close = () => {
      setShowCreatePage(false);
      setNewPageName("");
      runInAction(() => {
        state.activeSheet = "none";
      });
    };

    const handleCreatePage = (e: React.FormEvent) => {
      e.preventDefault();
      const page = createNewPage(sync, newPageName);
      if (page) {
        sync.showToast(`Created page "${page.name}"`);
        close();
      }
    };

    return (
      <div className="pamet-sheet-backdrop" onClick={close}>
        <section
          className="pamet-sheet pamet-sheet--tall"
          onClick={(e) => e.stopPropagation()}
          aria-label="Pages and Projects"
        >
          <div className="pamet-sheet-handle" />
          <header className="pamet-sheet-header">
            <div className="pamet-segmented">
              <button
                type="button"
                className={activeTab === "pages" ? "is-active" : ""}
                onClick={() => {
                  setTab("pages");
                  runInAction(() => {
                    state.activeSheet = "pages";
                  });
                }}
              >
                Pages ({state.pages.length})
              </button>
              <button
                type="button"
                className={activeTab === "projects" ? "is-active" : ""}
                onClick={() => {
                  setTab("projects");
                  runInAction(() => {
                    state.activeSheet = "projects";
                  });
                }}
              >
                Projects ({state.projects.length})
              </button>
            </div>
            <button type="button" className="pamet-text-btn" onClick={close}>
              Done
            </button>
          </header>

          <div className="pamet-sheet-body">
            {activeTab === "pages" ? (
              <>
                {!state.isReadOnlyCache && (
                  <div className="pamet-inline-create">
                    {showCreatePage ? (
                      <form onSubmit={handleCreatePage} className="pamet-create-page-form">
                        <input
                          type="text"
                          className="pamet-input"
                          value={newPageName}
                          onChange={(e) => setNewPageName(e.target.value)}
                          placeholder="New page name…"
                          autoFocus
                        />
                        <button
                          type="submit"
                          className="pamet-pill-btn pamet-pill-btn--primary"
                          disabled={!newPageName.trim()}
                        >
                          Create
                        </button>
                      </form>
                    ) : (
                      <button
                        type="button"
                        className="pamet-full-btn"
                        onClick={() => setShowCreatePage(true)}
                      >
                        ＋ New Page
                      </button>
                    )}
                  </div>
                )}

                {state.pages.length === 0 ? (
                  <p className="pamet-empty-list">
                    {state.projectSyncPhase === "syncing"
                      ? "Loading pages from desktop…"
                      : "No pages in this project yet."}
                  </p>
                ) : (
                  <ul className="pamet-list">
                    {state.pages.map((page) => {
                      const active = page.id === state.activePageId;
                      return (
                        <li key={page.id}>
                          <button
                            type="button"
                            className={`pamet-list-item ${active ? "is-active" : ""}`}
                            onClick={() => {
                              sync.openPage(page.id);
                              close();
                            }}
                          >
                            <span className="pamet-list-title">{page.name}</span>
                            <span className="pamet-list-sub">{page.path}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            ) : (
              <>
                {state.projects.length === 0 ? (
                  <p className="pamet-empty-list">
                    No projects found. Open a project in Pamet Desktop and reconnect.
                  </p>
                ) : (
                  <ul className="pamet-list">
                    {state.projects.map((proj) => {
                      const active = proj.id === state.activeProjectId;
                      return (
                        <li key={proj.id}>
                          <button
                            type="button"
                            className={`pamet-list-item ${active ? "is-active" : ""}`}
                            onClick={() => {
                              void sync.selectProject(proj.id);
                              setTab("pages");
                              runInAction(() => {
                                state.activeSheet = "pages";
                              });
                            }}
                          >
                            <span className="pamet-list-title">{proj.title}</span>
                            <span className="pamet-list-sub">{proj.uri}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </div>
        </section>
      </div>
    );
  },
);

export const SearchSheet: React.FC<NavigationSheetsProps> = observer(
  ({ sync }) => {
    const state = sync.state;
    const [query, setQuery] = useState("");

    const results = useMemo(() => {
      if (state.activeSheet !== "search") return [];
      return searchAllNotesAndPages(sync, query);
    }, [sync, query, state.activeSheet, state.pages.length]);

    if (state.activeSheet !== "search") return null;

    const close = () => {
      runInAction(() => {
        state.activeSheet = "none";
      });
    };

    return (
      <div className="pamet-sheet-backdrop" onClick={close}>
        <section
          className="pamet-sheet pamet-sheet--tall"
          onClick={(e) => e.stopPropagation()}
          aria-label="Search project"
        >
          <div className="pamet-sheet-handle" />
          <header className="pamet-sheet-header pamet-search-header">
            <input
              type="search"
              className="pamet-input pamet-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search notes, links, pages…"
              autoFocus
            />
            <button type="button" className="pamet-text-btn" onClick={close}>
              Close
            </button>
          </header>

          <div className="pamet-sheet-body">
            {!query.trim() ? (
              <p className="pamet-empty-list">
                Type to search across every page and note in{" "}
                <strong>{state.activeProject?.title ?? "this project"}</strong>.
              </p>
            ) : results.length === 0 ? (
              <p className="pamet-empty-list">No matches for “{query}”.</p>
            ) : (
              <ul className="pamet-list">
                {results.map((hit, idx) => (
                  <li key={`${hit.kind}-${hit.id}-${idx}`}>
                    <button
                      type="button"
                      className="pamet-list-item"
                      onClick={() => {
                        const targetPageId = hit.kind === "page" ? hit.id : hit.pageId;
                        if (hit.kind === "note") {
                          runInAction(() => {
                            state.pendingFocusNoteId = hit.id;
                          });
                        }
                        sync.openPage(targetPageId);
                        if (hit.kind === "note") {
                          selectNote(sync, hit.id);
                        }
                        close();
                      }}
                    >
                      <span className="pamet-list-title">
                        <span className="pamet-kind-tag">
                          {hit.kind === "page" ? "Page" : "Note"}
                        </span>
                        {hit.title}
                      </span>
                      {hit.subtitle && (
                        <span className="pamet-list-sub">{hit.subtitle}</span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    );
  },
);
