// From an image's configuration to what runs at power on: the command to run (Entrypoint then Cmd), its environment, working directory and user, written either as
// a shell script for the init helper (busybox) or, when no helper is supplied, as the kernel command line that makes the image's own program the init process.
//
// QUOTING is the part that must not be wrong: an environment value or an argument can hold spaces, quotes, newlines, `$`, backticks and `;`, and has to reach the program unchanged.
// In the script every word is one single-quoted string (nothing inside single quotes is special to a POSIX shell; a single quote itself is written `'\''`), and the program is started
// as `env -i 'KEY=value' ... 'program' 'arg' ...`, so no value is ever read by the shell as syntax and no key is ever `export`ed through a parser. On the kernel command line (no helper)
// only what the kernel's own parser can carry is accepted and the rest is refused in words: its words are split at spaces and tabs, a word may be wrapped in double quotes, and there is
// no way to write a double quote, a newline or an empty word inside one.
import type { ImageConfig } from "./config.ts";
import { BootfileError } from "./errors.ts";

export interface ResolvedUser { uid: number; gid: number; groups: number[]; home: string | undefined }

export interface RunSpec {
  /** Program and arguments (Entrypoint then Cmd, or the caller's command). */
  argv: string[];
  /** KEY, value, in the order the container would see them (the image's `Env`, plus the few defaults a container runtime adds). */
  env: [string, string][];
  workingDir: string;
  user: ResolvedUser;
  /** The names of the variables the image itself set (the others in `env` are defaults added here). */
  fromImage: string[];
}

// ---------- users ----------

function passwdRows(text: string | undefined): string[][] {
  return (text ?? "").split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(":"));
}

const isNum = (s: string): boolean => /^[0-9]+$/.test(s);

/**
 * The image config's `User` (empty, `uid`, `uid:gid`, `name`, `name:group`, `uid:group`, `name:gid`) resolved against the image's own /etc/passwd and /etc/group, the way a container
 * runtime does it. A name that is not in the files is refused (it cannot be resolved on a machine that has nothing but these files); a numeric id with no entry is taken as it is.
 */
export function resolveUser(spec: string | undefined, passwd: string | undefined, group: string | undefined): ResolvedUser {
  const pw = passwdRows(passwd);
  const gr = passwdRows(group);
  const s = (spec ?? "").trim();
  const [u, g] = s === "" ? ["", undefined] : s.includes(":") ? [s.slice(0, s.indexOf(":")), s.slice(s.indexOf(":") + 1)] : [s, undefined];
  let uid: number | undefined;
  let name: string | undefined;
  let primary: number | undefined;
  let home: string | undefined;
  if (u === "") uid = 0;
  else if (isNum(u)) uid = Number(u);
  else name = u;
  const found = uid !== undefined ? pw.find((r) => isNum(r[2] ?? "") && Number(r[2]) === uid) : pw.find((r) => r[0] === name);
  if (uid === undefined) {
    if (!found) throw new BootfileError("user_not_found", `the image runs as the user "${name}" but its /etc/passwd has no such user, and nothing on the disk could look it up. Give the numeric id in the image's User (uid:gid) or change the user.`);
    uid = Number(found[2]);
  }
  if (found) {
    name = found[0];
    if (isNum(found[3] ?? "")) primary = Number(found[3]);
    home = found[5] || undefined;
  }
  let gid: number;
  if (g !== undefined && g !== "") {
    if (isNum(g)) gid = Number(g);
    else {
      const r = gr.find((x) => x[0] === g);
      if (!r) throw new BootfileError("user_not_found", `the image runs as group "${g}" but its /etc/group has no such group. Give the numeric id (User "uid:gid") or change the group.`);
      gid = Number(r[2]);
    }
  } else gid = primary ?? 0;
  const groups: number[] = [];
  if (name !== undefined && (g === undefined || g === "")) {
    for (const r of gr) if ((r[3] ?? "").split(",").includes(name) && isNum(r[2] ?? "") && Number(r[2]) !== gid) groups.push(Number(r[2]));
  }
  return { uid, gid, groups, home };
}

// ---------- the command ----------

export interface CommandOptions {
  /** Replaces the image's Entrypoint and Cmd. */
  command?: string[];
  hostname: string;
  /** The text of the image's /etc/passwd and /etc/group, when it has them. */
  passwd?: string | undefined;
  group?: string | undefined;
}

export const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export function runSpecOf(config: ImageConfig, o: CommandOptions): RunSpec {
  const argv = o.command ?? [...(config.entrypoint ?? []), ...(config.cmd ?? [])];
  if (argv.length === 0) {
    throw new BootfileError("no_command", "the image has no Entrypoint and no Cmd, so there is nothing to run at power on. Give a command (the `command` option), or use an image that has one.");
  }
  for (const a of argv) {
    if (a.includes("\0")) throw new BootfileError("bad_argument", "an argument of the command contains a NUL byte, which no program can be given.");
  }
  const env = new Map<string, string>();
  for (const kv of config.env ?? []) {
    const i = kv.indexOf("=");
    if (i < 1) throw new BootfileError("bad_env", `the environment entry ${JSON.stringify(kv.slice(0, 40))} has no name before its "=": the image's Env must be KEY=value.`);
    const k = kv.slice(0, i);
    const v = kv.slice(i + 1);
    if (k.includes("\0") || v.includes("\0")) throw new BootfileError("bad_env", `the environment entry ${JSON.stringify(k)} contains a NUL byte, which a process environment cannot hold.`);
    env.set(k, v);
  }
  const user = resolveUser(config.user, o.passwd, o.group);
  const fromImage = [...env.keys()];
  if (!env.has("PATH")) env.set("PATH", DEFAULT_PATH);
  if (!env.has("HOME")) env.set("HOME", user.home ?? (user.uid === 0 ? "/root" : "/"));
  if (!env.has("TERM")) env.set("TERM", "linux");
  if (!env.has("HOSTNAME")) env.set("HOSTNAME", o.hostname);
  return { argv, env: [...env], workingDir: config.workingDir || "/", user, fromImage };
}

/** The program as an absolute path: itself when it has a slash, else the first directory of PATH that has it. `has` says whether a path exists in the image. */
export function resolveProgram(spec: RunSpec, has: (absPath: string) => boolean): string {
  const p = spec.argv[0]!;
  if (p.includes("/")) {
    const abs = p.startsWith("/") ? p : (spec.workingDir === "/" ? "" : spec.workingDir) + "/" + p.replace(/^\.\//, "");
    if (!has(abs)) throw new BootfileError("program_missing", `the image's command starts "${p}" but there is no such file in the image (looked for ${abs}).`);
    return abs;
  }
  const path = spec.env.find(([k]) => k === "PATH")?.[1] ?? DEFAULT_PATH;
  for (const d of path.split(":")) {
    const abs = (d === "" ? "" : d.replace(/\/+$/, "")) + "/" + p;
    if (d.startsWith("/") && has(abs)) return abs;
  }
  throw new BootfileError("program_missing", `the image's command starts "${p}" and no directory of its PATH (${path}) has a file of that name.`);
}

// ---------- shell words ----------

/** One POSIX shell word that stands for exactly `s`: single quotes around it, each single quote inside written as `'\''`. */
export function shQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** The user name the script adds to /etc/passwd for a command that runs as someone other than root (see `renderLaunch`). */
export const RUN_USER = "bootfile-run";
/** `/.bootfile/sh`: a link to busybox, so that `su -s` has a shell it can name. */
export const HELPER_SH = "/.bootfile/sh";

/**
 * The line that starts the program: optional wrapper, optional user switch, `env -i` with every variable, the program and its arguments, every word quoted.
 * `bb` is how the script names busybox (`$bb`), `tty` is the (possibly empty) wrapper that gives the program a controlling terminal.
 *
 * A user other than root is reached with busybox's `su`, because the Debian build of busybox has no `chpst` or `setuidgid`: `su -s /.bootfile/sh bootfile-run -c 'exec ...'`.
 * `su` looks the user up by name, so the script first adds a line for it to /etc/passwd (see `renderInitScript`). Supplementary groups are not applied.
 */
export function renderLaunch(spec: RunSpec, vars: { bb: string; tty: string }): string {
  const words: string[] = [];
  if (vars.tty) words.push(vars.tty);
  const u = spec.user;
  const inner: string[] = [`${HELPER_DIR}/busybox env -i`];
  for (const [k, v] of spec.env) inner.push(shQuote(`${k}=${v}`));
  for (const a of spec.argv) inner.push(shQuote(a));
  if (u.uid !== 0 || u.gid !== 0) {
    words.push(`${vars.bb} su -s ${HELPER_SH} ${RUN_USER} -c ${shQuote("exec " + inner.join(" "))}`);
  } else {
    words.push(`${vars.bb} env -i`, ...inner.slice(1));
  }
  return words.join(" ");
}

export type ExitAction = "ask" | "shell" | "poweroff";
export type NetworkMode = "dhcp" | "none";

/** What the init script does about kernel modules (see modules.ts, which works it out from a kernel's module directory). */
export interface ModuleScript {
  /** Where the modules are in the initramfs: /lib/modules/<release>. */
  dir: string;
  /** Names to load at once, in this order (a name's dependencies come first, through `chains`). */
  load: string[];
  /** For each name: its `.ko` files relative to `dir`, dependencies first, the module last. */
  chains: [string, string[]][];
  /** Names to load when a device whose modalias matches one of the shell patterns is present. */
  autoload: { name: string; patterns: string[] }[];
}

/** The data partition and the paths that live on it (see `renderDataMount`). */
export interface DataScript {
  /** Absolute paths inside the image that are bind-mounted from the data partition: the image's `Volumes` and the ones the caller named. Parents come before what is under them. */
  volumes: string[];
  /** When the data partition cannot be found or mounted: true stops the command from starting (it would write to RAM and lose it), false starts it anyway. */
  required: boolean;
  /** Seconds to wait for the partition to appear (a USB stick takes a moment). */
  waitSeconds: number;
}

/** Where the data partition is mounted in the running system. */
export const DATA_MOUNT = "/.bootfile/data";

export interface ScriptOptions {
  hostname: string;
  network: NetworkMode;
  onExit: ExitAction;
  /** Seconds the "press s for a shell" question waits before the machine powers off. */
  askSeconds: number;
  /** Kernel modules to load before the network is brought up. */
  modules?: ModuleScript | undefined;
  /** A data partition to find, mount (formatting it on first use) and bind the volumes from. */
  data?: DataScript | undefined;
}

/**
 * The part of the init script that finds the data partition, makes it usable and binds the volume paths onto it.
 *
 *  - FIND: the partition whose GPT name is `bootfile-data` (the kernel shows it as `PARTNAME=` in `/sys/class/block/<dev>/uevent`), or the device named by `bootfile.data=<device>` on the kernel
 *    command line. It is waited for up to `waitSeconds`, loading more modules by hardware while it does (a USB stick appears late).
 *  - MOUNT or FORMAT: an existing ext2/ext4 file system is mounted as it is. If that fails and the first 1 MiB of the partition is all zero bytes (as the file leaves it), `mke2fs` makes
 *    an ext2 file system on it, once. If it fails and the partition is NOT empty, nothing is written: the partition may hold something that matters.
 *  - BIND: for each volume path, `<data>/volumes<path>` is made if it is not there yet (a copy of the image's own directory at that path, owner, mode and all, so the first boot starts
 *    from what the image ships; an empty directory if the image has none), by copying to a scratch name and renaming, so that a power cut leaves no half copy; then it is bind-mounted over the path.
 * `root` is a prefix for every path the block touches; it is empty on the machine and a scratch directory in the tests.
 */
export function renderDataMount(d: DataScript, root = ""): string[] {
  const data = `${root}${DATA_MOUNT}`;
  const L: string[] = [
    `DATA=${shQuote(data)}`,
    "data_ok=0",
    "data_dev=",
    "forced=",
    `for w in $($bb cat ${root}/proc/cmdline); do case "$w" in bootfile.data=*) forced=\${w#bootfile.data=};; esac; done`,
    "find_data() {",
    `  for u in ${root}/sys/class/block/*/uevent; do`,
    '    [ -r "$u" ] || continue',
    "    pn=; dn=",
    '    while read -r l; do case "$l" in PARTNAME=*) pn=${l#PARTNAME=};; DEVNAME=*) dn=${l#DEVNAME=};; esac; done < "$u"',
    `    if [ "$pn" = ${DATA_PARTNAME_WORD} ] && [ -e "${root}/dev/$dn" ]; then data_dev=${root}/dev/$dn; return 0; fi`,
    "  done",
    "  return 1",
    "}",
    "w=0",
    "while :; do",
    '  if [ -n "$forced" ]; then [ -e "$forced" ] && data_dev=$forced; else find_data; fi',
    '  [ -n "$data_dev" ] && break',
    `  [ $w -ge ${d.waitSeconds} ] && break`,
    "  command -v settle_modules >/dev/null 2>&1 && settle_modules",
    "  $bb sleep 1",
    "  w=$((w + 1))",
    "done",
    'if [ -z "$data_dev" ]; then',
    '  say "data partition: none found (waited ${w}s for a partition named bootfile-data; the kernel needs the driver of the disk it is on)"',
    "else",
    '  $bb mkdir -p "$DATA"',
    '  if $bb mount -t ext2 "$data_dev" "$DATA" 2>/dev/null || $bb mount -t ext4 "$data_dev" "$DATA" 2>/dev/null; then',
    '    say "data partition $data_dev: mounted, it already holds a file system"',
    "    data_ok=1",
    "  else",
    '    nz=$($bb dd if="$data_dev" bs=65536 count=16 2>/dev/null | $bb tr -d "\\000" | $bb wc -c)',
    "    if [ $nz -eq 0 ]; then",
    '      say "data partition $data_dev is empty: making an ext2 file system on it (first boot)"',
    '      if $bb mke2fs -F -m 0 -b 4096 -L bootfile-data "$data_dev" >/tmp/mkfs.out 2>&1; then',
    '        if $bb mount -t ext2 "$data_dev" "$DATA" 2>/tmp/mount.err || $bb mount -t ext4 "$data_dev" "$DATA" 2>>/tmp/mount.err; then say "data partition $data_dev: formatted and mounted"; data_ok=1; else say "data partition: formatted but cannot be mounted: $($bb cat /tmp/mount.err) (the kernel needs the ext2 or ext4 module)"; fi',
    '      else say "data partition: mke2fs failed: $($bb cat /tmp/mkfs.out)"; fi',
    "    else",
    '      say "data partition $data_dev holds something that is not a file system this kernel can mount; NOT formatting it (it is not empty)"',
    "    fi",
    "  fi",
    "fi",
    "mount_volume() {",
    '  src="$DATA/volumes$1"',
    '  if [ -L "$1" ] || { [ -e "$1" ] && [ ! -d "$1" ]; }; then say "volume $1 is not a directory in the image; not using the data partition for it"; return 1; fi',
    '  if [ ! -d "$src" ]; then',
    '    tmp="$DATA/.seed"',
    '    $bb rm -rf "$tmp"; $bb mkdir -p "$tmp"',
    '    if [ -d "$1" ]; then $bb cp -a "$1" "$tmp/v"; else $bb mkdir -p "$tmp/v"; fi',
    '    if $bb mkdir -p "${src%/*}" && $bb mv "$tmp/v" "$src"; then say "volume $1: new on the data partition, started from the files the image has there"; else say "volume $1: could not be made on the data partition"; $bb rm -rf "$tmp"; return 1; fi',
    '    $bb rm -rf "$tmp"',
    "  fi",
    '  $bb mkdir -p "$1"',
    '  if $bb mount -o bind "$src" "$1"; then say "volume $1: on the data partition"; else say "volume $1: the bind mount failed"; return 1; fi',
    "}",
    'if [ "$data_ok" = 1 ]; then',
    "  :",
  ];
  for (const v of d.volumes) L.push(`  mount_volume ${shQuote(root + v)} || data_ok=0`);
  L.push("fi");
  L.push(d.required ? 'data_required=1' : 'data_required=0');
  return L;
}
const DATA_PARTNAME_WORD = "bootfile-data";
export { DATA_PARTNAME_WORD };

/**
 * The part of the init script that loads kernel modules: a function that loads one `.ko` once, a table of each name's files in load order, and a scan of the devices the kernel found
 * (`/sys/bus/*\/devices/*\/modalias`) that loads the modules whose hardware patterns match. Only `insmod` is used (busybox's, which takes a plain `.ko`), so nothing depends on
 * busybox's `modprobe` reading the index files. The scan is repeated a few times, because loading a bus driver (a USB host controller) makes more devices appear.
 */
export function renderModuleLoader(m: ModuleScript): string[] {
  const L: string[] = [
    `MODDIR=${shQuote(m.dir)}`,
    'loaded=" "',
    "nloaded=0",
    "loadmod() {",
    '  case "$loaded" in *" $1 "*) return 0;; esac',
    '  loaded="$loaded$1 "',
    '  if $bb insmod "$MODDIR/$1" 2>/tmp/insmod.err; then nloaded=$((nloaded + 1)); say "loaded module ${1##*/}"; else say "could not load module ${1##*/}: $($bb cat /tmp/insmod.err)"; fi',
    "}",
    "modchain() {",
    '  case "$1" in',
  ];
  for (const [name, files] of m.chains) L.push(`    ${name}) echo ${shQuote(files.join(" "))};;`);
  L.push("  esac", "}", 'loadname() { for f in $(modchain "$1"); do loadmod "$f"; done; }', "autoload_pass() {", "  for f in /sys/bus/*/devices/*/modalias; do", '    [ -r "$f" ] || continue', '    read -r a < "$f" || continue');
  for (const a of m.autoload) L.push(`    case "$a" in ${a.patterns.join("|")}) loadname ${a.name};; esac`);
  L.push(
    "  done",
    "}",
    "settle_modules() {",
    "  i=0",
    "  while [ $i -lt 6 ]; do",
    "    before=$nloaded",
    "    autoload_pass",
    '    [ "$nloaded" = "$before" ] && break',
    "    i=$((i + 1))",
    "    $bb sleep 1",
    "  done",
    "}",
  );
  for (const n of m.load) L.push(`loadname ${n}`);
  if (m.autoload.length > 0) L.push("settle_modules");
  return L;
}

export const HELPER_DIR = "/.bootfile";

/** The init script (`/.bootfile/init`), run by busybox as the kernel's init process. */
export function renderInitScript(spec: RunSpec, o: ScriptOptions): string {
  const L: string[] = [];
  const add = (...l: string[]): void => { L.push(...l); };
  add(
    `#!${HELPER_DIR}/busybox sh`,
    "# The init program of a disk made by oci-bootfile. Generated: do not edit; make the disk again instead.",
    `bb=${HELPER_DIR}/busybox`,
    'say() { echo "[bootfile] $*"; }',
    "$bb mkdir -p /proc /sys /dev /run /tmp /etc",
    '$bb mount -t proc proc /proc || say "warning: could not mount /proc"',
    '$bb mount -t sysfs sysfs /sys || say "warning: could not mount /sys"',
    '$bb mount -t devtmpfs devtmpfs /dev || say "warning: could not mount /dev (the kernel needs CONFIG_DEVTMPFS)"',
    "$bb mkdir -p /dev/pts /dev/shm",
    "$bb mount -t devpts devpts /dev/pts 2>/dev/null",
    "$bb mount -t tmpfs tmpfs /dev/shm 2>/dev/null",
    `$bb hostname ${shQuote(o.hostname)}`,
    `echo ${shQuote(o.hostname)} > /etc/hostname`,
    `[ -e /etc/hosts ] || printf '127.0.0.1 localhost\\n127.0.1.1 %s\\n' ${shQuote(o.hostname)} > /etc/hosts`,
    "$bb ip link set lo up 2>/dev/null || $bb ifconfig lo 127.0.0.1 up",
    ...(spec.user.uid !== 0 || spec.user.gid !== 0
      ? [`printf '%s\\n' ${shQuote(`${RUN_USER}:x:${spec.user.uid}:${spec.user.gid}:${RUN_USER}:${spec.user.home ?? "/"}:${HELPER_SH}`)} >> /etc/passwd`]
      : []),
    "tty=",
    '$bb cttyhack true >/dev/null 2>&1 && tty="$bb setsid $bb cttyhack"',
  );
  if (o.modules) add(...renderModuleLoader(o.modules));
  if (o.network === "dhcp") {
    add(
      "find_nic() {",
      "  nic=",
      "  for p in /sys/class/net/*; do",
      '    [ -e "$p" ] || continue',
      '    n=${p##*/}',
      '    [ "$n" = lo ] && continue',
      '    nic=$n',
      "    break",
      "  done",
      "}",
      "find_nic",
    );
    // with modules the card may appear a moment after its driver is loaded: look again for a few seconds
    if (o.modules && o.modules.autoload.length > 0) {
      add('w=0', 'while [ -z "$nic" ] && [ $w -lt 5 ]; do $bb sleep 1; settle_modules; find_nic; w=$((w + 1)); done');
    }
    add(
      'if [ -n "$nic" ]; then',
      '  $bb ip link set "$nic" up 2>/dev/null || $bb ifconfig "$nic" up',
      '  say "asking for an address on $nic"',
      `  $bb udhcpc -i "$nic" -n -q -t 5 -T 2 -s ${HELPER_DIR}/udhcpc.script || say "no address (DHCP did not answer)"`,
      "else",
      '  say "no network interface found (the kernel needs the driver of this machine\'s network card)"',
      "fi",
    );
  }
  if (o.data) add(...renderDataMount(o.data));
  add(
    'case " $($bb cat /proc/cmdline) " in *" bootfile.shell "*) say "bootfile.shell is on the kernel command line: a shell first"; $tty $bb sh;; esac',
    `$bb mkdir -p ${shQuote(spec.workingDir)}`,
    `cd ${shQuote(spec.workingDir)} || say "cannot enter the working directory"`,
  );
  const starting = `say ${shQuote("starting " + JSON.stringify(spec.argv))}`;
  if (o.data) {
    add(
      'if [ "$data_ok" = 1 ] || [ "$data_required" = 0 ]; then',
      "  " + starting,
      "  " + renderLaunch(spec, { bb: "$bb", tty: "$tty" }),
      "  rc=$?",
      "else",
      '  say "NOT starting the command: the data partition it needs is not usable (it would write to memory and lose it)"',
      "  rc=1",
      "fi",
    );
  } else {
    add(starting, renderLaunch(spec, { bb: "$bb", tty: "$tty" }), "rc=$?");
  }
  add(
    "cd /",
    'say "the command exited with status $rc"',
  );
  if (o.onExit === "ask") {
    add(
      `say "press s and Enter within ${o.askSeconds} seconds for a shell; otherwise the machine powers off"`,
      "ans=",
      `read -t ${o.askSeconds} ans`,
      'case "$ans" in s|S) $tty $bb sh;; esac',
    );
  } else if (o.onExit === "shell") {
    add('say "starting a shell; leave it to power off"', "$tty $bb sh");
  }
  add("$bb sync");
  if (o.data) {
    // leave the data partition clean: the volumes first (last bound first), then the file system itself; best effort, a busy mount is left and said
    for (const v of [...o.data.volumes].reverse()) add(`$bb umount ${shQuote(v)} 2>/dev/null`);
    add('[ "$data_ok" = 1 ] && { $bb umount "$DATA" 2>/dev/null || say "the data partition is still in use and stays mounted (it was synced)"; }');
  }
  add(
    'say "powering off"',
    "$bb poweroff -f",
    "# poweroff can fail on a machine without a way to switch itself off: stay here rather than exit (init must not exit)",
    "while :; do $bb sleep 3600; done",
    "",
  );
  return L.join("\n");
}

/** The script busybox's `udhcpc` runs with the lease (`/.bootfile/udhcpc.script`): address, route, resolver. */
export function renderDhcpScript(): string {
  return [
    `#!${HELPER_DIR}/busybox sh`,
    "# Run by udhcpc with the result of a DHCP exchange (generated).",
    `bb=${HELPER_DIR}/busybox`,
    'case "$1" in',
    '  deconfig) $bb ifconfig "$interface" 0.0.0.0 ;;',
    "  bound|renew)",
    '    $bb ifconfig "$interface" "$ip" netmask "${subnet:-255.255.255.0}" ${broadcast:+broadcast $broadcast}',
    '    echo "[bootfile] lease: address $ip on $interface, router ${router:-none}, dns ${dns:-none}"',
    '    if [ -n "$router" ]; then',
    '      while $bb route del default gw 0.0.0.0 dev "$interface" 2>/dev/null; do :; done',
    '      for r in $router; do $bb route add default gw "$r" dev "$interface"; break; done',
    "    fi",
    "    : > /etc/resolv.conf",
    '    [ -n "$domain" ] && echo "search $domain" >> /etc/resolv.conf',
    '    for d in $dns; do echo "nameserver $d" >> /etc/resolv.conf; done',
    "    ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
}

// ---------- the kernel command line ----------

/** The limit of the kernel's own command line buffer on x86-64 and arm64 (COMMAND_LINE_SIZE 2048, which counts the terminating NUL). */
export const CMDLINE_MAX = 2047;
/** The kernel keeps room for this many arguments and environment strings handed to init (CONFIG_INIT_ENV_ARG_LIMIT, 32 by default); it puts HOME and TERM in the environment itself. */
export const INIT_ARGS_MAX = 30;
export const INIT_ENV_MAX = 30;
/** Names the kernel reads for itself; an environment variable of one of these names would never reach the program. */
const KERNEL_PARAMS = new Set(["init", "rdinit", "root", "rootfstype", "rootflags", "console", "debug", "quiet", "loglevel", "panic", "ro", "rw", "earlycon", "earlyprintk", "mem", "acpi", "noapic", "nosmp", "maxcpus", "initrd", "initcall_debug", "lpj", "vga", "video", "memmap", "efi", "mitigations", "selinux", "apparmor", "audit", "nokaslr", "nomodeset", "ip", "nfsroot", "netdev"]);

/** One word of the kernel command line standing for exactly `w`, or a refusal in words when the kernel's parser cannot carry it. `what` names it in the sentence. */
export function cmdlineWord(w: string, what: string): string {
  if (w === "") throw new BootfileError("cmdline_unquotable", `${what} is empty; the kernel command line cannot carry an empty word. Use a disk with the init helper (busybox), which can.`);
  if (/["\u0000-\u001f\u007f]/.test(w)) {
    throw new BootfileError("cmdline_unquotable", `${what} contains a double quote, a newline or another control character; the kernel command line has no way to write one (its only quoting is a pair of double quotes). Use a disk with the init helper (busybox), which can carry any value.`);
  }
  return /[ \t]/.test(w) ? `"${w}"` : w;
}

export interface DirectCommand {
  /** The value of `rdinit=`: the program, as an absolute path. */
  rdinit: string;
  /** What follows on the command line: the environment as KEY=value words, then `--` and the arguments. */
  words: string[];
  /** Things the person should know that were left out or changed. */
  notes: string[];
}

/**
 * With no init helper the image's program is the kernel's init process. The kernel passes it the arguments after `--` and the `KEY=value` words it does not know as its environment.
 * Nothing sets the machine up first (no /proc, /sys or /dev, loopback down, no DHCP), the program's working directory is `/` and it runs as root; whatever the image asks beyond that
 * is refused here.
 */
export function directCommand(spec: RunSpec, has: (absPath: string) => boolean): DirectCommand {
  const need = "Use a disk with the init helper (a static busybox), which sets the machine up first.";
  if (spec.workingDir !== "/") {
    throw new BootfileError("direct_workdir", `the image's WorkingDir is "${spec.workingDir}" but without the init helper the program starts in "/" (the kernel gives init no way to change directory first). ${need}`);
  }
  if (spec.user.uid !== 0 || spec.user.gid !== 0) {
    throw new BootfileError("direct_user", `the image runs as ${spec.user.uid}:${spec.user.gid} but without the init helper the program runs as root (init cannot change user). ${need}`);
  }
  const prog = resolveProgram(spec, has);
  const rdinit = cmdlineWord(prog, "the program's path");
  const args = spec.argv.slice(1);
  if (args.length > INIT_ARGS_MAX) throw new BootfileError("direct_too_many", `the command has ${args.length} arguments; the kernel hands init at most ${INIT_ARGS_MAX}. ${need}`);
  // What goes on the command line: the image's own variables, and PATH when the image sets none (the kernel gives init no PATH). The kernel itself puts HOME=/ and TERM=linux in the
  // environment first and a later value of those names does not replace them; HOSTNAME is not set at all, there being no helper to set the machine's name.
  const words: string[] = [];
  const notes: string[] = [];
  const entries = spec.env.filter(([k]) => spec.fromImage.includes(k) || k === "PATH");
  for (const [k, v] of entries) {
    if (k === "HOME" || k === "TERM") {
      notes.push(`the image's ${k} is not passed: the kernel sets ${k}=${k === "HOME" ? "/" : "linux"} for init and that value wins.`);
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || KERNEL_PARAMS.has(k.toLowerCase())) {
      throw new BootfileError("cmdline_unquotable", `the environment variable "${k}" cannot be carried on the kernel command line (a name must be letters, digits and underscore, and not one the kernel reads itself). ${need}`);
    }
    words.push(`${k}=${v === "" ? "" : cmdlineWord(v, `the value of ${k}`)}`);
  }
  if (words.length > INIT_ENV_MAX) throw new BootfileError("direct_too_many", `the image sets ${words.length} environment variables; the kernel hands init at most ${INIT_ENV_MAX}. ${need}`);
  if (args.length > 0) words.push("--");
  for (const a of args) words.push(cmdlineWord(a, `the argument ${JSON.stringify(a.slice(0, 30))}`));
  return { rdinit, words, notes };
}

/** Join the words into the command line and check its length against the kernel's buffer. */
export function joinCmdline(words: string[]): string {
  const s = words.filter((w) => w !== "").join(" ");
  if (new TextEncoder().encode(s).length > CMDLINE_MAX) {
    throw new BootfileError("cmdline_too_long", `the kernel command line would be ${s.length} characters; the kernel's buffer holds ${CMDLINE_MAX}. Shorten the command or its environment, or use a disk with the init helper (the environment is then in the script, not on the command line).`);
  }
  return s;
}
