import { jest } from '@jest/globals';
import { DesktopStorageAddon, readHttpErrorDetail } from '@/storage/DesktopStorageAddon';
import type { ProjectStorageManager } from 'sivkit/storage/management/ProjectStorageManager';

function makeResponse(body: string, init: { status: number; statusText?: string }): Response {
    return {
        ok: init.status >= 200 && init.status < 300,
        status: init.status,
        statusText: init.statusText ?? '',
        text: async () => body,
    } as unknown as Response;
}

function makePsm(projectUri = 'file:///sync/projects/misli'): ProjectStorageManager {
    return {
        projectUri,
        config: {
            projectId: 'misli',
            remoteStore: {
                name: 'RestSyncedStore',
                args: {
                    projectId: 'misli',
                    baseUrl: 'http://127.0.0.1:11352',
                    auth: { type: 'Bearer', token: 'test-token' },
                },
            },
        },
    } as unknown as ProjectStorageManager;
}

describe('readHttpErrorDetail', () => {
    test('extracts FastAPI string detail', async () => {
        const res = makeResponse(
            JSON.stringify({ detail: 'Project folder /sync/projects/misli exceeds the walk budget of 50000 filesystem entries' }),
            { status: 422, statusText: 'Unprocessable Content' },
        );
        await expect(readHttpErrorDetail(res)).resolves.toBe(
            'Project folder /sync/projects/misli exceeds the walk budget of 50000 filesystem entries',
        );
    });

    test('extracts FastAPI structured detail.message', async () => {
        const res = makeResponse(
            JSON.stringify({ detail: { code: 'rejected', message: 'Invalid project path' } }),
            { status: 400 },
        );
        await expect(readHttpErrorDetail(res)).resolves.toBe('Invalid project path');
    });

    test('extracts FastAPI validation error list messages', async () => {
        const res = makeResponse(
            JSON.stringify({ detail: [{ msg: 'Field required' }, { msg: 'Invalid URI' }] }),
            { status: 422 },
        );
        await expect(readHttpErrorDetail(res)).resolves.toBe('Field required; Invalid URI');
    });

    test('returns plain text body and skips HTML error pages', async () => {
        await expect(readHttpErrorDetail(makeResponse('Plain failure', { status: 500 }))).resolves.toBe('Plain failure');
        await expect(readHttpErrorDetail(makeResponse('<html><body>502 Bad Gateway</body></html>', { status: 502 }))).resolves.toBeNull();
        await expect(readHttpErrorDetail(makeResponse('', { status: 500 }))).resolves.toBeNull();
    });
});

describe('DesktopStorageAddon.onProjectLoading', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    test('throws the server detail message when bridge setup returns 422', async () => {
        const detail = 'Project folder /sync/projects/misli exceeds the walk budget of 50000 filesystem entries';
        globalThis.fetch = jest.fn(async () => makeResponse(
            JSON.stringify({ detail }),
            { status: 422, statusText: 'Unprocessable Content' },
        )) as unknown as typeof fetch;

        const addon = new DesktopStorageAddon(makePsm());
        await expect(addon.onProjectLoading()).rejects.toThrow(detail);
    });

    test('falls back to HTTP status when error response has no usable detail', async () => {
        globalThis.fetch = jest.fn(async () => makeResponse(
            '',
            { status: 500, statusText: 'Internal Server Error' },
        )) as unknown as typeof fetch;

        const addon = new DesktopStorageAddon(makePsm());
        await expect(addon.onProjectLoading()).rejects.toThrow(
            'Failed to setup bridge (500 Internal Server Error)',
        );
    });
});
