import { getLogger } from 'sivkit/logging';

// Pure model entity imports that activate @entityType decorators.
// Kept strictly free of views/ and facade.ts so SharedWorkers can call this safely.
import { CardNote } from "@/model/CardNote";
import { OtherPageListNote } from "@/model/OtherPageListNote";
import { ScriptNote } from "@/model/ScriptNote";
import { DrawioNote } from "@/extensions/drawio/DrawioNote";
import { Page } from "@/model/Page";
import { Arrow } from "@/model/Arrow";

const log = getLogger('entityRegistration');

/**
 * Registers all pure model entity classes so entity deserialization works in
 * both the main thread and SharedWorker contexts without bundling views/.
 */
export function registerModelEntities(): void {
    const entityClasses = [
        CardNote, OtherPageListNote, ScriptNote, DrawioNote,
        Page, Arrow,
    ];

    log.info('Registered model entity classes:', entityClasses.map(cls => cls.name));
}

/** Backwards-compatible alias used by workers and tests. */
export function registerEntityClasses(): void {
    registerModelEntities();
}
