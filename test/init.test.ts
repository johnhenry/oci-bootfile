import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "./helpers/expect.ts";
import type { ImageConfig } from "../src/config.ts";
import { BootfileError } from "../src/errors.ts";
import { CMDLINE_MAX, cmdlineWord, directCommand, joinCmdline, renderDhcpScript, renderInitScript, renderLaunch, resolveProgram, resolveUser, runSpecOf, shQuote } from "../src/init.ts";
import type { RunSpec } from "../src/init.ts";
import { tempDir } from "./helpers/fixtures.ts";

const PASSWD = "root:x:0:0:root:/root:/bin/sh\nnginx:x:101:101:nginx:/var/cache/nginx:/sbin/nologin\napp:x:1000:1000::/home/app:/bin/sh\n";
const GROUP = "root:x:0:\nnginx:x:101:\nstaff:x:50:app,nginx\napp:x:1000:\n";
const spec = (config: ImageConfig, extra: { command?: string[]; passwd?: string; group?: string } = {}): RunSpec => runSpecOf(config, { hostname: "bootfile", passwd: PASSWD, group: GROUP, ...extra });

/** Words that stress a shell: every one must reach the program as one argument, unchanged. */
const NASTY = [
  "plain",
  "with space",
  "  leading and trailing  ",
  "it's",
  "'''",
  'say "hi"',
  "back\\slash and \\n",
  "line one\nline two\n",
  "tab\there",
  "$HOME ${PATH} $(echo no) `echo no`",
  "a;b && c || d | e > f < g & h",
  "*.txt ? [ab] {a,b} ~ !history #comment",
  "-n",
  "--flag=value with spaces",
  "=starts with equals",
  "unicode ü ∂ 日本 🙂",
  "",
  " ",
  "\\",
  "end with newline\n",
  "%s %d \\0",
];

/** `sh -n` on a script: parse only, run nothing. (Through a file: dash cannot read a script from /dev/stdin.) */
function syntaxCheck(text: string): { status: number | null; stderr: string } {
  const dir = tempDir("bootfile-test-");
  const file = join(dir, "script.sh");
  writeFileSync(file, text);
  const r = spawnSync("/bin/sh", ["-n", file], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  return r;
}

const sh = existsSync("/bin/sh") && existsSync("/usr/bin/env") ? "/bin/sh" : "";

describe("shell quoting", () => {
  it("shQuote: single quotes around the word, each single quote written as '\\''", () => {
    expect(shQuote("plain")).toBe("'plain'");
    expect(shQuote("it's")).toBe("'it'\\''s'");
    expect(shQuote("")).toBe("''");
    expect(shQuote("a\nb")).toBe("'a\nb'");
  });

  describe.runIf(sh !== "")("through a real POSIX shell (/bin/sh) and env", () => {
    // The launch line the init script uses, with `$bb` standing for what busybox is there: a program that takes the applet name first, here /usr/bin/env (`env env -i ...` runs `env -i ...`). The program is /bin/sh itself, printing what it was given:
    // `sh -c 'for a; do printf "%s\0" "$a"; done' name args...` writes every argument followed by a NUL, which a newline or a quote in an argument cannot fake.
    const run = (line: string): string[] => {
      const r = spawnSync(sh, ["-c", `bb=/usr/bin/env; ${line}`], { encoding: "buffer" });
      expect(r.status, String(r.stderr)).toBe(0);
      const out = Buffer.from(r.stdout).toString("utf8");
      return out === "" ? [] : out.split("\0").slice(0, -1);
    };
    const specOf = (argv: string[], env: [string, string][] = []): RunSpec => ({ argv, env, workingDir: "/", user: { uid: 0, gid: 0, groups: [], home: undefined }, fromImage: env.map(([k]) => k) });

    it("every nasty argument reaches the program as one argument, byte for byte", () => {
      const argv = ["/bin/sh", "-c", 'for a in "$@"; do printf "%s\\0" "$a"; done', "name", ...NASTY];
      const got = run(renderLaunch(specOf(argv), { bb: "$bb", tty: "" }));
      expect(got).toEqual(NASTY);
    });

    it("every nasty environment value reaches the program as that variable, byte for byte, and the environment holds only what was given (env -i)", () => {
      NASTY.forEach((v, i) => {
        const k = `K${i}`;
        const argv = ["/bin/sh", "-c", `printf "%s\\0" "$${k}"; printf "%s\\0" "$(env | grep -c '^[A-Z_a-z0-9]*=')"`];
        const got = run(renderLaunch(specOf(argv, [[k, v]]), { bb: "$bb", tty: "" }));
        // the value is printed directly (no `$(...)`, which would strip a trailing newline). The shell itself adds a few (PWD, SHLVL, _), so the count is a handful, never the parent's environment (dozens).
        expect(got[0], `value ${JSON.stringify(v)}`).toBe(v);
        expect(Number(got[1])).toBeLessThanOrEqual(5);
      });
    });

    it("a non-root command goes through su with the whole line quoted once more: every nasty argument and value still arrives byte for byte", () => {
      // a stand-in for busybox: `su -s SH USER -c CMD` runs CMD with /bin/sh; anything else runs as a command (`env ...`)
      const dir = tempDir("bootfile-test-");
      const fake = join(dir, "busybox");
      writeFileSync(fake, '#!/bin/sh\nif [ "$1" = su ]; then exec /bin/sh -c "$6"; fi\nexec "$@"\n', { mode: 0o755 });
      const s: RunSpec = { argv: ["/bin/sh", "-c", 'for a in "$@"; do printf "%s\\0" "$a"; done', "name", ...NASTY], env: [["K", NASTY[3]!], ["L", NASTY[7]!]], workingDir: "/", user: { uid: 5, gid: 6, groups: [], home: undefined }, fromImage: ["K", "L"] };
      const line = renderLaunch(s, { bb: "$bb", tty: "" }).split("/.bootfile/busybox").join(fake);
      expect(line).toContain("su -s /.bootfile/sh bootfile-run -c ");
      const r = spawnSync(sh, ["-c", `bb=${fake}; ${line}`], { encoding: "buffer" });
      expect(r.status, String(r.stderr)).toBe(0);
      const out = Buffer.from(r.stdout).toString("utf8");
      expect(out.split("\0").slice(0, -1)).toEqual(NASTY);
      rmSync(dir, { recursive: true, force: true });
    });

    it("an environment NAME that is odd (a dot, a dash) is passed too, since `env` takes the whole KEY=value word, and a value that itself holds '=' is intact", () => {
      const argv = ["/usr/bin/env"];
      const got = Buffer.from(spawnSync(sh, ["-c", `bb=/usr/bin/env; ${renderLaunch(specOf(argv, [["A.B-C", "x=y=z"], ["Q", "a b"]]), { bb: "$bb", tty: "" })}`]).stdout).toString("utf8").split("\n").filter(Boolean).sort();
      expect(got).toEqual(["A.B-C=x=y=z", "Q=a b"]);
    });

    it("the whole generated init script is accepted by the shell's parser (sh -n) for every option", () => {
      for (const network of ["dhcp", "none"] as const) for (const onExit of ["ask", "shell", "poweroff"] as const) {
        const text = renderInitScript(specOf(["/bin/sh", "-c", NASTY.join("")], [["A", NASTY[3]!], ["B", NASTY[7]!]]), { hostname: "bootfile", network, onExit, askSeconds: 30 });
        const r = syntaxCheck(text);
        expect(r.status, `${network} ${onExit}: ${r.stderr}`).toBe(0);
      }
      const d = syntaxCheck(renderDhcpScript());
      expect(d.status, d.stderr).toBe(0);
    });
  });

  it("the init script names the helper as its interpreter, mounts what an image expects, sets the user and the working directory, and ends by powering off", () => {
    const s = renderInitScript(spec({ entrypoint: ["/docker-entrypoint.sh"], cmd: ["nginx", "-g", "daemon off;"], env: ["NGINX_VERSION=1.27", "MSG=it's here"], workingDir: "/srv", user: "nginx" }), { hostname: "box", network: "dhcp", onExit: "ask", askSeconds: 20 });
    expect(s.startsWith("#!/.bootfile/busybox sh\n")).toBe(true);
    for (const m of ["mount -t proc", "mount -t sysfs", "mount -t devtmpfs", "mount -t devpts", "hostname 'box'", "udhcpc -i", "read -t 20 ans", "poweroff -f"]) expect(s, m).toContain(m);
    expect(s).toContain("cd '/srv'");
    // nginx is not root: the command goes through busybox's su (Debian's busybox has no chpst), after a line for the user is added to /etc/passwd with the uid and gid resolved from the image's files
    expect(s).toContain("printf '%s\\n' 'bootfile-run:x:101:101:bootfile-run:/var/cache/nginx:/.bootfile/sh' >> /etc/passwd");
    expect(s).toContain("$bb su -s /.bootfile/sh bootfile-run -c 'exec /.bootfile/busybox env -i ");
    expect(s).not.toContain("chpst");
    const asRoot = renderInitScript(spec({ entrypoint: ["/docker-entrypoint.sh"], cmd: ["nginx", "-g", "daemon off;"], env: ["NGINX_VERSION=1.27", "MSG=it's here"] }), { hostname: "box", network: "dhcp", onExit: "ask", askSeconds: 20 });
    expect(asRoot).toContain("'MSG=it'\\''s here'");
    expect(asRoot).toContain("'/docker-entrypoint.sh' 'nginx' '-g' 'daemon off;'");
    expect(asRoot).toContain("'NGINX_VERSION=1.27'");
    expect(asRoot).not.toContain("su -s");
    expect(asRoot).not.toContain("/etc/passwd");
    const none = renderInitScript(spec({ cmd: ["/x"] }), { hostname: "box", network: "none", onExit: "poweroff", askSeconds: 5 });
    expect(none).not.toContain("udhcpc");
    expect(none).not.toContain("read -t");
    expect(none).not.toContain("su -s"); // root needs no switch
  });
});

describe("the command from the image config", () => {
  it("Entrypoint then Cmd, the image's Env first then the defaults a container runtime adds, WorkingDir, and the command override", () => {
    const s = spec({ entrypoint: ["/ep"], cmd: ["a", "b"], env: ["X=1", "PATH=/p", "X=2"], workingDir: "/w" });
    expect(s.argv).toEqual(["/ep", "a", "b"]);
    expect(s.env).toEqual([["X", "2"], ["PATH", "/p"], ["HOME", "/root"], ["TERM", "linux"], ["HOSTNAME", "bootfile"]]);
    expect(s.fromImage).toEqual(["X", "PATH"]);
    expect(s.workingDir).toBe("/w");
    expect(spec({ cmd: ["a"] }, { command: ["/override", "z"] }).argv).toEqual(["/override", "z"]);
    expect(spec({ cmd: ["a"] }).workingDir).toBe("/");
    expect(spec({ cmd: ["a"], user: "app" }).env.find(([k]) => k === "HOME")![1]).toBe("/home/app");
  });

  it("User: uid, uid:gid, name, name:group, name:gid, resolved against the image's own passwd and group; unknown names are refused", () => {
    expect(resolveUser("", PASSWD, GROUP)).toMatchObject({ uid: 0, gid: 0, groups: [] });
    expect(resolveUser(undefined, undefined, undefined)).toMatchObject({ uid: 0, gid: 0 });
    expect(resolveUser("1000", PASSWD, GROUP)).toMatchObject({ uid: 1000, gid: 1000, home: "/home/app", groups: [50] });
    expect(resolveUser("1000:50", PASSWD, GROUP)).toMatchObject({ uid: 1000, gid: 50, groups: [] });
    expect(resolveUser("app:staff", PASSWD, GROUP)).toMatchObject({ uid: 1000, gid: 50 });
    expect(resolveUser("nginx:0", PASSWD, GROUP)).toMatchObject({ uid: 101, gid: 0 });
    expect(resolveUser("4242", PASSWD, GROUP)).toMatchObject({ uid: 4242, gid: 0 }); // numeric id with no entry: as it is
    expect(resolveUser("4242:77", undefined, undefined)).toMatchObject({ uid: 4242, gid: 77 });
    expect(() => resolveUser("ghost", PASSWD, GROUP)).toThrow(/"ghost" but its \/etc\/passwd has no such user/);
    expect(() => resolveUser("app:ghosts", PASSWD, GROUP)).toThrow(/group "ghosts"/);
    expect(() => resolveUser("ghost", undefined, undefined)).toThrow(BootfileError);
  });

  it("refuses an image with nothing to run, and malformed environment entries, in words", () => {
    expect(() => spec({})).toThrow(/no Entrypoint and no Cmd/);
    expect(() => spec({ cmd: ["x"], env: ["NOEQUALS"] })).toThrow(/KEY=value/);
    expect(() => spec({ cmd: ["x"], env: ["=v"] })).toThrow(/no name/);
    expect(() => spec({ cmd: ["x\0y"] })).toThrow(/NUL/);
    expect(() => spec({ cmd: ["x"], env: ["K=a\0b"] })).toThrow(/NUL/);
  });

  it("resolveProgram: a path is looked for as written (a relative one from the working directory), a bare name along PATH", () => {
    const has = (p: string): boolean => ["/usr/sbin/nginx", "/app/run.sh"].includes(p);
    expect(resolveProgram(spec({ cmd: ["nginx"], env: ["PATH=/usr/local/bin:/usr/sbin"] }), has)).toBe("/usr/sbin/nginx");
    expect(resolveProgram(spec({ cmd: ["/usr/sbin/nginx"] }), has)).toBe("/usr/sbin/nginx");
    expect(resolveProgram(spec({ cmd: ["./run.sh"], workingDir: "/app" }), has)).toBe("/app/run.sh");
    expect(() => resolveProgram(spec({ cmd: ["nginx"], env: ["PATH=/bin"] }), has)).toThrow(/no directory of its PATH \(\/bin\)/);
    expect(() => resolveProgram(spec({ cmd: ["/nope"] }), has)).toThrow(/no such file in the image/);
  });
});

describe("no init helper: the image's program is the kernel's init process", () => {
  const has = (p: string): boolean => ["/usr/sbin/nginx", "/bin/app"].includes(p);

  it("the program becomes rdinit=, the image's variables become KEY=value words, the arguments follow `--`; values with spaces are wrapped in double quotes", () => {
    const d = directCommand(spec({ cmd: ["nginx", "-g", "daemon off;", "--x=y"], env: ["A=1", "B=two words", "EMPTY="], user: "0" }), has);
    expect(d.rdinit).toBe("/usr/sbin/nginx");
    expect(d.words).toEqual(["A=1", 'B="two words"', "EMPTY=", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "--", "-g", '"daemon off;"', "--x=y"]);
    expect(joinCmdline(["console=ttyS0", `rdinit=${d.rdinit}`, ...d.words])).toBe(`console=ttyS0 rdinit=/usr/sbin/nginx A=1 B="two words" EMPTY= PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin -- -g "daemon off;" --x=y`);
  });

  it("notes that the kernel's own HOME and TERM win over the image's", () => {
    const d = directCommand(spec({ cmd: ["/bin/app"], env: ["HOME=/data", "TERM=xterm"] }), has);
    expect(d.notes.join(" ")).toMatch(/HOME is not passed/);
    expect(d.notes.join(" ")).toMatch(/TERM is not passed/);
    expect(d.words.some((w) => w.startsWith("HOME=") || w.startsWith("TERM="))).toBe(false);
  });

  it("refuses, in words and with the way out, what init cannot do: another user, another directory, a program that is not there, values the kernel cannot read", () => {
    const code = (c: ImageConfig): string => {
      try { directCommand(spec(c), has); } catch (e) { return `${(e as BootfileError).code}: ${(e as Error).message}`; }
      return "ok";
    };
    expect(code({ cmd: ["/bin/app"], user: "app" })).toMatch(/^direct_user: the image runs as 1000:1000 but without the init helper the program runs as root.*busybox/);
    expect(code({ cmd: ["/bin/app"], workingDir: "/data" })).toMatch(/^direct_workdir: .*WorkingDir is "\/data".*starts in "\/"/);
    expect(code({ cmd: ["nothere"] })).toMatch(/^program_missing/); // a relative name is looked up in PATH at build time
    expect(code({ cmd: ["app"] })).toBe("ok"); // found as /bin/app along the default PATH
    expect(code({ cmd: ["/bin/missing"] })).toMatch(/^program_missing/);
    expect(code({ cmd: ["/bin/app", 'say "hi"'] })).toMatch(/^cmdline_unquotable: .*double quote, a newline/);
    expect(code({ cmd: ["/bin/app", "two\nlines"] })).toMatch(/^cmdline_unquotable/);
    expect(code({ cmd: ["/bin/app", ""] })).toMatch(/^cmdline_unquotable: .*empty/);
    expect(code({ cmd: ["/bin/app"], env: ['Q=a"b'] })).toMatch(/^cmdline_unquotable/);
    expect(code({ cmd: ["/bin/app"], env: ["a.b=1"] })).toMatch(/^cmdline_unquotable: the environment variable "a.b"/);
    expect(code({ cmd: ["/bin/app"], env: ["root=/dev/sda"] })).toMatch(/^cmdline_unquotable: the environment variable "root"/);
    expect(code({ cmd: ["/bin/app", ...Array.from({ length: 31 }, () => "x")] })).toMatch(/^direct_too_many: .*31 arguments/);
    expect(code({ cmd: ["/bin/app", ...Array.from({ length: 30 }, () => "x")] })).toBe("ok");
    // PATH (added when the image has none) counts among the 30 the kernel keeps room for
    expect(code({ cmd: ["/bin/app"], env: Array.from({ length: 30 }, (_, i) => `V${i}=1`) })).toMatch(/^direct_too_many: .*31 environment variables/);
    expect(code({ cmd: ["/bin/app"], env: Array.from({ length: 29 }, (_, i) => `V${i}=1`) })).toBe("ok");
  });

  it("the command line has the kernel's length limit, and says so", () => {
    expect(cmdlineWord("a b", "x")).toBe('"a b"');
    expect(() => joinCmdline(["x".repeat(CMDLINE_MAX)])).not.toThrow();
    expect(() => joinCmdline(["x".repeat(CMDLINE_MAX + 1)])).toThrow(/buffer holds 2047/);
  });
});
