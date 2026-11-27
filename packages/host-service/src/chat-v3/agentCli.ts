import { execFile } from "node:child_process";
import {
	accessSync,
	constants,
	type Dirent,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { getBinDir } from "@superset/agent-setup";
import { coerce, gte } from "semver";
import { UNGATED_VERSION } from "./acpCatalogue";

const execFileAsync = promisify(execFile);

const VERSION_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 60_000;

export type AgentCli = {
	command: string;
	version: string;
	env: NodeJS.ProcessEnv;
};

export function isExecutableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

const WIN32_DIRECT_EXEC_EXTENSIONS = [".exe", ".com"];
const NPM_SHIM_PACKAGE = /%dp0%\\node_modules\\((?:@[^\\]+\\)?[^\\]+)\\/i;
const SHIM_SEARCH_DEPTH = 8;

function candidateNames(binary: string): string[] {
	if (process.platform !== "win32") return [binary];
	return WIN32_DIRECT_EXEC_EXTENSIONS.map((ext) => binary + ext);
}

// Windows keeps the variable as "Path", and a copied env is case-sensitive.
function pathValue(env: NodeJS.ProcessEnv): string {
	if (env.PATH !== undefined) return env.PATH;
	const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
	return (key && env[key]) || "";
}

// Installers put agents here without always adding the folder to Path.
function windowsInstallDirs(env: NodeJS.ProcessEnv): string[] {
	const home = env.USERPROFILE ?? homedir();
	const dirs = [join(home, ".local", "bin")];
	if (env.APPDATA) dirs.push(join(env.APPDATA, "npm"));
	return dirs;
}

function findFileBelow(
	dir: string,
	fileName: string,
	depth: number,
): string | null {
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return null;
	}
	const match = entries.find(
		(entry) =>
			entry.isFile() && entry.name.toLowerCase() === fileName.toLowerCase(),
	);
	if (match) return join(dir, match.name);
	if (depth === 0) return null;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const found = findFileBelow(join(dir, entry.name), fileName, depth - 1);
		if (found) return found;
	}
	return null;
}

// npm installs a .cmd launcher; Node cannot run it without a shell, so use
// the native binary that the package ships instead.
function nativeBinaryFromNpmShim(
	dir: string,
	binary: string,
): string | null {
	let script: string;
	try {
		script = readFileSync(join(dir, `${binary}.cmd`), "utf8");
	} catch {
		return null;
	}
	const packagePath = script.match(NPM_SHIM_PACKAGE)?.[1];
	if (!packagePath) return null;
	return findFileBelow(
		join(dir, "node_modules", packagePath),
		`${binary}.exe`,
		SHIM_SEARCH_DEPTH,
	);
}

export function findOnPath(
	binary: string,
	env: NodeJS.ProcessEnv,
): string | null {
	const dirs = pathValue(env)
		.split(delimiter)
		.filter((dir) => dir);
	if (process.platform === "win32") {
		for (const dir of windowsInstallDirs(env)) {
			if (!dirs.some((entry) => entry.toLowerCase() === dir.toLowerCase())) {
				dirs.push(dir);
			}
		}
	}
	for (const dir of dirs) {
		for (const name of candidateNames(binary)) {
			if (isExecutableFile(join(dir, name))) return join(dir, name);
		}
	}
	if (process.platform !== "win32") return null;
	for (const dir of dirs) {
		const native = nativeBinaryFromNpmShim(dir, binary);
		if (native) return native;
	}
	return null;
}

function supersetWrapper(binary: string): string | null {
	if (process.platform === "win32") return null;
	const wrapper = join(getBinDir(), binary);
	return isExecutableFile(wrapper) ? wrapper : null;
}

export function agentCliCommand(
	binary: string,
	env: NodeJS.ProcessEnv,
): string {
	return supersetWrapper(binary) ?? findOnPath(binary, env) ?? binary;
}

const cache = new Map<string, { at: number; version: string | null }>();

function parseVersion(output: string): string | null {
	return output.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0] ?? null;
}

async function probeVersion(
	command: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): Promise<string | null> {
	const hit = cache.get(command);
	if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.version;
	let version: string | null = null;
	try {
		const { stdout, stderr } = await execFileAsync(command, ["--version"], {
			env,
			timeout: VERSION_TIMEOUT_MS,
			signal,
		});
		version = parseVersion(stdout) ?? parseVersion(stderr);
	} catch {
		version = null;
	}
	if (!signal?.aborted) cache.set(command, { at: Date.now(), version });
	return version;
}

export function clearAgentCliCache(): void {
	cache.clear();
}

export function agentCliUnsupported(options: {
	binary: string;
	minVersion: string;
	found: string | null;
	upgrade?: string;
}): string {
	const upgrade = options.upgrade ? ` Upgrade with: ${options.upgrade}` : "";
	const wanted =
		UNGATED_VERSION === options.minVersion
			? ""
			: ` ${options.minVersion} or newer`;
	if (!options.found) {
		return (
			`${options.binary} was not found, so this chat cannot start. Install` +
			` ${options.binary}${wanted} and make sure it is on your PATH.${upgrade}`
		);
	}
	return `${options.binary} ${options.minVersion} or newer is needed for chat, and ${options.found} is installed.${upgrade}`;
}

function meetsFloor(found: string, minVersion: string): boolean {
	if (minVersion === UNGATED_VERSION) return true;
	const coerced = coerce(found);
	return !coerced || gte(coerced, minVersion);
}

export async function resolveAgentCli(options: {
	binary: string;
	minVersion: string;
	upgrade?: string;
	env: () => Promise<NodeJS.ProcessEnv>;
	signal?: AbortSignal;
}): Promise<AgentCli> {
	const env = await options.env();
	options.signal?.throwIfAborted();
	const command = agentCliCommand(options.binary, env);
	const found = await probeVersion(command, env, options.signal);
	if (!found || !meetsFloor(found, options.minVersion)) {
		throw new Error(agentCliUnsupported({ ...options, found }));
	}
	return { command, env, version: found };
}
