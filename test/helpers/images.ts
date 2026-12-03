// Images on disk for the tests, written from the OCI image layout and the docker archive descriptions: a layout directory, a saved archive, an archive of a layout.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildTar } from "./tar.ts";
import type { BuildEntry } from "./tar.ts";
import { gzipSync } from "node:zlib";

export interface TestImage {
  /** Each layer's entries, base first. */
  layers: BuildEntry[][];
  /** Layers stored without compression (by index). */
  plain?: number[];
  architecture?: string;
  os?: string;
  config?: { Entrypoint?: string[]; Cmd?: string[]; Env?: string[]; WorkingDir?: string; User?: string; Volumes?: Record<string, object> | null };
  name?: string;
}

const hex = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
const text = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

export interface Built {
  /** Every blob by digest. */
  blobs: Map<string, Uint8Array>;
  manifestDigest: string;
  configDigest: string;
  layerDigests: string[];
  layerTars: Uint8Array[];
  manifest: Uint8Array;
  config: Uint8Array;
}

export function build(img: TestImage): Built {
  const blobs = new Map<string, Uint8Array>();
  const layerTars: Uint8Array[] = [];
  const layerDescs = img.layers.map((entries, i) => {
    const tar = buildTar(entries);
    layerTars.push(tar);
    const bytes = img.plain?.includes(i) ? tar : gzipSync(tar);
    const digest = "sha256:" + hex(bytes);
    blobs.set(digest, bytes);
    return { mediaType: img.plain?.includes(i) ? "application/vnd.oci.image.layer.v1.tar" : "application/vnd.oci.image.layer.v1.tar+gzip", digest, size: bytes.length };
  });
  const config = text({ architecture: img.architecture ?? "amd64", os: img.os ?? "linux", config: img.config ?? {}, rootfs: { type: "layers", diff_ids: [] } });
  const configDigest = "sha256:" + hex(config);
  blobs.set(configDigest, config);
  const manifest = text({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: configDigest, size: config.length }, layers: layerDescs });
  const manifestDigest = "sha256:" + hex(manifest);
  blobs.set(manifestDigest, manifest);
  return { blobs, manifestDigest, configDigest, layerDigests: layerDescs.map((l) => l.digest), layerTars, manifest, config };
}

const blobPath = (digest: string): string => "blobs/" + digest.replace(":", "/");

/** The members of an OCI layout for these images: `oci-layout`, `index.json` (one descriptor per image, with the platform when `platforms` is true) and every blob. */
export function layoutFiles(images: TestImage[], platforms = false): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  files.set("oci-layout", text({ imageLayoutVersion: "1.0.0" }));
  const manifests = images.map((img) => {
    const b = build(img);
    for (const [d, bytes] of b.blobs) files.set(blobPath(d), bytes);
    return {
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      digest: b.manifestDigest,
      size: b.manifest.length,
      ...(platforms ? { platform: { os: "linux", architecture: img.architecture ?? "amd64" } } : {}),
      ...(img.name ? { annotations: { "org.opencontainers.image.ref.name": img.name } } : {}),
    };
  });
  files.set("index.json", text({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests }));
  return files;
}

export function writeLayoutDir(dir: string, files: Map<string, Uint8Array>): void {
  for (const [name, bytes] of files) {
    const p = join(dir, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, bytes);
  }
}

/** A tar archive of files by name. */
export function archiveOf(files: Map<string, Uint8Array>): Uint8Array {
  return buildTar([...files].map(([path, data]) => ({ path, type: "file" as const, data })));
}

/** What `docker save` and `podman save` write: manifest.json, the config as <hex>.json, and each layer as <id>/layer.tar. */
export function dockerSaveFiles(img: TestImage): Map<string, Uint8Array> {
  const b = build(img);
  const files = new Map<string, Uint8Array>();
  const configName = hex(b.config) + ".json";
  files.set(configName, b.config);
  const names = b.layerTars.map((tar, i) => {
    const name = `${hex(tar).slice(0, 32)}/layer.tar`;
    files.set(name, img.plain?.includes(i) ? tar : gzipSync(tar));
    return name;
  });
  files.set("manifest.json", text([{ Config: configName, RepoTags: img.name ? [img.name] : null, Layers: names }]));
  return files;
}
