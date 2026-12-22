import { getLogger } from "sivkit/logging";
import { pamet } from "@/app/facade";
import { ProjectData, PametProjectData, defaultProjectSettings } from "@/model/Project";
import { appActions } from "@/actions/app";
import { PametRoute } from "@/services/routing/PametRoute";
import { ProjectError, AppViewState } from "@/views/AppViewState";
import { projectActions } from "@/actions/project";
import { Page } from "@/model/Page";
import { currentTime, timestamp } from "sivkit/util/base";

const log = getLogger('AppProcedures');


// --- Project attach/detach ---

let projectSwitchInFlight: Promise<void> | null = null;

export function switchProject(projectId: string | null): Promise<void> {
    if (projectSwitchInFlight) {
        log.error('Project switch already in progress');
        return projectSwitchInFlight;
    }

    const doSwitch = async () => {
        log.info('Switching to project', projectId);
        const appViewState = pamet.appViewState;
        appActions.updateSystemDialogState(appViewState, {title: 'Loading project...'});

        try {
            const currentProjectId = appViewState.currentProjectId;

            // Case 1: Detach (no target project)
            if (projectId === null) {
                if (currentProjectId) {
                    await pamet.detachFromProject(currentProjectId);
                }
                appActions.reflectCurrentProjectState(appViewState, null);
                return;
            }

            // Case 2: Same project — just ensure properties are loaded
            if (projectId === currentProjectId) {
                const projectData = appViewState.currentProjectState
                    ?? pamet.loadProjectProperties(projectId);
                if (projectData) {
                    appActions.reflectCurrentProjectState(appViewState, projectData);
                }
                return;
            }

            // Case 3: Different project
            if (currentProjectId) {
                await pamet.detachFromProject(currentProjectId);
            }

            if (!appViewState.trackedProject(projectId)) {
                appActions.reflectCurrentProjectState(appViewState, null, ProjectError.NotFound);
                return;
            }

            await pamet.attachProjectAsCurrent(projectId);
            const projectData = pamet.loadProjectProperties(projectId);
            appActions.reflectCurrentProjectState(appViewState, projectData ?? null);
        } finally {
            appActions.updateSystemDialogState(appViewState, null);
        }
        log.info('Project switch finished. App view state:', appViewState);
    };

    projectSwitchInFlight = doSwitch().finally(() => { projectSwitchInFlight = null; });
    return projectSwitchInFlight;
}


// --- Navigation procedures ---

function hasMissingReadProblems(appViewState: AppViewState): boolean {
    const problems = appViewState.currentStorageProject?.filesystem?.problems;
    if (!problems) return false;
    return Object.values(problems).some(
        p => p.kind === 'unreadable_file' || p.kind === 'unlisted_folder',
    );
}

/**
 * Resolve the landing page for the currently attached project when no explicit
 * page ID was requested:
 *   1. `home_page_id`, if it exists in the domain store.
 *   2. An existing page in the project (deterministic path order).
 *   3. If empty and `createIfEmpty` is true, create a new home page.
 *
 * Self-heals `home_page_id` when falling back or creating a page, unless the
 * filesystem reports unreadable files or unlisted folders (so a temporarily
 * unreadable home page isn't un-homed or duplicated).
 */
export function resolveDefaultPageId(
    appViewState: AppViewState,
    { createIfEmpty = false }: { createIfEmpty?: boolean } = {},
): string | null {
    const projectState = appViewState.currentProjectState;
    if (!projectState) return null;

    const homePageId = projectState.home_page_id ?? null;
    if (homePageId && pamet.page(homePageId)) {
        return homePageId;
    }

    const canHealHome = !homePageId || !hasMissingReadProblems(appViewState);

    const existingPages = Array.from(pamet.pages());
    if (existingPages.length > 0) {
        existingPages.sort((a, b) =>
            (a.path || a.id).localeCompare(b.path || b.id),
        );
        const fallback = existingPages[0];
        if (canHealHome) {
            log.info(
                homePageId
                    ? `Home page ${homePageId} is missing; falling back to ${fallback.id}`
                    : `No home page set; using existing page ${fallback.id}`,
            );
            projectActions.setHomePage(appViewState, fallback.id);
        }
        return fallback.id;
    }

    if (createIfEmpty && canHealHome) {
        log.info(
            homePageId
                ? `Home page ${homePageId} is missing and project is empty; creating a home page`
                : 'No home page set. Creating a home page',
        );
        const page = projectActions.createNewPageWithHelpNote();
        projectActions.setHomePage(appViewState, page.id);
        return page.id;
    }

    return homePageId;
}

/** Delete a page, create home if last, then navigate. */
export async function deletePageAndNavigate(appViewState: AppViewState, page: Page): Promise<void> {
    projectActions.deletePageAndUpdateReferences(page);
    appActions.closeAppDialog(appViewState);

    const pageId = resolveDefaultPageId(appViewState, { createIfEmpty: true });
    await pamet.navigateTo(new PametRoute({
        userId: appViewState.userId,
        projectId: appViewState.currentProjectId ?? undefined,
        pageId: pageId ?? undefined,
    }));
}

/** Create a new page (with links) and navigate to it. */
export async function createPageAndNavigate(appViewState: AppViewState, name: string): Promise<void> {
    let page = projectActions.createNewPage(appViewState, name);
    await pamet.navigateTo(new PametRoute({
        userId: appViewState.userId,
        projectId: appViewState.currentProjectId ?? undefined,
        pageId: page.id,
    }));
}

/** Navigate to a project, resolving the best page. No auto-creation. */
export async function navigateToProject(projectId: string): Promise<void> {
    const appViewState = pamet.appViewState;
    const route = new PametRoute({
        userId: appViewState.userId,
        projectId,
    });
    await pamet.navigateTo(route);
}

/**
 * Startup procedure (both modes).
 * Ensures a project and page exist (creating defaults if needed), then navigates.
 */
export async function ensureProjectAndNavigate(): Promise<void> {
    const route = pamet.router.currentRoute();
    const appViewState = pamet.appViewState;

    // 1. Resolve project
    let projectId = route.projectId;

    // Validate that the route's project is tracked, fall through if not
    if (projectId && !appViewState.trackedProject(projectId)) {
        projectId = undefined;
    }

    if (!projectId) {
        const projects = pamet.trackedProjects();
        if (projects.length === 0) {
            log.info('No projects found. Creating a default one');
            const newProject = await createDefaultProject();
            projectId = newProject.id;
        } else {
            projectId = projects[0].id;
        }
    }

    // 2. Attach project
    await switchProject(projectId);
    if (!appViewState.currentProjectState) return;

    // 3. Resolve page (explicit route page, or default landing page)
    const pageId = route.pageId ?? resolveDefaultPageId(appViewState, { createIfEmpty: true });

    // 4. Build route and navigate
    const finalRoute = new PametRoute({
        userId: appViewState.userId,
        projectId,
        pageId: pageId ?? undefined,
    });
    // Preserve viewport from original route if targeting the same page
    if (route.pageId === pageId && route.viewportCenter) {
        finalRoute.viewportCenter = route.viewportCenter;
        finalRoute.viewportEyeHeight = route.viewportEyeHeight;
    }
    await pamet.navigateTo(finalRoute);
}


export async function deleteProjectAndSwitch(project: ProjectData) {
    // Remove the project from the config and storage, then
    // if removing the currently open project -
    // switch to another project (if none present - create a default one)
    log.info("Starting remove procedure for project", project);

    // Get projects, return error if the project is missing
    let projects = pamet.trackedProjects();
    if (!projects.find(p => p.id === project.id)) {
        throw new Error(`Project with ID ${project.id} not found`);
    }
    // Capture before detach/untracking: storage descriptors still need this config
    // to erase local data after all users of the project have been stopped.
    const storageConfig = pamet.projectStorageConfig(project.id);

    // Ask here, so that there's no chance another tab creates the default
    // project first, creating a conflict
    if (pamet.trackedProjects().length === 1) {
        alert('You\'re deleting the last project. A new one will be created.')
    }

    // If the project to be deleted is the currently open one - detach first
    // so that the FDS stops pushing commits before storage is torn down
    let deletingCurrentProject = pamet.appViewState.currentProjectId === project.id;
    if (deletingCurrentProject) {
        log.info("Detaching from current project before removal");
        await switchProject(null);
    }

    // Do the requested removal from config and storage
    log.info("Removing project from config and storage", project);
    appActions.updateSystemDialogState(pamet.appViewState, {
        title: 'Removing project...',
        taskProgress: -1,
    });

    try {
        // Remove from config which will signal the other tabs to unload the project
        pamet.removeTrackedProject(project.id);
        if (pamet.recentProjects().some(p => p.id === project.id)) {
            pamet.removeRecentProject(project.id);
        }

        // Erase local caches; each adapter erases only what it owns
        await pamet.storageService.removeProject(project.id, storageConfig);

        // If the current project is null (i.e. we've deleted the current project)
        // use the auto-assist to switch to the first project in the list
        // and create home page if needed, etc.
        if (deletingCurrentProject) {
            await ensureProjectAndNavigate();
        }

        log.info("Project removal procedure completed");
    } finally {
        appActions.updateSystemDialogState(pamet.appViewState, null);
    }
}


export async function createProject(newProject: PametProjectData): Promise<void> {
    log.info('Creating project', newProject.id);
    const projectUri = await pamet.storageService.createProject(
        newProject.id,
        pamet.projectStorageConfig(newProject.id),
    );
    pamet.saveProjectProperties(newProject);
    pamet.upsertTrackedProject({
        id: newProject.id,
        title: newProject.title,
        uri: projectUri,
    });
    pamet.setMostRecentProject({
        id: newProject.id,
        title: newProject.title,
        uri: projectUri,
    });
    log.info('Project created and added to config', newProject.id);
}

export async function createDefaultProject(): Promise<PametProjectData> {
    const newProject: PametProjectData = {
        ...defaultProjectSettings(),
        id: 'notebook',
        title: 'Notebook',
        description: 'Default project',
        created: timestamp(currentTime()),
    };
    await createProject(newProject);
    return newProject;
}

export async function restartStorageWorker(): Promise<void> {
    log.info('Restarting storage worker...');
    await pamet.storageService.restartStorageWorker();
}
