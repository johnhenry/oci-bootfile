// Node-only parts: reading an OCI image layout or a saved image archive into a walk of files.
export { readImage } from "./oci.ts";
export type { OciImage, ReadImageOptions } from "./oci.ts";
export { flattenLayers } from "./layers.ts";
export type { FlatLayers, LayerSource } from "./layers.ts";
export { readTar } from "./tar.ts";
export type { TarEntry, TarKind } from "./tar.ts";
export { readModuleDir } from "./modules.ts";
