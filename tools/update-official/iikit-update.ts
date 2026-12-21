#!/usr/bin/env bun
/**
 * iikit-update.ts — take an official IIKit release without losing local fixes
 *
 * The `official` branch holds only published releases, one commit each. The
 * working branch holds local fixes on top. `apply` adds a release to `official`,
 * merges it into the working branch in a temporary copy, checks the result, and
 * only then moves the working branch.
 *
 * Usage:
 *   ./iikit-update.ts check [--repo <path>]
 *   ./iikit-update.ts apply [--release <x.y.z>] [--dry-run] [--repo <path>]
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { Command, CommanderError } from "commander";

// -----------------------------------------------------------------------------
// Types and config
// -----------------------------------------------------------------------------

interface Args {
    repo: string;
    release: string | null;
    dryRun: boolean;
}

const PLUGIN = "tessl-labs/intent-integrity-kit";
const KIT = "skills/intent-integrity-kit";
const OFFICIAL = "official";
const VERSION = /^\d+\.\d+\.\d+$/;
// macOS ships bash 3.2, which some fixes exist for, so the check uses it.
const SYSTEM_BASH = "/bin/bash";

class WorkError extends Error {}

// -----------------------------------------------------------------------------
// CLI
// -----------------------------------------------------------------------------

function buildProgram(run: { check: (a: Args) => void; apply: (a: Args) => void }): Command {
    const defaultRepo = resolve(import.meta.dir, "../..");
    const program = new Command("iikit-update")
        .description(
            "Bring official IIKit releases into this repository without losing local fixes. " +
            `Releases come from the Tessl registry (${PLUGIN}) and are kept on the ` +
            `"${OFFICIAL}" branch; each one is merged into the branch you have checked out. ` +
            "Use this CLI's features for everything it covers; work around it by hand only " +
            "when the specific feature you need does not exist here.",
        )
        .addHelpText(
            "after",
            "\nNeeds: git, node and tessl on PATH, and network access. Reads no environment variables." +
            "\nNever pushes, and never touches the projects that installed the kit." +
            "\nExit codes: 0 success, 1 the work failed (a clash, a failed check, no network), 2 wrong usage.",
        );

    const repoFlag = ["--repo <path>", "Repository that holds the kit. Default: the repository this script is in.", defaultRepo] as const;
    const fail = (cmd: Command, message: string): never => {
        console.error(`error: ${message}\n`);
        cmd.outputHelp({ error: true });
        process.exit(2);
    };
    const validRepo = (cmd: Command, path: string): string => {
        const repo = resolve(path);
        if (!existsSync(join(repo, ".git")) || !existsSync(join(repo, KIT, "tile.json"))) {
            fail(cmd, `--repo must be a git repository containing ${KIT}/tile.json (got: ${path})`);
        }
        return repo;
    };

    const check = program
        .command("check")
        .description(
            "Report the newest published release, the release on the official branch, and whether the " +
            "checked-out branch already contains it. Changes nothing.",
        )
        .option(...repoFlag);
    check.action((o) => run.check({ repo: validRepo(check, o.repo), release: null, dryRun: false }));

    const apply = program
        .command("apply")
        .description(
            `Download a release, record it on the ${OFFICIAL} branch, and merge it into the checked-out branch. ` +
            "The merge and its checks run in a temporary copy first. If the release clashes with a local fix, " +
            "or a check fails, the checked-out branch is left as it was and the reason is printed. " +
            "Refuses to start when tracked files have uncommitted changes.",
        )
        .option("--release <x.y.z>", "Release to take. Default: the newest published one. Must not be older than the one on the official branch.")
        .option("--dry-run", "Do the download, merge and checks in the temporary copy, report the outcome, and move no branch.", false)
        .option(...repoFlag);
    apply.action((o) => {
        if (o.release !== undefined && !VERSION.test(o.release)) {
            fail(apply, `--release must look like 2.10.14 (got: ${o.release})`);
        }
        run.apply({ repo: validRepo(apply, o.repo), release: o.release ?? null, dryRun: o.dryRun });
    });

    for (const cmd of [program, check, apply]) {
        cmd.exitOverride().showHelpAfterError(true).allowExcessArguments(false);
    }
    return program;
}

// -----------------------------------------------------------------------------
// Process helpers
// -----------------------------------------------------------------------------

function run(cmd: string[], cwd: string): { ok: boolean; out: string; err: string } {
    const r = Bun.spawnSync(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { ok: r.exitCode === 0, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
}

function must(cmd: string[], cwd: string): string {
    const r = run(cmd, cwd);
    if (!r.ok) throw new WorkError(`${cmd.join(" ")} failed:\n${r.err || r.out}`);
    return r.out;
}

// Hooks are off: a checkout hook that writes files would dirty the copies.
const gitCmd = (args: string[]) => ["git", "-c", "core.hooksPath=/dev/null", ...args];
const git = (cwd: string, ...args: string[]) => must(gitCmd(args), cwd);

// -----------------------------------------------------------------------------
// Releases
// -----------------------------------------------------------------------------

function newestRelease(cwd: string): string {
    const found = JSON.parse(must(["tessl", "search", PLUGIN, "--json"], cwd)) as {
        results?: { fullName?: string; latestVersion?: string }[];
    };
    const version = found.results?.find((r) => r.fullName === PLUGIN)?.latestVersion;
    if (!version || !VERSION.test(version)) throw new WorkError(`the Tessl registry gave no usable version for ${PLUGIN}`);
    return version;
}

function versionOn(repo: string, ref: string): string {
    return JSON.parse(git(repo, "show", `${ref}:${KIT}/tile.json`)).version;
}

function download(version: string, into: string): string {
    git(into, "init", "-q", ".");
    must(["tessl", "init", "--name", "iikit-update-download", "--agent", "claude-code"], into);
    must(["tessl", "install", "--yes", "--strict", `${PLUGIN}@${version}`], into);
    const kit = join(into, ".tessl/plugins", PLUGIN);
    const got = existsSync(join(kit, "tile.json")) ? JSON.parse(readFileSync(join(kit, "tile.json"), "utf8")).version : "nothing";
    if (got !== version) throw new WorkError(`asked the registry for ${version} but received ${got}`);
    return kit;
}

function requireOfficial(repo: string): void {
    if (!run(gitCmd(["rev-parse", "--verify", "-q", `refs/heads/${OFFICIAL}`]), repo).ok) {
        throw new WorkError(`there is no local "${OFFICIAL}" branch; create it with: git branch ${OFFICIAL} origin/${OFFICIAL}`);
    }
}

// -----------------------------------------------------------------------------
// Checks on the merged kit
// -----------------------------------------------------------------------------

function checkKit(kit: string, scratch: string): string[] {
    const faults: string[] = [];
    for (const file of readdirSync(kit, { recursive: true }) as string[]) {
        const path = join(kit, file);
        if (file.endsWith(".sh")) {
            const r = run([SYSTEM_BASH, "-n", path], kit);
            if (!r.ok || r.err) faults.push(`${file}: ${r.err.split("\n")[0]}`);
        } else if (file.endsWith(".json")) {
            try {
                JSON.parse(readFileSync(path, "utf8"));
            } catch (e) {
                faults.push(`${file}: ${(e as Error).message}`);
            }
        } else if (file.endsWith(".js")) {
            const r = run(["node", "--check", path], kit);
            if (!r.ok) faults.push(`${file}: ${r.err.split("\n").find((l) => l.includes("Error")) ?? "does not parse"}`);
        }
    }
    // Use the kit once: its own setup, in an empty repository. IIKit's init
    // creates .specify itself and then reruns this script, which refuses a
    // folder without one, so the check creates it first.
    git(scratch, "init", "-q", ".");
    mkdirSync(join(scratch, ".specify"));
    const setup = run([SYSTEM_BASH, join(kit, "skills/iikit-core/scripts/bash/init-full.sh"), "--json"], scratch);
    try {
        const init = JSON.parse(setup.out).init;
        if (init?.success !== true || init?.hook_installed !== true) faults.push(`IIKit setup did not succeed: ${setup.out}`);
    } catch {
        faults.push(`IIKit setup printed no result: ${setup.err || setup.out}`);
    }
    return faults;
}

// -----------------------------------------------------------------------------
// Commands
// -----------------------------------------------------------------------------

function check({ repo }: Args): void {
    requireOfficial(repo);
    const newest = newestRelease(repo);
    const official = versionOn(repo, OFFICIAL);
    const merged = run(gitCmd(["merge-base", "--is-ancestor", OFFICIAL, "HEAD"]), repo).ok;
    console.log(`Newest published release:  ${newest}`);
    console.log(`On the official branch:    ${official}`);
    console.log(`In the checked-out branch: ${merged ? "yes" : "no, not merged yet"}`);
    const behind = Bun.semver.order(official, newest) < 0;
    console.log(behind || !merged ? "Run `apply` to update." : "Up to date.");
}

function apply({ repo, release, dryRun }: Args): void {
    requireOfficial(repo);
    const branch = run(gitCmd(["symbolic-ref", "--short", "-q", "HEAD"]), repo).out;
    if (!branch || branch === OFFICIAL) {
        throw new WorkError(`check out the branch that holds your fixes first (now on: ${branch || "no branch"})`);
    }
    if (git(repo, "status", "--porcelain", "--untracked-files=no")) {
        throw new WorkError("tracked files have uncommitted changes; commit or stash them first");
    }
    const target = release ?? newestRelease(repo);
    const current = versionOn(repo, OFFICIAL);
    const order = Bun.semver.order(target, current);
    if (order < 0) throw new WorkError(`${target} is older than ${current}, which is already on ${OFFICIAL}`);

    const head = git(repo, "rev-parse", "HEAD");
    let officialTip = git(repo, "rev-parse", OFFICIAL);
    if (order === 0 && run(gitCmd(["merge-base", "--is-ancestor", OFFICIAL, "HEAD"]), repo).ok) {
        console.log(`Up to date: ${branch} already contains ${current}.`);
        return;
    }

    const temp = realpathSync(mkdtempSync(join(tmpdir(), "iikit-update-")));
    const tree = join(temp, "tree");
    try {
        git(repo, "worktree", "add", "-q", "--detach", tree, OFFICIAL);
        if (order > 0) {
            console.log(`Downloading ${target}...`);
            const kit = download(target, mkdtempSync(join(temp, "download-")));
            rmSync(join(tree, KIT), { recursive: true });
            cpSync(kit, join(tree, KIT), { recursive: true });
            git(tree, "add", "-A", "-f", KIT);
            git(tree, "commit", "-q", "-m", `Official IIKit ${target}`);
            const old = officialTip;
            officialTip = git(tree, "rev-parse", "HEAD");
            if (!dryRun) git(repo, "update-ref", `refs/heads/${OFFICIAL}`, officialTip, old);
        }

        git(tree, "checkout", "-q", "--detach", head);
        const merge = run(gitCmd(["merge", "--no-ff", "-m", `Merge official IIKit ${target}`, officialTip]), tree);
        if (!merge.ok) {
            const clashes = git(tree, "diff", "--name-only", "--diff-filter=U");
            if (!clashes) throw new WorkError(`the merge failed:\n${merge.err || merge.out}`);
            throw new WorkError(
                `${target} clashes with local fixes in:\n${clashes.replace(/^/gm, "  ")}\n` +
                `${branch} is unchanged.` +
                (dryRun ? "" : ` To settle the clashes by hand, run: git merge ${OFFICIAL}`),
            );
        }
        const faults = checkKit(join(tree, KIT), mkdtempSync(join(temp, "setup-")));
        if (faults.length) {
            throw new WorkError(`${target} merged, but the result failed its checks:\n${faults.map((f) => `  ${f}`).join("\n")}\n${branch} is unchanged.`);
        }
        if (dryRun) {
            console.log(`Dry run: ${target} merges cleanly into ${branch} and passes the checks. No branch was moved.`);
            return;
        }
        git(repo, "merge", "-q", "--ff-only", git(tree, "rev-parse", "HEAD"));
        console.log(`${branch} now holds official ${target} plus your fixes. Checks passed. Nothing was pushed.`);
        console.log(`Each project keeps its own copy. To update one, run this in its folder:\n  tessl install --yes file:${join(repo, KIT)}`);
    } finally {
        run(gitCmd(["worktree", "remove", "--force", tree]), repo);
        rmSync(temp, { recursive: true, force: true });
    }
}

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------

try {
    buildProgram({ check, apply }).parse();
} catch (e) {
    if (e instanceof CommanderError) process.exit(e.exitCode === 0 ? 0 : 2);
    console.error(`error: ${(e as Error).message}`);
    process.exit(1);
}
