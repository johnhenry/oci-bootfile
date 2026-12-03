// Read an image from disk: an OCI image layout directory (image-spec image-layout.md: `oci-layout`, `index.json`, `blobs/<alg>/<hex>`), or a tar archive as `docker save` and
// `podman save` write it (`manifest.json` naming a config file and layer files), or a tar archive of an OCI layout (`podman save --format oci-archive`, and `docker save` of recent
// versions, which writes both). The manifest and the configuration are read, the layers are flattened (see layers.ts) and the result is the walk and the config fields the writer needs.
import { createHash } from "node:crypto";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { FileHandle } from "node:fs/promises";
import type { ImageConfig } from "../config.ts";
import type { CpioEntry } from "../cpio.ts";
import { BootfileError } from "../errors.ts";
import { flattenLayers } from "./layers.ts";
import type { LayerSource } from "./layers.ts";
import { readTar } from "./tar.ts";

export interface ReadImageOptions {
  /** Which platform's manifest to take when the layout holds several (an OCI architecture name: "amd64", "arm64"). */
  architecture?: string;
}

export interface OciImage {
  /** The configuration's `architecture` ("amd64", "arm64"). */
  architecture: string | undefined;
  /** The image id: the digest of its configuration blob. */
  id: string;
  /** A name, when the archive or layout has one (a repository tag). */
  name: string | undefined;
  config: ImageConfig;
  /** The flat walk of the image's files. */
  files: CpioEntry[];
  /** Removes the temporary files made while reading. Call it when the disk has been written. */
  close(): Promise<void>;
}

/** Where named things of an image are: files of a directory, or members of a tar archive. */
interface Store {
  read(name: string): Promise<Uint8Array>;
  has(name: string): boolean;
  source(name: string): LayerSource;
  close(): Promise<void>;
}

const MAX_JSON = 64 * 1024 * 1024;
const dec = new TextDecoder();

async function dirStore(dir: string): Promise<Store> {
  const sizes = new Map<string, number>();
  const abs = (name: string): string => {
    if (name.split("/").includes("..")) throw new BootfileError("image_bad_path", `the image names the file ${JSON.stringify(name)}, which goes outside the layout.`);
    return join(dir, name);
  };
  const index = await stat(join(dir, "index.json")).catch(() => undefined);
  if (index?.isFile()) sizes.set("index.json", index.size);
  for (const alg of await readdir(join(dir, "blobs")).catch(() => [] as string[])) {
    for (const hex of await readdir(join(dir, "blobs", alg)).catch(() => [] as string[])) sizes.set(`blobs/${alg}/${hex}`, (await stat(join(dir, "blobs", alg, hex))).size);
  }
  return {
    async read(name) {
      const size = sizes.get(name);
      if (size === undefined) throw new BootfileError("image_missing", `the image layout has no file ${JSON.stringify(name)}.`);
      if (size > MAX_JSON) throw new BootfileError("image_too_big", `${name} is ${size} bytes; refusing to read it as a manifest or configuration.`);
      return new Uint8Array(await readFile(abs(name)));
    },
    has: (name) => sizes.has(name),
    source: (name) => ({ path: abs(name), offset: 0, length: sizes.get(name) ?? 0, label: name }),
    async close() {},
  };
}

async function tarStore(file: string): Promise<{ store: Store; names: Map<string, { offset: number; size: number }> }> {
  const fh: FileHandle = await open(file, "r");
  const names = new Map<string, { offset: number; size: number }>();
  try {
    for await (const e of readTar(fh)) {
      if (e.kind === "file") names.set(e.path.replace(/^\.\//, ""), { offset: e.dataOffset, size: e.size });
    }
  } catch (e) {
    await fh.close();
    throw e;
  }
  const get = (name: string): { offset: number; size: number } => {
    const m = names.get(name);
    if (!m) throw new BootfileError("image_missing", `the archive has no member ${JSON.stringify(name)}.`);
    return m;
  };
  return {
    names,
    store: {
      async read(name) {
        const m = get(name);
        if (m.size > MAX_JSON) throw new BootfileError("image_too_big", `${name} is ${m.size} bytes; refusing to read it as a manifest or configuration.`);
        const b = new Uint8Array(m.size);
        let got = 0;
        while (got < m.size) {
          const r = await fh.read(b, got, m.size - got, m.offset + got);
          if (r.bytesRead === 0) throw new BootfileError("tar_truncated", `the archive ends inside ${name}.`);
          got += r.bytesRead;
        }
        return b;
      },
      has: (name) => names.has(name),
      source(name) {
        const m = get(name);
        return { path: file, offset: m.offset, length: m.size, label: name };
      },
      close: () => fh.close(),
    },
  };
}

const json = <T>(b: Uint8Array, what: string): T => {
  try {
    return JSON.parse(dec.decode(b)) as T;
  } catch {
    throw new BootfileError("image_bad_json", `${what} is not valid JSON.`);
  }
};

const blobName = (digest: string): string => {
  const m = /^([a-z0-9]+):([a-f0-9]+)$/.exec(digest);
  if (!m) throw new BootfileError("image_bad_digest", `the digest ${JSON.stringify(digest)} is not of the form algorithm:hex.`);
  return `blobs/${m[1]}/${m[2]}`;
};

function checkDigest(digest: string, bytes: Uint8Array, what: string): void {
  const m = /^sha256:([a-f0-9]{64})$/.exec(digest);
  if (!m) return; // other algorithms are not checked
  if (createHash("sha256").update(bytes).digest("hex") !== m[1]) throw new BootfileError("image_bad_digest", `${what} does not match its digest ${digest}: the image is damaged.`);
}

interface Descriptor { mediaType?: string; digest: string; size?: number; platform?: { architecture?: string; os?: string }; annotations?: Record<string, string>; urls?: string[] }
interface OciManifest { config: Descriptor; layers: Descriptor[]; mediaType?: string }
interface OciIndex { manifests: Descriptor[] }
interface OciConfig { architecture?: string; os?: string; config?: { Entrypoint?: string[] | null; Cmd?: string[] | null; Env?: string[] | null; WorkingDir?: string; User?: string; Volumes?: Record<string, unknown> | null } }

const isIndex = (d: Descriptor, doc: unknown): boolean =>
  /\.(index\.v1|manifest\.list\.v2)\+json$/.test(d.mediaType ?? "") || (Array.isArray((doc as OciIndex).manifests) && (doc as OciManifest).layers === undefined);

/** Find the image manifest: through nested indexes, taking the one for `architecture` when there are several. */
async function resolveManifest(store: Store, desc: Descriptor, arch: string | undefined, depth = 0): Promise<{ manifest: OciManifest; digest: string; name?: string }> {
  if (depth > 4) throw new BootfileError("image_bad_json", "image indexes are nested too deeply.");
  const bytes = await store.read(blobName(desc.digest));
  checkDigest(desc.digest, bytes, `the blob ${desc.digest}`);
  const doc = json<OciManifest | OciIndex>(bytes, `the blob ${desc.digest}`);
  if (!isIndex(desc, doc)) return { manifest: doc as OciManifest, digest: desc.digest };
  const list = (doc as OciIndex).manifests.filter((m) => !m.platform || !m.platform.os || m.platform.os === "linux");
  const pick = arch ? list.filter((m) => !m.platform?.architecture || m.platform.architecture === arch) : list;
  if (pick.length === 0) throw new BootfileError("image_no_platform", `the image has no manifest for ${arch ?? "linux"}; it has: ${list.map((m) => m.platform?.architecture ?? "?").join(", ") || "none"}.`);
  if (pick.length > 1) throw new BootfileError("image_ambiguous", `the image has ${pick.length} manifests (${pick.map((m) => `${m.platform?.os ?? "?"}/${m.platform?.architecture ?? "?"}`).join(", ")}); say which architecture to use.`);
  return resolveManifest(store, pick[0]!, arch, depth + 1);
}

function layersOf(store: Store, manifest: OciManifest, digestNames: boolean): LayerSource[] {
  return manifest.layers.map((l, i) => {
    if (l.urls && l.urls.length > 0 && !digestNames) throw new BootfileError("image_foreign_layer", `layer ${i + 1} is a foreign layer (it is fetched from a URL); only layers inside the image are read.`);
    if (/\+zstd$/.test(l.mediaType ?? "")) throw new BootfileError("layer_zstd", `layer ${i + 1} is compressed with zstd (${l.mediaType}), which this version does not read. Make the image with gzip layers.`);
    const name = blobName(l.digest);
    if (!store.has(name)) throw new BootfileError("image_missing", `the layer ${l.digest} is not in the image (a foreign or removed layer?).`);
    return { ...store.source(name), label: `layer ${i + 1} (${l.digest.slice(0, 19)}...)` };
  });
}

function toConfig(c: OciConfig): { config: ImageConfig; architecture: string | undefined } {
  if (c.os !== undefined && c.os !== "linux") throw new BootfileError("image_not_linux", `the image is for the operating system "${c.os}"; only linux images boot.`);
  const k = c.config ?? {};
  return {
    architecture: c.architecture,
    config: { entrypoint: k.Entrypoint ?? undefined, cmd: k.Cmd ?? undefined, env: k.Env ?? undefined, workingDir: k.WorkingDir || undefined, user: k.User || undefined, volumes: k.Volumes ? Object.keys(k.Volumes) : undefined },
  };
}

/**
 * Read the image at `path` (a directory: OCI image layout; a file: a `docker save`, `podman save` or OCI archive tar). The layers are flattened into `files`.
 * With several platforms in one layout, `options.architecture` says which.
 */
export async function readImage(path: string, options: ReadImageOptions = {}): Promise<OciImage> {
  const st = await stat(path).catch(() => undefined);
  if (!st) throw new BootfileError("image_missing", `there is no image at ${path}.`);
  let store: Store;
  let tarNames: Map<string, { offset: number; size: number }> | undefined;
  if (st.isDirectory()) {
    store = await dirStore(path);
  } else {
    const t = await tarStore(path);
    store = t.store;
    tarNames = t.names;
  }
  try {
    let manifest: OciManifest;
    let configName: string;
    let configDigest: string;
    let name: string | undefined;
    let layers: LayerSource[];
    if (tarNames?.has("manifest.json") && !(options.architecture && tarNames.has("index.json"))) {
      // docker save / podman save: a list of images, each with a config file and layer files
      const list = json<{ Config: string; RepoTags?: string[] | null; Layers: string[] }[]>(await store.read("manifest.json"), "manifest.json");
      if (!Array.isArray(list) || list.length === 0) throw new BootfileError("image_bad_json", "manifest.json lists no image.");
      if (list.length > 1) throw new BootfileError("image_ambiguous", `the archive holds ${list.length} images; this version reads an archive of one.`);
      const m = list[0]!;
      configName = m.Config;
      name = m.RepoTags?.[0] ?? undefined;
      const cbytes = await store.read(configName);
      configDigest = "sha256:" + createHash("sha256").update(cbytes).digest("hex");
      layers = m.Layers.map((n, i) => ({ ...store.source(n), label: `layer ${i + 1} (${n.slice(0, 40)})` }));
      manifest = { config: { digest: configDigest }, layers: [] };
    } else {
      if (!store.has("index.json")) throw new BootfileError("image_unknown_format", `${path} is not an OCI image layout (no index.json) or a docker/podman image archive (no manifest.json).`);
      const index = json<OciIndex>(await store.read("index.json"), "index.json");
      if (!Array.isArray(index.manifests) || index.manifests.length === 0) throw new BootfileError("image_bad_json", "index.json lists no manifest.");
      const wanted = options.architecture;
      const pickFrom = index.manifests;
      const top = pickFrom.length === 1 ? pickFrom[0]! : (() => {
        const withArch = wanted ? pickFrom.filter((m) => !m.platform?.architecture || m.platform.architecture === wanted) : pickFrom;
        if (withArch.length === 1) return withArch[0]!;
        throw new BootfileError("image_ambiguous", `index.json lists ${pickFrom.length} images; say which architecture to use (${pickFrom.map((m) => m.platform?.architecture ?? m.annotations?.["org.opencontainers.image.ref.name"] ?? m.digest.slice(0, 19)).join(", ")}).`);
      })();
      name = top.annotations?.["org.opencontainers.image.ref.name"] ?? top.annotations?.["io.containerd.image.name"];
      const r = await resolveManifest(store, top, wanted);
      manifest = r.manifest;
      configDigest = manifest.config.digest;
      configName = blobName(configDigest);
      layers = layersOf(store, manifest, false);
    }
    const cbytes = await store.read(configName);
    if (manifest.config.digest.startsWith("sha256:")) checkDigest(manifest.config.digest, cbytes, "the image configuration");
    const parsed = toConfig(json<OciConfig>(cbytes, "the image configuration"));
    const flat = await flattenLayers(layers);
    return {
      architecture: parsed.architecture,
      id: configDigest,
      name,
      config: parsed.config,
      files: flat.files,
      async close() {
        await flat.close();
        await store.close();
      },
    };
  } catch (e) {
    await store.close();
    throw e;
  }
}
