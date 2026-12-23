import type { WorkspaceIndex } from "../../workspaceIndex";
import type { RslImportNames } from "./importChange";

/** Больше связанных советов — перебор их наборов стоит дороже совета. */
const MAX_RELATED = 6;

/**
 * Советы убрать Import из одного файла, верные в любом составе.
 *
 * Лампочка убирает один Import, команда — все сразу, а агент — сколько решит.
 * Совет, посчитанный «после предыдущих», один без них подменял процедуру:
 * второй Import отодвигал её дальше одноимённой, которую убирал первый.
 */
export class RslImportRemovals {
    private readonly accepted: Array<{
        key: string;
        closure: ReadonlySet<string>;
    }> = [];

    constructor(
        private readonly index: WorkspaceIndex,
        private readonly names: RslImportNames,
        /** Изменится ли что-нибудь, если Import останутся такие. */
        private readonly breaks: (left: RslImportNames) => boolean
    ) {}

    /** Принимает совет, если он верен при любом наборе уже принятых. */
    accept(key: string, closure: ReadonlySet<string>): boolean {
        if (this.breaks(this.without([key]))) {
            return false;
        }

        const related = this.relatedTo(closure);

        if (related.length > MAX_RELATED) {
            return false;
        }

        for (let set = 1; set < 1 << related.length; set++) {
            if (this.breaks(this.without([
                key, ...related.filter((_, at) => set & 1 << at)
            ]))) {
                return false;
            }
        }

        this.accepted.push({ key, closure });

        return true;
    }

    private without(keys: readonly string[]): RslImportNames {
        const left = new Map(this.names);

        keys.forEach(key => left.delete(key));

        return left;
    }

    /**
     * Принятые, что ведут к объявлениям тех же имён.
     *
     * Удаление двигает только модули своей цепочки, поэтому остальные на
     * выбор между одноимёнными не влияют, и перебирать их незачем.
     */
    private relatedTo(closure: ReadonlySet<string>): string[] {
        if (this.accepted.length === 0) {
            return [];
        }

        const { projectExports } = this.index;
        const owners = new Set<string>();

        for (const uri of closure) {
            for (const name of projectExports.of(uri)) {
                const all = projectExports.who(name);

                if (all.size > 1) {
                    all.forEach(owner => owners.add(owner));
                }
            }
        }

        return this.accepted
            .filter(item => [...item.closure].some(uri => owners.has(uri)))
            .map(item => item.key);
    }
}
