import { registerExtension } from "@/extensions/registry";
import { drawioExtension } from "@/extensions/drawio";

export function registerExtensions(): void {
    registerExtension(drawioExtension);
}
