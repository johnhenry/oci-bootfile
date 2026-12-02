// The fields of an image's configuration that the writer uses. They are the OCI image configuration's `Entrypoint`, `Cmd`, `Env`, `WorkingDir` and `User`, with the first letter
// lower case. Nothing else of the configuration (exposed ports, volumes, labels, a health check, a stop signal) is read.
export interface ImageConfig {
  entrypoint?: string[] | undefined;
  cmd?: string[] | undefined;
  /** `KEY=value` strings. */
  env?: string[] | undefined;
  workingDir?: string | undefined;
  /** `user`, `uid`, `user:group` or `uid:gid`. */
  user?: string | undefined;
}
