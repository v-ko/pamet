import type { DesktopStorageStateData, ProjectStorageStateData } from '@/model/config/ServiceState';
import { AppDialogMode, PageError, ProjectError, AppViewState, SaveStatus } from "@/views/AppViewState";
import { LoadingDialogState } from "@/views/system-modal-dialog/state";
import type { MouseState } from "@/views/AppViewState";
import { PageAndCommandPaletteState, ProjectPaletteState } from "@/views/CommandPaletteState";
import { LocalSearchViewState } from "@/views/search/LocalSearchViewState";
import { GlobalSearchViewState } from "@/views/search/GlobalSearchViewState";
import { pamet } from "@/app/facade";
import { getLogger } from "sivkit/logging";
import { action } from "sivkit/registries/Action";
import { PageViewState } from "@/views/page/PageViewState";
import type { PametProjectData, ProjectReference } from "@/model/Project";
import { StorageProxyState } from "sivkit/storage/management/StorageServiceProxy";
import type { ThemePreference, ThemeMode, CanvasTokens } from "@/app/theme";
import { Note } from "@/model/Note";
import { Arrow } from "@/model/Arrow";
import { pageRefCorrectnessUpdates } from "@/model/correctness";
import { ReplayService } from "@/services/ReplayService";

let log = getLogger("AppActions");

class AppActions {
    @action
    setCurrentPage(state: AppViewState, pageId: string | null) {
        log.info(`Setting current page to ${pageId}`);

        let page = pageId ? pamet.page(pageId) : null;

        if (page === undefined) {
            log.error('Page not found in the domain store.', pageId)
        }

        if (page) {
            state.currentPageId = pageId;
            let notes = Array.from(pamet.notes({ parentId: pageId }));
            let arrows = Array.from(pamet.arrows({ parentId: pageId }));
            state.currentPageViewState = new PageViewState(page, notes, arrows);

            state.pageError = PageError.NoError;
        } else {
            state.currentPageId = null;
            state.currentPageViewState = null;
            state.pageError = PageError.NotFound;
        }

        // Update replay markers for the new page if replay panel is open
        const replayVS = state.replayPanelVS;
        const index = pamet.replayService.index;
        if (replayVS && index && pageId) {
            const markers = ReplayService.getPageRelevantIndices(index, pageId)
                .map(i => ({ id: index.allCommits[i].id, timestamp: index.allCommits[i].timestamp }));
            replayVS.setCommitMarkers(markers);
            replayVS.currentMarkerIdx = markers.length > 0 ? markers.length - 1 : -1;
            // Hide stale history overlay from the previous page
            state.historyPageViewState = null;
        }

        // URL synchronization is handled by the RoutingService reaction (State -> URL)
    }

    @action({ issuer: 'service' })
    applyPageRefCorrections(_state: AppViewState, pageId: string) {
        const refFixes = pageRefCorrectnessUpdates(pamet, pageId);
        if (refFixes.length > 0) {
            log.info(`Fixing ${refFixes.length} stale page_ref(s) on page ${pageId}`);
            for (const { updated } of refFixes) {
                pamet.updateOne(updated);
            }
        }
    }

    @action({ issuer: 'service' })
    setStorageServiceState(state: AppViewState, storageServiceState: StorageProxyState) {
        state.storageState.service = storageServiceState;
    }

    @action({ issuer: 'service' })
    setBackendStorageConnected(state: AppViewState, connected: boolean) {
        state.storageState.backendConnected = connected;
    }

    @action({ issuer: 'service' })
    setBackendStorageState(state: AppViewState, backend: DesktopStorageStateData | null,
                           projects: Record<string, ProjectStorageStateData>) {
        state.storageState.backend = backend;
        state.storageState.projects = projects;
    }

    @action({ issuer: 'service' })
    setSaveError(state: AppViewState, message: string | null) {
        state.storageState.saveError = message;
    }

    @action({ issuer: 'service' })
    setConfigSaveError(state: AppViewState, message: string | null) {
        state.storageState.configSaveError = message;
    }

    @action({ issuer: 'service' })
    setSaveStatus(state: AppViewState, saveStatus: SaveStatus) {
        state.storageState.saveStatus = saveStatus;
    }

    @action({ issuer: 'service' })
    reflectCurrentProjectState(
        state: AppViewState,
        projectData: PametProjectData | null,
        projectError: ProjectError = ProjectError.NoError,
        projectErrorMessage: string | null = null,
    ) {
        // This is used only for setting the state. The actual project
        // switching is done in the switchToProject procedure
        log.info('Setting projectId in view state', projectData ? projectData.id : null);
        state.currentProjectId = projectData ? projectData.id : null;
        state.currentProjectState = projectData;
        state.projectError = projectError;
        state.projectErrorMessage = projectErrorMessage;
        state.currentPageId = null;
        if (!projectData) {
            state.currentPageViewState = null;
            state.pageError = PageError.NoError;
        }
    }

    @action({ issuer: 'service' })
    reportStartupError(state: AppViewState, context: string, error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        state.startupErrors.push(`${context}: ${message}`);
    }

    @action({ issuer: 'service' })
    applyUserConfig(state: AppViewState, userId: string, trackedProjects: ProjectReference[]) {
        state.userId = userId;
        state.trackedProjects = trackedProjects;
    }

    @action({ issuer: 'service' })
    applyDeviceState(state: AppViewState, deviceId: string | null, recentProjects: ProjectReference[]) {
        state.deviceId = deviceId;
        state.recentProjects = recentProjects;
    }

    @action({ issuer: 'service' })
    updateMouseState(state: AppViewState, mouseStateProps: Partial<MouseState>) {
        // Update the mouse state with the given properties
        Object.assign(state.mouseState, mouseStateProps);
    }

    @action
    closeAppDialog(appViewState: AppViewState) {
        appViewState.dialogMode = AppDialogMode.Closed;
    }

    @action
    openPageProperties(appViewState: AppViewState) {
        appViewState.dialogMode = AppDialogMode.PageProperties;
    }

    @action
    openProjectPropertiesDialog(appViewState: AppViewState) {
        appViewState.dialogMode = AppDialogMode.ProjectProperties;
    }

    @action
    openProjectsDialog(appViewState: AppViewState) {
        appViewState.dialogMode = AppDialogMode.ProjectsDialog;
    }

    @action
    openCreateProjectDialog(appViewState: AppViewState) {
        appViewState.dialogMode = AppDialogMode.CreateNewProject;
    }

    @action
    openStorageStatusDialog(appViewState: AppViewState) {
        appViewState.dialogMode = AppDialogMode.StorageStatus;
    }

    @action({ issuer: 'service' })
    updateSystemDialogState(appViewState: AppViewState, props: Partial<LoadingDialogState> | LoadingDialogState | null) {
        if (appViewState.loadingDialogState === null) {  // Open dialog
            if (props === null) {
                throw new Error("Cannot open loading dialog without props");
            }
            appViewState.loadingDialogState = new LoadingDialogState(props.title || '', props.taskDescription || '', props.taskProgress || -1, props.showAfterUnixTime || 0);
        } else {
            // Update dialog state
            if (props === null) {
                appViewState.loadingDialogState = null; // Close dialog
            } else {
                if (props.title !== undefined) {
                    appViewState.loadingDialogState.title = props.title;
                }
                if (props.taskDescription !== undefined) {
                    appViewState.loadingDialogState.taskDescription = props.taskDescription;
                }
                if (props.taskProgress !== undefined) {
                    appViewState.loadingDialogState.taskProgress = props.taskProgress;
                }
                if (props.showAfterUnixTime !== undefined) {
                    appViewState.loadingDialogState.showAfterUnixTime = props.showAfterUnixTime;
                }
            }
        }
    }

    @action
    openPageAndCommandPalette(appViewState: AppViewState, initialInput: string) {
        appViewState.commandPaletteState = new PageAndCommandPaletteState(initialInput);
    }

    @action
    openProjectPalette(appViewState: AppViewState) {
        appViewState.commandPaletteState = new ProjectPaletteState('');
    }

    @action
    closeCommandPalette(appViewState: AppViewState) {
        appViewState.commandPaletteState = null;
    }

    @action
    openLocalSearch(appViewState: AppViewState, initialQuery: string = '') {
        appViewState.localSearchViewState = new LocalSearchViewState(initialQuery);
    }

    @action
    closeLocalSearch(appViewState: AppViewState) {
        appViewState.localSearchViewState = null;
    }

    @action
    openGlobalSearch(appViewState: AppViewState, initialQuery: string = '') {
        if (appViewState.globalSearchViewState) {
            // If already open, increment focus counter to trigger re-focus
            appViewState.globalSearchViewState.incrementFocusCounter();
        } else {
            // Create new instance if not open
            appViewState.globalSearchViewState = new GlobalSearchViewState(initialQuery);
        }
    }

    @action
    closeGlobalSearch(appViewState: AppViewState) {
        appViewState.globalSearchViewState = null;
    }

    @action
    applyTheme(state: AppViewState, preference: ThemePreference, resolvedMode: ThemeMode) {
        state.themePreference = preference;
        state.themeResolvedMode = resolvedMode;
    }

    @action({ issuer: 'service' })
    applyCanvasPalette(overrides: Partial<CanvasTokens> | null) {
        const tm = pamet.themeManager;
        tm.clearCanvasOverrides();
        if (overrides && Object.keys(overrides).length > 0) {
            tm.setCanvasOverrides(overrides);
        }
        const pvs = pamet.appViewState.currentPageViewState;
        if (pvs) pvs.renderIdx++;
    }

    @action({ issuer: 'service' })
    setClipboard(state: AppViewState, entities: (Note | Arrow)[], projectId: string | null) {
        state.clipboard = entities;
        state.clipboardProjectId = projectId;
    }
}

export const appActions = new AppActions();
