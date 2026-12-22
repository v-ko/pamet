import { jest } from '@jest/globals';
import { resolveDefaultPageId } from '@/procedures/app';
import { pamet } from '@/app/facade';
import { projectActions } from '@/actions/project';
import { AppViewState } from '@/views/AppViewState';
import { defaultProjectSettings } from '@/model/Project';
import { Page } from '@/model/Page';
import type { ProjectProblem } from '@/model/config/ServiceState';

function makeAppViewState(
    homePageId: string | undefined,
    problems: Record<string, ProjectProblem> = {},
): AppViewState {
    const state = new AppViewState({ userId: 'local' });
    state.currentProjectId = 'proj-1';
    state.currentProjectState = {
        ...defaultProjectSettings(),
        id: 'proj-1',
        title: 'Test Project',
        description: '',
        created: '',
        home_page_id: homePageId,
    };
    state.storageState.service.activeProjectId = 'proj-1';
    state.storageState.projects = {
        'proj-1': {
            id: 'project-storage-state-proj-1',
            parent_id: '',
            project_id: 'proj-1',
            phase: 'open',
            filesystem: { saving: false, errors: {}, problems },
            backup: null,
        },
    };
    return state;
}

function makePage(id: string, path: string): Page {
    return new Page({ id, parent_id: '', path, created: '', modified: '' });
}

describe('resolveDefaultPageId', () => {
    let pagesMap: Map<string, Page>;
    let setHomePageSpy: jest.SpiedFunction<typeof projectActions.setHomePage>;
    let createHomeSpy: jest.SpiedFunction<typeof projectActions.createNewPageWithHelpNote>;

    beforeEach(() => {
        pagesMap = new Map();
        jest.spyOn(pamet, 'page').mockImplementation((id: string) => pagesMap.get(id));
        jest.spyOn(pamet, 'pages').mockImplementation(function* () {
            yield* pagesMap.values();
        });
        setHomePageSpy = jest.spyOn(projectActions, 'setHomePage').mockImplementation(() => {});
        createHomeSpy = jest.spyOn(projectActions, 'createNewPageWithHelpNote').mockImplementation(() => {
            const p = makePage('p-created', 'Home.canvas.html');
            pagesMap.set(p.id, p);
            return p;
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('returns home_page_id when it exists in the store', () => {
        pagesMap.set('p-home', makePage('p-home', 'Home.canvas.html'));
        const state = makeAppViewState('p-home');

        expect(resolveDefaultPageId(state, { createIfEmpty: true })).toBe('p-home');
        expect(setHomePageSpy).not.toHaveBeenCalled();
        expect(createHomeSpy).not.toHaveBeenCalled();
    });

    test('falls back to existing page in path order and heals stale home_page_id', () => {
        pagesMap.set('p-b', makePage('p-b', 'b.canvas.html'));
        pagesMap.set('p-a', makePage('p-a', 'a.canvas.html'));
        const state = makeAppViewState('stale-id');

        expect(resolveDefaultPageId(state, { createIfEmpty: true })).toBe('p-a');
        expect(setHomePageSpy).toHaveBeenCalledWith(state, 'p-a');
        expect(createHomeSpy).not.toHaveBeenCalled();
    });

    test('uses existing page when home_page_id is unset instead of creating a new one', () => {
        pagesMap.set('p-1', makePage('p-1', 'Notes.canvas.html'));
        const state = makeAppViewState(undefined);

        expect(resolveDefaultPageId(state, { createIfEmpty: true })).toBe('p-1');
        expect(setHomePageSpy).toHaveBeenCalledWith(state, 'p-1');
        expect(createHomeSpy).not.toHaveBeenCalled();
    });

    test('creates a home page when project is empty and home_page_id is stale or null', () => {
        const state = makeAppViewState('stale-id');

        expect(resolveDefaultPageId(state, { createIfEmpty: true })).toBe('p-created');
        expect(createHomeSpy).toHaveBeenCalledTimes(1);
        expect(setHomePageSpy).toHaveBeenCalledWith(state, 'p-created');
    });

    test('does not overwrite stale home_page_id when unreadable_file problem exists', () => {
        pagesMap.set('p-other', makePage('p-other', 'Other.canvas.html'));
        const state = makeAppViewState('p-broken', {
            'Home.canvas.html': {
                kind: 'unreadable_file',
                path: 'Home.canvas.html',
                reason: 'Invalid JSON',
            },
        });

        expect(resolveDefaultPageId(state, { createIfEmpty: true })).toBe('p-other');
        expect(setHomePageSpy).not.toHaveBeenCalled();
    });

    test('does not create duplicate home page when empty due to unreadable_file problem', () => {
        const state = makeAppViewState('p-broken', {
            'Home.canvas.html': {
                kind: 'unreadable_file',
                path: 'Home.canvas.html',
                reason: 'Invalid JSON',
            },
        });

        expect(resolveDefaultPageId(state, { createIfEmpty: true })).toBe('p-broken');
        expect(createHomeSpy).not.toHaveBeenCalled();
        expect(setHomePageSpy).not.toHaveBeenCalled();
    });
});
